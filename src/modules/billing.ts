// Vendor app stage 2: the dealer's own GST bill, and when the money comes.
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { config } from '../config.ts';
import { AppError } from '../contract/errors.ts';
import { asPartner, db, one, rows, tx, type Db } from '../lib/db.ts';
import { actor, found, me, partnerId, uuidParam, type Ctx, type Handlers } from '../lib/http.ts';
import { uuid } from '../lib/ids.ts';
import { jpegSize, Pdf, printable, wrap } from '../lib/pdf.ts';
import { audit, notify } from '../lib/records.ts';
import { settings } from '../lib/settings.ts';
import { istDay } from '../lib/time.ts';
import { fileLink, ownFiles, storeFile } from './files.ts';
import { codeFor, inWords, split, stateOfPin, STATES, validGstin } from './gst.ts';
import { lockOrder } from './lifecycle.ts';
import { HOLD_TEXT, payoutDates, type Hold } from './payouts.ts';

// ---------------------------------------------------------------- setup
/** April to March, written 26-27. */
export const financialYear = (day = istDay()) => {
  const y = Number(day.slice(0, 4)) - (Number(day.slice(5, 7)) < 4 ? 1 : 0);
  return `${String(y % 100).padStart(2, '0')}-${String((y + 1) % 100).padStart(2, '0')}`;
};
const billNumber = (prefix: string, fy: string, n: number) => `${prefix}/${fy}/${String(n).padStart(4, '0')}`;

async function setupRows(q: Db, partner: string) {
  const p = (await one(q, 'SELECT legal_name, gstin, address FROM partners WHERE id = $1', [partner]))!;
  return { p, s: await one(q, 'SELECT * FROM bill_setup WHERE partner_id = $1', [partner]) };
}

async function setupView(partner: string) {
  const { p, s } = await setupRows(db, partner);
  const gstin: string | null = p.gstin ?? s?.gstin ?? null;
  const fy = financialYear();
  const last = s ? await one(db, 'SELECT last FROM bill_series WHERE gstin = $1 AND prefix = $2 AND fy = $3', [gstin, s.prefix, fy]) : undefined;
  const missing = [...(gstin ? [] : ['GSTIN']), ...(s ? [] : ['bill number series']), ...(s && !s.signature_file_id && !s.stamp_file_id ? ['signature or stamp'] : [])];
  return {
    ready: !!s && !!gstin && !!(s.signature_file_id || s.stamp_file_id), missing,
    legalName: p.legal_name, gstin, stateCode: gstin?.slice(0, 2) ?? null, stateName: gstin ? (STATES[gstin.slice(0, 2)] ?? null) : null,
    tradeName: s?.trade_name ?? null, address: s?.address ?? p.address, prefix: s?.prefix ?? null,
    nextNumber: s ? billNumber(s.prefix, fy, last ? last.last + 1 : s.start_number) : null, terms: s?.terms ?? null,
    signatureUrl: s?.signature_file_id ? fileLink(s.signature_file_id) : null, signatureFileId: s?.signature_file_id ?? null,
    stampUrl: s?.stamp_file_id ? fileLink(s.stamp_file_id) : null, stampFileId: s?.stamp_file_id ?? null,
    eInvoiceApplies: s?.e_invoice ?? false, compositionScheme: s?.composition ?? false,
  };
}

// ---------------------------------------------------------------- one order's bill
interface Overrides { buyerName?: string; buyerAddress?: string }

