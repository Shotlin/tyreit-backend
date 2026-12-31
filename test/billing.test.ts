// Vendor app version 2, stage 2: the dealer's GST bill and payment dates.
import assert from 'node:assert/strict';
import test from 'node:test';
import { inWords, split, stateOfPin, validGstin } from '../src/modules/gst.ts';
import { addDays, istDay } from '../src/lib/time.ts';
import { app, call, customer, db, fails, ok, one, orderOf, partner, pay, place, staff, upload } from './helpers.ts';

// The smallest header a JPEG needs for its size to be read.
const JPEG = Buffer.from('ffd8ffc0001108002000400301220002110103110 1ffd9'.replaceAll(' ', ''), 'hex');
async function picture(token: string) {
  const r = await app.inject({ method: 'POST', url: '/v1/files?purpose=invoice', headers: { authorization: `Bearer ${token}`, 'content-type': 'image/jpeg' }, payload: JPEG });
  assert.equal(r.statusCode, 200, r.body);
  return r.json().fileId as string;
}
/** A well-formed GSTIN in Uttar Pradesh, with its check digit found by trying each one. */
const GSTIN = [...'0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ'].map((c) => `09AAPFU0939F1Z${c}`).find(validGstin)!;

async function acceptedOrder(token: string, sku = 'CEAT-1856515', qty = 2) {
  const c = await customer('Ravi Kumar');
  const { order } = await place(c.token, [{ sku, qty }]);
  await pay(c.token, order.id);
  const part = (await one(db, 'SELECT * FROM order_parts WHERE order_id = $1', [order.id]))!;
  await ok('POST', `/v1/partner/orders/${part.id}/accept`, { token });
  return { c, order, part };
}

test('tax is split out of the price exactly, and the lookups hold', () => {
  for (const total of [1, 99, 100_00, 4_999_00, 123_456_78]) {
    for (const rate of [5, 18]) {
      for (const inter of [true, false]) {
        const t = split(total, rate, inter);
        assert.equal(t.taxablePaise + t.cgstPaise + t.sgstPaise + t.igstPaise, total);
        assert.equal(t.cgstPaise, t.sgstPaise);
      }
    }
  }
  assert.equal(split(118_00, 18, false).cgstPaise, 9_00);
  assert.ok(validGstin('27AAPFU0939F1ZV'));
  assert.ok(!validGstin('27AAPFU0939F1ZA'));
  assert.deepEqual([stateOfPin('284001'), stateOfPin('472001'), stateOfPin('110001')], ['09', '23', '07']);
  assert.equal(inWords(1_23_45_678_90), 'Rupees One Crore Twenty Three Lakh Forty Five Thousand Six Hundred Seventy Eight and Ninety Paise only');
});

test('a dealer sets up once, then each order gets a numbered PDF bill that lets the tyres leave', async () => {
  const ceat = await partner('ceat');
  const { part, c } = await acceptedOrder(ceat);
  const url = `/v1/partner/orders/${part.id}/bill`;

  const before = await ok('GET', '/v1/partner/bill-setup', { token: ceat });
  assert.equal(before.ready, false);
  assert.ok((await ok('GET', url, { token: ceat })).blockers.some((b: any) => b.code === 'setup_needed'));
  await fails('INVALID_STATE', 'POST', url, { token: ceat, body: {} });

  const setup = { gstin: GSTIN, prefix: 'CT', eInvoiceApplies: false, compositionScheme: false, signatureFileId: await picture(ceat), terms: 'Warranty as per the maker.' };
  await fails('VALIDATION', 'PUT', '/v1/partner/bill-setup', { token: ceat, body: { ...setup, gstin: '09AAPFU0939F1Z?' } });
  await fails('VALIDATION', 'PUT', '/v1/partner/bill-setup', { token: ceat, body: { ...setup, signatureFileId: await upload(ceat, 'invoice') } });
  const saved = await ok('PUT', '/v1/partner/bill-setup', { token: ceat, body: setup });
  assert.deepEqual([saved.ready, saved.stateName], [true, 'Uttar Pradesh']);
  assert.match(saved.nextNumber, /^CT\/\d\d-\d\d\/0001$/);

  const preview = await ok('GET', url, { token: ceat });
  assert.equal(preview.canIssue, true, JSON.stringify(preview.blockers));
  assert.equal(preview.totals.totalPaise, part.items_paise);
  assert.deepEqual([preview.lines[0].hsn, preview.lines[0].ratePercent, preview.interState], ['401110', 18, false]);
  assert.equal(preview.totals.taxablePaise + preview.totals.cgstPaise + preview.totals.sgstPaise, part.items_paise);
  const draft = await call('GET', `${url}/draft`, { token: ceat });
  assert.equal(draft.status, 200);
  assert.ok(draft.raw.startsWith('%PDF-') && draft.raw.includes('(DRAFT)'));

  const key = 'issue-once-0001';
  const bill = await ok('POST', url, { token: ceat, key, body: {} });
  assert.deepEqual([bill.issued, bill.number], [true, saved.nextNumber]);
  assert.equal((await ok('POST', url, { token: ceat, key, body: {} })).number, bill.number);
  await fails('CONFLICT', 'POST', url, { token: ceat, body: {} });

  const file = await call('GET', new URL(bill.url).pathname + new URL(bill.url).search);
  assert.ok(file.raw.startsWith('%PDF-') && file.raw.includes(bill.number) && file.raw.includes(GSTIN) && !file.raw.includes('(DRAFT)'));
  assert.equal((await ok('GET', `/v1/partner/orders/${part.id}`, { token: ceat })).invoiceUploaded, true);
  await ok('POST', `/v1/partner/orders/${part.id}/ready`, { token: ceat });
  await fails('NOT_FOUND', 'GET', url, { token: await partner('mrf') });

  // A later change of rate or address does not rewrite a bill already issued.
  await db.query("UPDATE bill_setup SET address = 'Somewhere new'");
  assert.equal((await ok('GET', url, { token: ceat })).seller.address, bill.seller.address);
  assert.ok((await orderOf(c.token, part.order_id)).invoices?.length ?? true);
});

