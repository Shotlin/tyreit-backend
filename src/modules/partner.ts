// The vendor app. Every query is limited to the signed-in partner, and reads also run under database row security.
import { AppError } from '../contract/errors.ts';
import { hit } from '../lib/cache.ts';
import { asPartner, db, decodeCursor, one, paged, rows, tx, type Db } from '../lib/db.ts';
import { actor, found, isUuid, me, partnerId, uuidParam, type Ctx, type Handlers } from '../lib/http.ts';
import { uuid } from '../lib/ids.ts';
import { audit, enqueue, notify, orderEvent, raise } from '../lib/records.ts';
import { settings } from '../lib/settings.ts';
import { plusMinutes } from '../lib/time.ts';
import { ownFiles } from './files.ts';
import { fulfilPart, lockOrder, recompute, setPart } from './lifecycle.ts';
import { reprice, touchStock } from './pricing.ts';
import { recordMiss } from './growth.ts';
import { payoutDates } from './payouts.ts';
import { answered } from './ringing.ts';
import { openTicket } from './support.ts';

const iso = (d: Date | null) => (d ? d.toISOString() : null);

export async function partViews(partner: string, ids: string[]) {
  if (!ids.length) return [];
  const data = await asPartner(partner, async (q) => ({
    parts: await rows(q, `SELECT p.*, o.number, o.service, o.date, o.slot, o.paid_paise, o.address, o.lat, o.lng, o.user_id, o.workshop_partner_id, o.id AS order_ref
      FROM order_parts p JOIN orders o ON o.id = p.order_id WHERE p.id = ANY($1) ORDER BY p.id DESC`, [ids]),
    lines: await rows(q, 'SELECT * FROM order_lines WHERE part_id = ANY($1) ORDER BY id', [ids]),
    invoices: await rows(q, "SELECT part_id FROM invoices WHERE part_id = ANY($1) AND kind = 'tyre_invoice'", [ids]),
    drivers: await rows(q, "SELECT part_id FROM tasks WHERE part_id = ANY($1) AND driver_id IS NOT NULL AND status NOT IN ('completed','failed')", [ids]),
  }));
  // Only the name and phone needed for the invoice and handover, and only once the order is paid.
  const paidUsers = data.parts.filter((p) => p.paid_paise > 0).map((p) => p.user_id);
  const users = new Map((await rows(db, 'SELECT id, name, phone, gstin FROM users WHERE id = ANY($1)', [paidUsers])).map((u) => [u.id, u]));
  return data.parts.map((p) => {
    const delivery = p.service === 'delivery';
    const here = p.workshop_partner_id === partner;
    const u = users.get(p.user_id);
    return {
      id: p.id, orderId: p.order_ref, orderNumber: p.number, createdAt: p.created_at.toISOString(), status: p.status, paid: p.paid_paise > 0, service: p.service, date: p.date, slot: p.slot,
      acceptBy: iso(p.accept_by), readyBy: iso(p.ready_by), collectCodeRequired: data.drivers.some((d) => d.part_id === p.id),
      lines: data.lines.filter((l) => l.part_id === p.id).map((l) => ({ id: l.id, sku: l.sku, name: `${l.brand_name} ${l.name}`, size: l.size, type: l.type, qty: l.qty, unitNetPaise: l.unit_net_paise, unitPricePaise: l.unit_price_paise })),
      netPayablePaise: p.net_paise, invoiceAmountPaise: p.items_paise, invoiceUploaded: data.invoices.some((i) => i.part_id === p.id),
      destination: delivery
        ? { type: 'deliver_to_customer', address: p.address ? `${p.address.line}, ${p.address.pin}` : null, locality: p.address?.localityId ?? null, lat: p.lat, lng: p.lng }
        : { type: here ? 'at_partner' : 'collect_by_runner', address: null, locality: null, lat: null, lng: null },
      billing: u ? { name: p.address?.name ?? u.name ?? 'Customer', phone: p.address?.phone ?? u.phone, address: p.address ? `${p.address.line}, ${p.address.pin}` : null, gstin: u.gstin } : null,
    };
  });
}