/** Everything the bill will say, and what stands in the way of issuing it. */
async function compose(q: Db, partner: string, partId: string, over: Overrides = {}) {
  const part = found(await one(q, `SELECT p.*, o.number AS order_number, o.service, o.address, o.paid_paise, o.user_id, u.name AS user_name, u.phone AS user_phone, u.gstin AS user_gstin
    FROM order_parts p JOIN orders o ON o.id = p.order_id JOIN users u ON u.id = o.user_id WHERE p.id = $1 AND p.partner_id = $2 AND NOT p.held`, [partId, partner]));
  const { p, s } = await setupRows(q, partner);
  const gstin: string | null = p.gstin ?? s?.gstin ?? null;
  const sellerState = gstin?.slice(0, 2) ?? '09';
  const paid = part.paid_paise > 0;
  const buyer = {
    name: over.buyerName ?? (paid ? (part.address?.name ?? part.user_name ?? 'Customer') : 'Customer'),
    phone: paid ? (part.address?.phone ?? part.user_phone) : null,
    address: over.buyerAddress ?? (paid && part.address ? `${part.address.line}, ${part.address.pin}` : null),
    gstin: paid ? (part.user_gstin ?? null) : null,
  };
  // Tyres delivered into another state are taxed there; tyres handed over at the shop are taxed here.
  const supplyState = part.service === 'delivery' && part.address ? (stateOfPin(part.address.pin) ?? sellerState) : sellerState;
  const interState = supplyState !== sellerState;
  const table = (await settings(q)).gst_codes;
  const lines = (await rows(q, `SELECT l.*, pr.condition FROM order_lines l JOIN products pr ON pr.id = l.product_id WHERE l.part_id = $1 ORDER BY l.id`, [partId])).map((l) => {
    const code = codeFor(table, l);
    const total = l.unit_price_paise * l.qty;
    return { name: `${l.brand_name} ${l.name} ${l.size}`, hsn: code.hsn, qty: l.qty, unitPricePaise: l.unit_price_paise, ratePercent: code.rate, ...split(total, code.rate, interState), totalPaise: total };
  });
  const sum = (k: 'taxablePaise' | 'cgstPaise' | 'sgstPaise' | 'igstPaise' | 'totalPaise') => lines.reduce((n, l) => n + l[k], 0);
  const totals = { taxablePaise: sum('taxablePaise'), cgstPaise: sum('cgstPaise'), sgstPaise: sum('sgstPaise'), igstPaise: sum('igstPaise'), totalPaise: sum('totalPaise') };

  const existing = await one(q, "SELECT * FROM invoices WHERE part_id = $1 AND kind = 'tyre_invoice'", [partId]);
  const blockers: { code: string; text: string }[] = [];
  const block = (code: string, text: string) => blockers.push({ code, text });
  if (existing) block('already_billed', 'This order already has a bill.');
  if (!paid || ['cancelled', 'rejected', 'placed', 'awaiting_confirmation', 'reserved'].includes(part.status) || totals.totalPaise !== part.items_paise) block('not_ready_for_bill', 'Accept the paid order before making its bill.');
  if (!s || !gstin || !(s.signature_file_id || s.stamp_file_id)) block('setup_needed', 'Set up your bill once: GSTIN, number series, and signature or stamp.');
  if (s?.composition) block('composition_scheme', 'Shops in the composition scheme cannot charge GST on a bill. Upload your own bill of supply.');
  if (s?.e_invoice && buyer.gstin) block('e_invoice_needed', 'This business customer needs an e-invoice. Make it in your billing software and upload it.');
  if (!buyer.address && (buyer.gstin || totals.totalPaise >= 50_000_00)) block('buyer_address_needed', "Add the customer's address to the bill.");
  if (!printable(buyer.name) || !printable(buyer.address ?? '')) block('name_not_printable', "Type the customer's name and address in English letters.");

  const fy = financialYear();
  return {
    part, setup: s, gstin, existing, fy,
    view: {
      issued: !!existing, number: existing?.number ?? null, issuedAt: existing?.created_at.toISOString() ?? null, url: existing?.file_id ? fileLink(existing.file_id) : null,
      canIssue: !blockers.length, blockers,
      seller: { name: s?.trade_name ? `${s.trade_name} (${p.legal_name})` : p.legal_name, gstin, address: s?.address ?? p.address },
      buyer, placeOfSupply: `${STATES[supplyState] ?? 'Unknown'} (${supplyState})`, interState, lines, totals,
    },
  };
}

type View = Awaited<ReturnType<typeof compose>>['view'];

const money = (paise: number) => (paise / 100).toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 });

async function fileBytes(q: Db, id: string | null | undefined): Promise<Buffer | null> {
  if (!id) return null;
  const f = await one(q, 'SELECT path FROM files WHERE id = $1', [id]);
  return f ? readFile(resolve(config.fileDir, f.path)) : null;
}