test('numbers run in order with none skipped, even when issued together', async () => {
  const ceat = await partner('ceat');
  const parts = [];
  for (let i = 0; i < 4; i++) parts.push((await acceptedOrder(ceat, 'CEAT-1856515', 1)).part);
  const start = Number((await ok('GET', '/v1/partner/bill-setup', { token: ceat })).nextNumber.split('/')[2]);
  const bills = await Promise.all(parts.map((p) => ok('POST', `/v1/partner/orders/${p.id}/bill`, { token: ceat, body: {} })));
  assert.deepEqual(bills.map((b) => Number(b.number.split('/')[2])).sort((a, b) => a - b), [0, 1, 2, 3].map((i) => start + i));
});

test('a name the bill cannot print is asked for in English; composition shops upload their own', async () => {
  const ceat = await partner('ceat');
  const { part, c } = await acceptedOrder(ceat, 'CEAT-1856515', 1);
  await db.query("UPDATE orders SET address = NULL WHERE id = $1", [part.order_id]);
  await db.query("UPDATE users SET name = 'रवि' WHERE id = $1", [c.id]);
  const url = `/v1/partner/orders/${part.id}/bill`;
  assert.deepEqual((await ok('GET', url, { token: ceat })).blockers.map((b: any) => b.code), ['name_not_printable']);
  await db.query('UPDATE bill_setup SET composition = true');
  assert.ok((await ok('GET', url, { token: ceat })).blockers.some((b: any) => b.code === 'composition_scheme'));
  await db.query('UPDATE bill_setup SET composition = false');
  const bill = await ok('POST', url, { token: ceat, body: { buyerName: 'Ravi' } });
  assert.equal(bill.buyer.name, 'Ravi');
});

test('each payout shows its date, or in plain words what it waits for', async () => {
  const ceat = await partner('ceat');
  const { part, c, order } = await acceptedOrder(ceat, 'CEAT-1856515', 2);
  await ok('POST', `/v1/partner/orders/${part.id}/bill`, { token: ceat, body: {} });
  await ok('POST', `/v1/partner/orders/${part.id}/ready`, { token: ceat });
  const otp = (await orderOf(c.token, order.id)).handoverOtp;
  await ok('POST', `/v1/partner/orders/${part.id}/handover`, { token: ceat, body: { otp } });
  const mine = async () => (await ok('GET', '/v1/partner/settlements', { token: ceat })).items.find((s: any) => s.partId === part.id);

  const due = await mine();
  assert.equal(due.holdReason, null);
  assert.ok(due.expectedOn >= addDays(istDay(), 2) && due.expectedOn <= addDays(istDay(), 3));
  assert.notEqual(new Date(`${due.expectedOn}T00:00:00Z`).getUTCDay(), 0, 'not a Sunday');
  const money = await ok('GET', '/v1/partner/money', { token: ceat });
  assert.ok(money.dates.some((d: any) => d.date === due.expectedOn && d.amountPaise >= due.amountPaise));
  assert.equal(money.comingPaise, money.holds.reduce((n: number, h: any) => n + h.amountPaise, 0) + money.dates.reduce((n: number, d: any) => n + d.amountPaise, 0));

  const line = (await orderOf(c.token, order.id)).lines?.[0] ?? (await one(db, 'SELECT id FROM order_lines WHERE part_id = $1', [part.id]));
  await ok('POST', `/v1/orders/${order.id}/change-requests`, { token: c.token, body: { type: 'return', lineId: line.id, reason: 'Changed my mind' } });
  assert.equal((await mine()).holdReason, 'return_open');
  const accounts = await staff('accounts');
  const refused = await fails('INVALID_STATE', 'POST', `/v1/admin/finance/settlements/${due.id}/mark`, { token: accounts, body: { status: 'settled', reference: 'UTR1' } });
  assert.match(refused.body.error.message, /return or exchange/);
  const admin = (await ok('GET', '/v1/admin/finance/settlements', { token: accounts })).items.find((s: any) => s.id === due.id);
  assert.equal(admin.holdReason, 'return_open');
});