async function partView(partner: string, id: string) {
  const [view] = await partViews(partner, [id]);
  return found(view);
}

/** One partner action on one of their parts, with the order locked. Someone else's part is simply not found. */
export async function act(c: Ctx, fn: (q: Db, part: any, order: any) => Promise<void>) {
  const partner = partnerId(c);
  const id = uuidParam(c);
  await tx(async (q) => {
    const ref = found(await one(q, 'SELECT order_id FROM order_parts WHERE id = $1 AND partner_id = $2 AND NOT held', [id, partner]));
    const order = await lockOrder(q, ref.order_id);
    const part = (await one(q, 'SELECT * FROM order_parts WHERE id = $1', [id]))!;
    await fn(q, part, order);
    await recompute(q, order.id);
    await answered(q, partner, part.id); // the other phones stop ringing
  });
  return partView(partner, id);
}

export const stockView = (o: any, staleHours: number) => ({
  offerId: o.id, productId: o.product_id, sku: o.sku, brandName: o.brand_name, name: o.name, size: o.size_label, segment: o.segment, type: o.type, condition: o.condition,
  onHand: o.on_hand, reserved: o.reserved, damaged: o.damaged, netPricePaise: o.net_paise, proposedNetPricePaise: o.proposed_net_paise, mrpPaise: o.mrp_paise,
  sellAtMrp: o.sell_at_mrp, status: o.status, stockUpdatedAt: o.stock_updated_at.toISOString(), stale: Date.now() - o.stock_updated_at.getTime() > staleHours * 3600_000, version: o.version,
});
export const STOCK_SQL = 'SELECT o.*, p.sku, p.name, p.size_label, p.segment, p.type, p.condition, p.mrp_paise, b.name AS brand_name FROM offers o JOIN products p ON p.id = o.product_id JOIN brands b ON b.id = p.brand_id';

export async function stockItem(partner: string, offerId: string) {
  const s = await settings();
  return stockView(found(await asPartner(partner, (q) => one(q, `${STOCK_SQL} WHERE o.id = $1`, [offerId]))), s.stock_stale_hours);
}

/** Stock came back, or ran short: tell waiting customers, or flag promised orders that can no longer be met. */
export async function afterStock(q: Db, offer: any, partner: string) {
  if (offer.on_hand < offer.reserved) await raise(q, 'stale_stock', `Partner ${partner} now holds ${offer.on_hand} but ${offer.reserved} are promised (offer ${offer.id}).`);
  else if (offer.on_hand > offer.reserved) await enqueue(q, 'stock_alert', { productId: offer.product_id });
  await touchStock(q, [offer.id]);
}