async function render(q: Db, v: View, o: { number: string; date: string; orderNumber: string; setup: any; draft: boolean }): Promise<Buffer> {
  const pdf = new Pdf();
  const [left, right] = [40, 555];
  let y = 46;
  const block = (x: number, width: number, text: string, opts: { size?: number; bold?: boolean } = {}) => {
    for (const line of wrap(text, width, opts.size ?? 9, opts.bold)) { pdf.text(x, y, line, opts); y += (opts.size ?? 9) + 3; }
  };
  pdf.text(left, y, 'TAX INVOICE', { size: 15, bold: true });
  pdf.text(right, y, 'ORIGINAL FOR RECIPIENT', { size: 8, right: true, grey: 0.4 });
  y += 22;
  const top = y;
  block(left, 300, v.seller.name, { size: 11, bold: true });
  block(left, 300, v.seller.address);
  block(left, 300, `GSTIN: ${v.seller.gstin ?? ''}`, { bold: true });
  block(left, 300, `State: ${STATES[(v.seller.gstin ?? '09').slice(0, 2)]} (${(v.seller.gstin ?? '09').slice(0, 2)})`);
  const sellerEnd = y;
  y = top;
  for (const [label, value] of [['Invoice no.', o.number], ['Date', o.date.split('-').reverse().join('-')], ['Order', o.orderNumber], ['Place of supply', v.placeOfSupply], ['Reverse charge', 'No']]) {
    pdf.text(370, y, label!, { grey: 0.4 });
    pdf.text(right, y, value!, { bold: true, right: true });
    y += 13;
  }
  y = Math.max(sellerEnd, y) + 8;
  pdf.line(left, y - 8, right, y - 8);
  y += 6;
  pdf.text(left, y, 'Bill to', { grey: 0.4 });
  y += 13;
  block(left, 400, v.buyer.name, { size: 10, bold: true });
  if (v.buyer.address) block(left, 400, v.buyer.address);
  if (v.buyer.phone) block(left, 400, v.buyer.phone);
  if (v.buyer.gstin) block(left, 400, `GSTIN: ${v.buyer.gstin}`, { bold: true });
  y += 8;

  // Columns: description, HSN, quantity, taxable value, rate, tax, amount.
  const head = () => {
    pdf.line(left, y - 10, right, y - 10);
    pdf.text(left, y, 'Item', { bold: true, size: 8 });
    pdf.text(250, y, 'HSN', { bold: true, size: 8 });
    pdf.text(318, y, 'Qty', { bold: true, size: 8, right: true });
    pdf.text(392, y, 'Taxable value', { bold: true, size: 8, right: true });
    pdf.text(428, y, 'GST %', { bold: true, size: 8, right: true });
    pdf.text(488, y, v.interState ? 'IGST' : 'CGST + SGST', { bold: true, size: 8, right: true });
    pdf.text(right, y, 'Amount (Rs.)', { bold: true, size: 8, right: true });
    pdf.line(left, y + 5, right, y + 5);
    y += 19;
  };
  head();
  for (const l of v.lines) {
    const name = wrap(l.name, 200, 9);
    if (y + name.length * 12 > 700) { pdf.addPage(); y = 60; head(); }
    pdf.text(250, y, l.hsn);
    pdf.text(318, y, String(l.qty), { right: true });
    pdf.text(392, y, money(l.taxablePaise), { right: true });
    pdf.text(428, y, `${l.ratePercent}`, { right: true });
    pdf.text(488, y, money(l.cgstPaise + l.sgstPaise + l.igstPaise), { right: true });
    pdf.text(right, y, money(l.totalPaise), { right: true });
    for (const line of name) { pdf.text(left, y, line); y += 12; }
    y += 3;
  }
  if (y > 620) { pdf.addPage(); y = 60; }
  pdf.line(left, y - 6, right, y - 6);
  y += 8;
  const t = v.totals;
  // Tax is shown rate by rate, as a return expects it.
  const rates = [...new Set(v.lines.map((l) => l.ratePercent))];
  const taxRows: [string, number][] = [['Taxable value', t.taxablePaise]];
  for (const rate of rates) {
    const of = v.lines.filter((l) => l.ratePercent === rate);
    const add = (k: 'cgstPaise' | 'sgstPaise' | 'igstPaise') => of.reduce((n, l) => n + l[k], 0);
    if (v.interState) taxRows.push([`IGST ${rate}%`, add('igstPaise')]);
    else taxRows.push([`CGST ${rate / 2}%`, add('cgstPaise')], [`SGST ${rate / 2}%`, add('sgstPaise')]);
  }
  for (const [label, value] of taxRows) { pdf.text(370, y, label); pdf.text(right, y, money(value), { right: true }); y += 13; }
  pdf.line(370, y - 6, right, y - 6);
  y += 6;
  pdf.text(370, y, 'Total (Rs.)', { bold: true, size: 11 });
  pdf.text(right, y, money(t.totalPaise), { bold: true, size: 11, right: true });
  y += 18;
  block(left, 500, `Amount in words: ${inWords(t.totalPaise)}`);
  block(left, 500, 'Prices include GST. Paid online through Tyre It.');
  if (o.setup?.terms) block(left, 500, o.setup.terms);
  y += 14;
  if (y > 700) { pdf.addPage(); y = 60; }
  pdf.text(right, y, `For ${v.seller.name}`.slice(0, 70), { bold: true, right: true });
  const stamp = await fileBytes(q, o.setup?.stamp_file_id);
  const signature = await fileBytes(q, o.setup?.signature_file_id);
  if (stamp) pdf.image(stamp, 330, y + 8, 90, 60);
  if (signature) pdf.image(signature, 440, y + 12, 115, 45);
  pdf.text(right, y + 76, 'Authorised signatory', { right: true, grey: 0.4 });
  if (o.draft) pdf.watermark('DRAFT');
  return pdf.build();
}

/** Once issued, a bill reads exactly as it was printed, whatever changes later. */
async function billFor(partner: string, partId: string) {
  const { view, existing } = await compose(db, partner, partId);
  if (!existing?.data) return view;
  const { seller, buyer, placeOfSupply, interState, lines, totals } = existing.data;
  return { ...view, seller, buyer, placeOfSupply, interState, lines, totals };
}

/** The PDF shows prices, so a helper is not given the link to it. */
const forRole = <T extends { url: string | null }>(c: Ctx, view: T): T => (me(c).role === 'helper' ? { ...view, url: null } : view);

// ---------------------------------------------------------------- handlers
export const billingHandlers: Handlers = {
  async pMoney(c) {
    const partner = partnerId(c);
    const own = await asPartner(partner, async (q) => ({
      open: await rows(q, "SELECT id, part_id, partner_id, status, created_at, net_paise + adjustment_paise AS amount FROM settlements WHERE status IN ('pending','processing','failed') ORDER BY id LIMIT 2000"),
      working: (await one(q, "SELECT coalesce(sum(net_paise), 0)::bigint AS n FROM order_parts WHERE status IN ('accepted','ready','in_transit')"))!.n,
      month: (await one(q, "SELECT coalesce(sum(net_paise + adjustment_paise), 0)::bigint AS n FROM settlements WHERE status = 'settled' AND date_trunc('month', settled_at AT TIME ZONE 'Asia/Kolkata') = date_trunc('month', now() AT TIME ZONE 'Asia/Kolkata')"))!.n,
    }));
    const dates = await payoutDates(db, own.open as any);
    const byDate = new Map<string, { date: string; amountPaise: number; orders: number }>();
    const holds = new Map<Hold, { reason: Hold; text: string; amountPaise: number; orders: number }>();
    let coming = 0;
    let held = 0;
    for (const s of own.open) {
      const amount = Number(s.amount);
      const d = dates.get(s.id)!;
      coming += amount;
      if (d.holdReason && d.holdReason !== 'delayed') held += amount;
      if (d.holdReason) {
        const h = holds.get(d.holdReason) ?? { reason: d.holdReason, text: HOLD_TEXT[d.holdReason], amountPaise: 0, orders: 0 };
        holds.set(d.holdReason, { ...h, amountPaise: h.amountPaise + amount, orders: h.orders + 1 });
      } else {
        const day = byDate.get(d.expectedOn!) ?? { date: d.expectedOn!, amountPaise: 0, orders: 0 };
        byDate.set(d.expectedOn!, { ...day, amountPaise: day.amountPaise + amount, orders: day.orders + 1 });
      }
    }
    return {
      comingPaise: coming, heldPaise: held, notHandedOverPaise: Number(own.working), paidThisMonthPaise: Number(own.month),
      dates: [...byDate.values()].sort((a, b) => a.date.localeCompare(b.date)), holds: [...holds.values()],
    };
  },

  pBillSetup: (c) => setupView(partnerId(c)),
  async pBillSetupSet(c) {
    const partner = partnerId(c);
    const b = c.body;
    await tx(async (q) => {
      const { p, s } = await setupRows(q, partner);
      const gstin = String(p.gstin ?? b.gstin ?? s?.gstin ?? '').toUpperCase();
      // A GSTIN the office has verified is not for the app to replace.
      if (p.gstin && b.gstin && b.gstin.toUpperCase() !== p.gstin.toUpperCase()) throw new AppError('VALIDATION', 'Your GSTIN on record is different. Ask the office to correct it.');
      if (!validGstin(gstin)) throw new AppError('VALIDATION', 'Check the GSTIN: it has 15 characters and the last one is a check digit.');
      for (const fileId of [b.signatureFileId, b.stampFileId].filter(Boolean)) {
        await ownFiles(me(c).id, partner, [fileId]);
        const bytes = await fileBytes(q, fileId);
        if (!bytes || !jpegSize(bytes)) throw new AppError('VALIDATION', 'Send the signature and stamp as JPEG pictures.');
      }
      const keep = (value: unknown, old: unknown) => (value === undefined ? (old ?? null) : value);
      if (await one(q, 'SELECT 1 FROM bill_setup WHERE gstin = $1 AND prefix = $2 AND partner_id <> $3', [gstin, b.prefix, partner])) {
        throw new AppError('CONFLICT', 'Another shop with your GSTIN already uses these letters. Choose different ones.');
      }
      await q.query(`INSERT INTO bill_setup (partner_id, trade_name, address, gstin, prefix, start_number, terms, signature_file_id, stamp_file_id, e_invoice, composition)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)
        ON CONFLICT (partner_id) DO UPDATE SET trade_name = $2, address = $3, gstin = $4, prefix = $5, start_number = $6, terms = $7, signature_file_id = $8, stamp_file_id = $9, e_invoice = $10, composition = $11, updated_at = now()`,
        [partner, keep(b.tradeName, s?.trade_name) || null, b.address ?? s?.address ?? p.address, gstin, b.prefix, b.startNumber ?? s?.start_number ?? 1, keep(b.terms, s?.terms) || null,
          keep(b.signatureFileId, s?.signature_file_id), keep(b.stampFileId, s?.stamp_file_id), b.eInvoiceApplies, b.compositionScheme]);
      await audit(q, actor(c), 'bill.setup', 'partner', partner, b);
    });
    return setupView(partner);
  },

  pBill: async (c) => forRole(c, await billFor(partnerId(c), uuidParam(c))),
  async pBillDraft(c) {
    const bill = await compose(db, partnerId(c), uuidParam(c));
    if (!bill.setup) throw new AppError('INVALID_STATE', 'Set up your bill first.');
    const bytes = await render(db, bill.view, { number: 'DRAFT', date: istDay(), orderNumber: bill.part.order_number, setup: bill.setup, draft: true });
    c.reply.type('application/pdf').header('content-disposition', 'inline; filename="draft-bill.pdf"');
    return c.reply.send(bytes);
  },
  async pBillIssue(c) {
    const partner = partnerId(c);
    const partId = uuidParam(c);
    const over: Overrides = c.body;
    await tx(async (q) => {
      const ref = found(await one(q, 'SELECT order_id FROM order_parts WHERE id = $1 AND partner_id = $2 AND NOT held', [partId, partner]));
      await lockOrder(q, ref.order_id);
      const bill = await compose(q, partner, partId, over);
      const first = bill.view.blockers[0];
      if (first) throw new AppError(first.code === 'already_billed' ? 'CONFLICT' : 'INVALID_STATE', first.text, { blockers: bill.view.blockers });
      const s = bill.setup!;
      // The row is locked until this bill is saved, so numbers run in order with nothing skipped.
      const { last } = (await one(q, `INSERT INTO bill_series (gstin, prefix, fy, last) VALUES ($1,$2,$3,$4)
        ON CONFLICT (gstin, prefix, fy) DO UPDATE SET last = bill_series.last + 1 RETURNING last`, [bill.gstin, s.prefix, bill.fy, s.start_number]))!;
      const number = billNumber(s.prefix, bill.fy, last);
      const date = istDay();
      const bytes = await render(q, bill.view, { number, date, orderNumber: bill.part.order_number, setup: s, draft: false });
      const fileId = await storeFile(q, me(c).id, partner, 'invoice', 'application/pdf', bytes);
      await q.query("INSERT INTO invoices (id, order_id, part_id, kind, number, amount_paise, file_id, data) VALUES ($1,$2,$3,'tyre_invoice',$4,$5,$6,$7)",
        [uuid(), bill.part.order_id, partId, number, bill.view.totals.totalPaise, fileId, JSON.stringify({ ...bill.view, date, number })]);
      await audit(q, actor(c), 'invoice.generated', 'order_part', partId, { number, amountPaise: bill.view.totals.totalPaise });
      await notify(q, bill.part.user_id, 'invoice', `The tyre invoice for order ${bill.part.order_number} is in the app.`);
    });
    return forRole(c, await billFor(partner, partId));
  },
};