const settlementView = (s: any, when: Awaited<ReturnType<typeof payoutDates>>) => ({ ...when.get(s.id)!, id: s.id, partId: s.part_id, orderNumber: s.number, netPaise: s.net_paise, adjustmentPaise: s.adjustment_paise, amountPaise: s.net_paise + s.adjustment_paise, status: s.status, createdAt: s.created_at.toISOString(), settledAt: iso(s.settled_at), reference: s.reference });
export const csv = (rowsIn: (string | number | null)[][]) =>
  rowsIn.map((r) => r.map((v) => {
    let s = v === null ? '' : String(v);
    if (/^[=+\-@\t]/.test(s) && typeof v !== 'number') s = `'${s}`; // never let a name run as a spreadsheet formula
    return /[",\r\n]/.test(s) ? `"${s.replaceAll('"', '""')}"` : s;
  }).join(',')).join('\r\n') + '\r\n';

const partnerChangeView = (x: any) => ({
  id: x.id, orderId: x.order_id, orderNumber: x.number, subOrderId: x.part_id, type: x.type, status: x.status, reason: x.reason, createdAt: x.created_at.toISOString(),
  item: { sku: x.sku, name: `${x.brand_name} ${x.name}`, size: x.size, qty: x.qty },
  replaceWith: x.new_sku ? { sku: x.new_sku, name: x.new_name, size: x.new_size } : null,
  received: x.received_at ? { condition: x.received_condition, notes: x.received_notes, at: x.received_at.toISOString() } : null,
});

/** The partner's yes or no to a stock check, given in the app or taken by phone. */
export async function answerStock(q: Db, part: any, order: any, available: boolean, reason: string | undefined, who: ReturnType<typeof actor>) {
  if (part.status !== 'awaiting_confirmation') throw new AppError('INVALID_STATE', 'No stock check is waiting on this order.');
  if (!available) {
    for (const l of await rows(q, 'SELECT product_id, qty FROM order_lines WHERE part_id = $1', [part.id])) await recordMiss(q, part.partner_id, order.id, l.product_id, l.qty);
    await q.query('UPDATE partners SET rejected_count = rejected_count + 1 WHERE id = $1', [part.partner_id]);
    await q.query('UPDATE order_parts SET reject_reason = $2 WHERE id = $1', [part.id, reason ?? 'Not in stock']);
    await raise(q, 'partner_rejected', `Stock not available: ${reason ?? 'no reason given'}`, order.id, part.id);
    await orderEvent(q, order.id, 'sourcing', 'We are arranging these tyres for you.', who, { partId: part.id });
    return;
  }
  await q.query('UPDATE offers SET stock_updated_at = now() WHERE id IN (SELECT offer_id FROM order_lines WHERE part_id = $1)', [part.id]);
  await setPart(q, part, 'reserved', who, 'Stock confirmed.');
  if ((await recompute(q, order.id)) === 'awaiting_payment') {
    const s = await settings(q);
    await q.query('UPDATE orders SET hold_expires_at = $2 WHERE id = $1', [order.id, plusMinutes(new Date(), s.hold_minutes)]);
    await notify(q, order.user_id, 'stock_confirmed', `Good news: order ${order.number} is in stock. Pay within ${s.hold_minutes} minutes to confirm it.`);
  }
}

/** DLR-05: the seller's invoice is on record before the goods leave. */
async function requireInvoice(q: Db, partId: string) {
  if (!(await one(q, "SELECT 1 FROM invoices WHERE part_id = $1 AND kind = 'tyre_invoice'", [partId]))) throw new AppError('INVALID_STATE', 'Add your invoice before the tyres leave.');
}

/** The numbers on the Today screen. */
export async function partnerCounts(partner: string) {
  const s = await settings();
  const counts = await asPartner(partner, async (q) => ({
    by: await rows(q, 'SELECT status, count(*)::int AS n FROM order_parts GROUP BY status'),
    invoicesDue: (await one(q, "SELECT count(*)::int AS n FROM order_parts p WHERE p.status IN ('accepted','ready','in_transit','fulfilled','completed') AND p.created_at > now() - interval '90 days' AND NOT EXISTS (SELECT 1 FROM invoices i WHERE i.part_id = p.id AND i.kind = 'tyre_invoice')"))!.n,
    stale: (await one(q, "SELECT count(*)::int AS n FROM offers WHERE status = 'active' AND stock_updated_at < now() - make_interval(hours => $1)", [s.stock_stale_hours]))!.n,
    pending: (await one(q, "SELECT coalesce(sum(net_paise + adjustment_paise), 0)::bigint AS n FROM settlements WHERE status IN ('pending','processing')"))!.n,
  }));
  const n = (status: string) => counts.by.find((x) => x.status === status)?.n ?? 0;
  const jobs = (await one(db, "SELECT count(*)::int AS n FROM jobs WHERE partner_id = $1 AND date = (now() AT TIME ZONE 'Asia/Kolkata')::date AND status <> 'cancelled'", [partner]))!.n;
  return {
    toAccept: n('placed'), toConfirmStock: n('awaiting_confirmation'), toPrepare: n('accepted'), ready: n('ready'), invoicesDue: counts.invoicesDue, staleStock: counts.stale,
    jobsToday: jobs, pendingSettlementPaise: Number(counts.pending),
  };
}

export const partnerHandlers: Handlers = {
  async pChanges(c) {
    const partner = partnerId(c);
    const list = await rows(db, `SELECT c.*, l.part_id, l.sku, l.brand_name, l.name, l.size, l.qty, o.number, n.sku AS new_sku, n.name AS new_name, n.size_label AS new_size
      FROM change_requests c JOIN order_lines l ON l.id = c.line_id JOIN orders o ON o.id = c.order_id LEFT JOIN products n ON n.id = c.new_product_id
      WHERE l.partner_id = $1 AND ($2::text IS NULL OR c.status = $2) ORDER BY c.id DESC LIMIT 200`, [partner, c.query.status ?? null]);
    return { items: list.map(partnerChangeView) };
  },
  async pChangeReceived(c) {
    const partner = partnerId(c);
    const id = uuidParam(c);
    const { condition, notes, fileIds = [] } = c.body;
    await ownFiles(me(c).id, partner, fileIds);
    await tx(async (q) => {
      const ref = found(await one(q, 'SELECT c.order_id, l.part_id FROM change_requests c JOIN order_lines l ON l.id = c.line_id WHERE c.id = $1 AND l.partner_id = $2', [id, partner]));
      await lockOrder(q, ref.order_id);
      const done = await q.query("UPDATE change_requests SET received_condition = $2, received_notes = $3, received_file_ids = $4, received_at = now() WHERE id = $1 AND status = 'approved' AND received_at IS NULL", [id, condition, notes ?? null, JSON.stringify(fileIds)]);
      if (!done.rowCount) throw new AppError('INVALID_STATE', 'Only an approved request that has not been received yet can be recorded.');
      await audit(q, actor(c), 'change.received', 'change_request', id, { condition, notes });
      if (condition !== 'good') await raise(q, 'wrong_tyre', `Returned item came back ${condition}: ${notes ?? 'no notes'}`, ref.order_id, ref.part_id);
    });
    const row = await one(db, `SELECT c.*, l.part_id, l.sku, l.brand_name, l.name, l.size, l.qty, o.number, n.sku AS new_sku, n.name AS new_name, n.size_label AS new_size
      FROM change_requests c JOIN order_lines l ON l.id = c.line_id JOIN orders o ON o.id = c.order_id LEFT JOIN products n ON n.id = c.new_product_id WHERE c.id = $1`, [id]);
    return partnerChangeView(row);
  },

  async pProfile(c) {
    const partner = partnerId(c);
    return asPartner(partner, async (q) => {
      const p = (await one(q, 'SELECT p.*, l.name AS locality_name FROM partners p JOIN localities l ON l.id = p.locality_id WHERE p.id = $1', [partner]))!;
      const brands = await rows(q, 'SELECT brand_id FROM brand_assignments WHERE partner_id = $1 AND to_at IS NULL ORDER BY brand_id', [partner]);
      return {
        id: p.id, legalName: p.legal_name, status: p.status, gstin: p.gstin, phone: p.phone, address: p.address, locality: p.locality_name, openHours: p.open_hours,
        payoutReady: !!p.payout_account_ref, payoutAccountMasked: p.payout_account_ref ? `••••${p.payout_account_ref.slice(-4)}` : null, whatsapp: p.whatsapp,
        brands: brands.map((b) => b.brand_id), slaMinutes: p.sla_minutes,
      };
    });
  },
  async pToday(c) {
    const partner = partnerId(c);
    const open = await asPartner(partner, (q) => rows(q, "SELECT id FROM order_parts WHERE status IN ('awaiting_confirmation','placed','accepted','ready') ORDER BY id LIMIT 30"));
    return { ...(await partnerCounts(partner)), orders: await partViews(partner, open.map((x) => x.id)) };
  },
  async pOrders(c) {
    const partner = partnerId(c);
    const limit = c.query.limit ?? 20;
    const cursor = decodeCursor(c.query.cursor, 1);
    const ids = await asPartner(partner, (q) => rows(q, 'SELECT id FROM order_parts WHERE ($1::text IS NULL OR status = $1) AND ($2::uuid IS NULL OR id < $2) ORDER BY id DESC LIMIT $3', [c.query.status ?? null, cursor?.[0] ?? null, limit + 1]));
    const p = paged(ids, limit, (x) => [x.id]);
    return { items: await partViews(partner, p.items.map((x) => x.id)), nextCursor: p.nextCursor };
  },
  pOrder: (c) => partView(partnerId(c), uuidParam(c)),

  pConfirmStock: (c) => act(c, (q, part, order) => answerStock(q, part, order, c.body.available, c.body.reason, actor(c))),
  pAccept: (c) => act(c, async (q, part, order) => {
    if (part.status !== 'placed') throw new AppError('INVALID_STATE', 'Only a new paid order can be accepted.');
    await setPart(q, part, 'accepted', actor(c), 'The service partner accepted your order.');
  }),
  pReject: (c) => act(c, async (q, part, order) => {
    if (part.status !== 'placed' && part.status !== 'accepted') throw new AppError('INVALID_STATE');
    await setPart(q, part, 'rejected', actor(c));
    for (const l of await rows(q, 'SELECT product_id, qty FROM order_lines WHERE part_id = $1', [part.id])) await recordMiss(q, part.partner_id, order.id, l.product_id, l.qty);
    await q.query('UPDATE order_parts SET reject_reason = $2 WHERE id = $1', [part.id, c.body.reason]);
    await raise(q, 'partner_rejected', c.body.reason, order.id, part.id);
    await orderEvent(q, order.id, 'sourcing', 'We are arranging these tyres for you.', actor(c), { partId: part.id });
    await q.query('UPDATE partners SET rejected_count = rejected_count + 1 WHERE id = $1', [part.partner_id]);
    await audit(q, actor(c), 'part.rejected', 'order_part', part.id, { partnerId: part.partner_id }, c.body.reason);
  }),
  pReady: (c) => act(c, async (q, part, order) => {
    await ownFiles(me(c).id, partnerId(c), c.body.fileIds);
    await setPart(q, part, 'ready', actor(c), 'Your tyres are ready.');
    if (c.body.dotCodes?.length) await q.query('UPDATE order_parts SET serials = serials || $2::jsonb WHERE id = $1', [part.id, JSON.stringify(c.body.dotCodes)]);
    if (order.service === 'partner' && order.workshop_partner_id === part.partner_id) await notify(q, order.user_id, 'ready', `Order ${order.number} is ready. See you at your time.`);
  }),
  pDispatch: (c) => act(c, async (q, part, order) => {
    await ownFiles(me(c).id, partnerId(c), c.body.fileIds);
    if (order.service !== 'delivery' && order.workshop_partner_id === part.partner_id) throw new AppError('INVALID_STATE', 'This order is collected at your shop. Use handover.');
    const driver = await one(q, "SELECT 1 FROM tasks WHERE part_id = $1 AND driver_id IS NOT NULL AND status NOT IN ('completed','failed')", [part.id]);
    if (driver) {
      if (!c.body.otp) throw new AppError('OTP_INVALID', 'Ask the runner for their 4-digit code.');
      if ((await hit(`collect:${part.id}`, 900)).count > 5) throw new AppError('OTP_LOCKED');
      if (c.body.otp !== part.collect_code) throw new AppError('OTP_INVALID');
    }
    await requireInvoice(q, part.id);
    await setPart(q, part, 'in_transit', actor(c), 'Your tyres are on the way.');
    if (c.body.serials?.length) await q.query('UPDATE order_parts SET serials = serials || $2::jsonb WHERE id = $1', [part.id, JSON.stringify(c.body.serials)]);
  }),
  pHandover: (c) => act(c, async (q, part, order) => {
    await ownFiles(me(c).id, partnerId(c), c.body.fileIds);
    const receivesHere = order.service === 'delivery' || (order.service === 'partner' && order.workshop_partner_id === part.partner_id);
    if (!receivesHere) throw new AppError('INVALID_STATE', 'The customer receives this order elsewhere. Use dispatch.');
    if ((await hit(`handover:${part.id}`, 900)).count > 5) throw new AppError('OTP_LOCKED');
    if (c.body.otp !== order.handover_otp) throw new AppError('OTP_INVALID', 'That code does not match the customer\'s order.');
    if (part.status !== 'ready' && part.status !== 'in_transit') throw new AppError('INVALID_STATE', 'Mark the order ready first.');
    if (c.body.serials?.length) await q.query('UPDATE order_parts SET serials = serials || $2::jsonb WHERE id = $1', [part.id, JSON.stringify(c.body.serials)]);
    if (part.status === 'ready') await requireInvoice(q, part.id);
    await fulfilPart(q, part, actor(c));
    if (order.service === 'partner') {
      // Items carried here from other partners are handed over in the same visit.
      const carried = await rows(q, "SELECT p.* FROM order_parts p WHERE p.order_id = $1 AND p.status = 'in_transit' AND EXISTS (SELECT 1 FROM tasks t WHERE t.part_id = p.id AND t.type = 'tyre_transfer' AND t.status = 'completed')", [order.id]);
      for (const other of carried) await fulfilPart(q, other, actor(c));
    }
  }),
  pInvoice: (c) => act(c, async (q, part, order) => {
    if (!order.paid_paise || ['cancelled', 'rejected', 'placed'].includes(part.status)) throw new AppError('INVALID_STATE', 'Accept the paid order before adding its invoice.');
    await ownFiles(me(c).id, partnerId(c), [c.body.fileId]);
    if (c.body.amountPaise !== part.items_paise) throw new AppError('VALIDATION', 'The invoice must be for the full price the customer paid for your items.', { expectedPaise: part.items_paise });
    const added = await q.query("INSERT INTO invoices (id, order_id, part_id, kind, number, amount_paise, file_id) VALUES ($1,$2,$3,'tyre_invoice',$4,$5,$6) ON CONFLICT DO NOTHING", [uuid(), order.id, part.id, c.body.invoiceNumber, c.body.amountPaise, c.body.fileId]);
    if (!added.rowCount) throw new AppError('CONFLICT', 'An invoice is already attached.');
    await audit(q, actor(c), 'invoice.uploaded', 'order_part', part.id, { number: c.body.invoiceNumber, amountPaise: c.body.amountPaise });
    await notify(q, order.user_id, 'invoice', `The tyre invoice for order ${order.number} is in the app.`);
  }),

  async pStock(c) {
    const partner = partnerId(c);
    const s = await settings();
    const limit = c.query.limit ?? 30;
    const cursor = decodeCursor(c.query.cursor, 1);
    const list = await asPartner(partner, (q) => rows(q, `${STOCK_SQL} WHERE ($1::uuid IS NULL OR o.id > $1) AND ($2::text IS NULL OR lower(p.sku || ' ' || b.name || ' ' || p.name || ' ' || p.size_label) LIKE '%' || lower($2) || '%') ORDER BY o.id LIMIT $3`, [cursor?.[0] ?? null, c.query.q ?? null, limit + 1]));
    const p = paged(list, limit, (x) => [x.id]);
    return { items: p.items.map((o) => stockView(o, s.stock_stale_hours)), nextCursor: p.nextCursor };
  },
  async pStockUpdate(c) {
    const partner = partnerId(c);
    const offerId = uuidParam(c, 'offerId');
    const b = c.body;
    if (me(c).role === 'helper' && (b.sellAtMrp !== undefined || b.proposedNetPricePaise !== undefined)) throw new AppError('FORBIDDEN', 'Only the shop owner changes prices.');
    await tx(async (q) => {
      if (b.version !== undefined && (b.onHand !== undefined || b.damaged !== undefined)) {
        const now = found(await one(q, 'SELECT on_hand, damaged, version FROM offers WHERE id = $1 AND partner_id = $2 FOR UPDATE', [offerId, partner]));
        if (now.version !== b.version) throw new AppError('STOCK_CHANGED', undefined, { onHand: now.on_hand, damaged: now.damaged, version: now.version });
      }
      const offer = found(await one(q, `UPDATE offers SET on_hand = coalesce($3, on_hand), damaged = coalesce($4, damaged), sell_at_mrp = coalesce($5, sell_at_mrp), proposed_net_paise = coalesce($6, proposed_net_paise),
        stock_updated_at = CASE WHEN $3::int IS NULL THEN stock_updated_at ELSE now() END WHERE id = $1 AND partner_id = $2 RETURNING *`,
        [offerId, partner, b.onHand ?? null, b.damaged ?? null, b.sellAtMrp ?? null, b.proposedNetPricePaise ?? null]));
      if (b.sellAtMrp !== undefined) await reprice(q, { offerIds: [offerId] });
      await afterStock(q, offer, partner);
      await audit(q, actor(c), 'stock.updated', 'offer', offerId, b);
    });
    return stockItem(partner, offerId);
  },
  async pStockConfirm(c) {
    const partner = partnerId(c);
    const offerId = uuidParam(c, 'offerId');
    await tx(async (q) => {
      const offer = found(await one(q, 'UPDATE offers SET stock_updated_at = now() WHERE id = $1 AND partner_id = $2 RETURNING *', [offerId, partner]));
      await touchStock(q, [offer.id]);
    });
    return stockItem(partner, offerId);
  },
  async pStockBulk(c) {
    const partner = partnerId(c);
    const input = c.body.rows as { sku: string; onHand: number; version?: number }[];
    return tx(async (q) => {
      const mine = new Map((await rows(q, 'SELECT o.id, p.sku FROM offers o JOIN products p ON p.id = o.product_id WHERE o.partner_id = $1 AND p.sku = ANY($2)', [partner, input.map((r) => r.sku)])).map((r) => [r.sku, r.id]));
      const errors = input.map((r, i) => ({ row: i + 1, sku: r.sku, message: 'Not in your offers' })).filter((e) => !mine.has(e.sku));
      // A row counted from an older figure is left alone and reported.
      const now = new Map((await rows(q, 'SELECT id, version FROM offers WHERE id = ANY($1) ORDER BY id FOR UPDATE', [[...mine.values()]])).map((r) => [r.id, r.version]));
      const stale = (r: { sku: string; version?: number }) => r.version !== undefined && mine.has(r.sku) && now.get(mine.get(r.sku)!) !== r.version;
      errors.push(...input.map((r, i) => ({ row: i + 1, sku: r.sku, message: 'The count changed since you read it' })).filter((_, i) => stale(input[i]!)));
      const good = new Map(input.filter((r) => mine.has(r.sku) && !stale(r)).map((r) => [mine.get(r.sku)!, r.onHand]));
      if (good.size) {
        const changed = await rows(q, 'UPDATE offers o SET on_hand = v.qty, stock_updated_at = now() FROM unnest($1::uuid[], $2::int[]) AS v(id, qty) WHERE o.id = v.id AND o.partner_id = $3 RETURNING o.*', [[...good.keys()], [...good.values()], partner]);
        for (const offer of changed) await afterStock(q, offer, partner);
      }
      await audit(q, actor(c), 'stock.bulk', 'partner', partner, { updated: good.size, rejected: errors.length });
      return { updated: good.size, errors };
    });
  },
  async pCatalog(c) {
    const partner = partnerId(c);
    const list = await asPartner(partner, (q) => rows(q, `SELECT p.id, p.sku, p.name, p.size_label, p.mrp_paise, p.type, p.condition, b.name AS brand_name, EXISTS (SELECT 1 FROM offers o WHERE o.product_id = p.id) AS offered
      FROM products p JOIN brands b ON b.id = p.brand_id WHERE p.active AND p.brand_id IN (SELECT brand_id FROM brand_assignments WHERE to_at IS NULL)
      AND ($1::text IS NULL OR lower(p.sku || ' ' || p.name || ' ' || p.size_label) LIKE '%' || lower($1) || '%') ORDER BY b.sort_rank, p.name, p.size_key LIMIT 200`, [c.query.q ?? null]));
    return { items: list.map((p) => ({ productId: p.id, sku: p.sku, name: p.name, size: p.size_label, brandName: p.brand_name, mrpPaise: p.mrp_paise, type: p.type, condition: p.condition, offered: p.offered })) };
  },
  async pOfferAdd(c) {
    const partner = partnerId(c);
    const b = c.body;
    const id = uuid();
    await tx(async (q) => {
      const p = found(await one(q, 'SELECT p.id, p.condition FROM products p JOIN brand_assignments a ON a.brand_id = p.brand_id AND a.partner_id = $2 AND a.to_at IS NULL WHERE p.id = $1 AND p.active', [b.productId, partner]));
      if (p.condition !== 'new' && (!b.retreader || !b.inspectionNote)) throw new AppError('VALIDATION', 'Retread and refurbished listings need the retreader and the inspection record.');
      const added = await q.query('INSERT INTO offers (id, partner_id, product_id, net_paise, on_hand, retreader, inspection_note, tread_depth_mm, manufactured) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) ON CONFLICT (partner_id, product_id) DO NOTHING',
        [id, partner, p.id, b.netPricePaise, b.onHand, b.retreader ?? null, b.inspectionNote ?? null, b.treadDepthMm ?? null, b.manufactured ?? null]);
      if (!added.rowCount) throw new AppError('CONFLICT', 'You already offer this product.');
      await audit(q, actor(c), 'offer.proposed', 'offer', id, b);
    });
    return stockItem(partner, id);
  },

  async pEvents(c) {
    const partner = partnerId(c);
    const limit = c.query.limit ?? 50;
    const cursor = decodeCursor(c.query.cursor, 1);
    const hidden = me(c).role === 'helper' ? 'payout' : '';
    const list = await asPartner(partner, (q) => cursor && isUuid(String(cursor[0]))
      ? rows(q, 'SELECT * FROM partner_events WHERE id > $1 AND kind <> $3 ORDER BY id LIMIT $2', [cursor[0], limit, hidden])
      : rows(q, 'SELECT * FROM (SELECT * FROM partner_events WHERE kind <> $2 ORDER BY id DESC LIMIT $1) e ORDER BY id', [limit, hidden]));
    const last = list.at(-1)?.id ?? cursor?.[0];
    return {
      items: list.map((e) => ({ id: e.id, at: e.created_at.toISOString(), kind: e.kind, partId: e.part_id, orderNumber: e.order_number, message: e.message, needsAck: e.needs_ack, ackedAt: iso(e.acked_at) })),
      nextCursor: last ? Buffer.from(JSON.stringify([last])).toString('base64url') : null,
    };
  },
  async pEventAck(c) {
    found(await one(db, 'UPDATE partner_events SET acked_at = coalesce(acked_at, now()), next_ring_at = CASE WHEN next_ring_at IS NULL THEN NULL ELSE now() END WHERE id = $1 AND partner_id = $2 RETURNING id', [uuidParam(c), partnerId(c)]));
    return { ok: true };
  },
  async pProfileChange(c) {
    return openTicket(me(c).id, partnerId(c), 'other', null, `Profile change request: ${c.body.message}`, []);
  },
  async pSettlements(c) {
    const partner = partnerId(c);
    const limit = c.query.limit ?? 30;
    const cursor = decodeCursor(c.query.cursor, 1);
    const list = await asPartner(partner, (q) => rows(q, 'SELECT s.*, o.number FROM settlements s JOIN orders o ON o.id = s.order_id WHERE ($1::uuid IS NULL OR s.id < $1) ORDER BY s.id DESC LIMIT $2', [cursor?.[0] ?? null, limit + 1]));
    const p = paged(list, limit, (x) => [x.id]);
    const when = await payoutDates(db, p.items as any);
    return { items: p.items.map((s) => settlementView(s, when)), nextCursor: p.nextCursor };
  },
  async pStatement(c) {
    const partner = partnerId(c);
    const list = await asPartner(partner, (q) => rows(q, "SELECT s.*, o.number FROM settlements s JOIN orders o ON o.id = s.order_id WHERE (s.created_at AT TIME ZONE 'Asia/Kolkata')::date BETWEEN $1 AND $2 ORDER BY s.id", [c.query.from, c.query.to]));
    c.reply.type('text/csv; charset=utf-8').header('content-disposition', `attachment; filename="statement-${c.query.from}-${c.query.to}.csv"`);
    return c.reply.send(csv([['settlement_id', 'order', 'net_rupees', 'adjustment_rupees', 'status', 'reference', 'created_at'], ...list.map((s) => [s.id, s.number, s.net_paise / 100, s.adjustment_paise / 100, s.status, s.reference, s.created_at.toISOString()])]));
  },
};