// Vendor app version 2, stage 3: helpers, walk-in sales, barcodes and partial accept.
import assert from 'node:assert/strict';
import test from 'node:test';
import { randomUUID } from 'node:crypto';
import { routes } from '../src/contract/routes.ts';
import { call, customer, db, DEMO, drain, fails, invoice, ledger, newPhone, offerOf, ok, one, orderOf, partner, pay, place, rows, signIn, staff, stock } from './helpers.ts';

const partnerIdOf = async (key: keyof typeof DEMO.partners) => (await one(db, 'SELECT partner_id FROM users WHERE phone = $1 AND partner_id IS NOT NULL', [DEMO.partners[key]]))!.partner_id as string;
async function helper(owner: string, name = 'Sonu') {
  const phone = newPhone();
  const added = await ok('POST', '/v1/partner/helpers', { token: owner, body: { name, phone } });
  const session = await signIn(phone, 'partner');
  return { id: added.id as string, phone, token: session.accessToken as string, refresh: session.refreshToken as string, user: session.user };
}
/** Every money field anywhere in an answer must be empty, and no amount may hide in a sentence. */
function seesNoMoney(value: unknown, where: string) {
  if (typeof value === 'string') return assert.ok(!value.includes('₹'), `${where}: ${value}`);
  if (!value || typeof value !== 'object') return;
  for (const [k, v] of Object.entries(value)) {
    if (/Paise$|payoutAccountMasked/.test(k)) assert.equal(v, null, `${where}.${k}`);
    else seesNoMoney(v, `${where}.${k}`);
  }
}
async function paidOrder(sku: string, qty: number) {
  const c = await customer();
  const { order } = await place(c.token, [{ sku, qty }]);
  await pay(c.token, order.id);
  const part = (await one(db, 'SELECT * FROM order_parts WHERE order_id = $1', [order.id]))!;
  return { c, order, part };
}

test('a helper does the shop work and never sees money, prices or bank details', async () => {
  const owner = await partner('ceat');
  const h = await helper(owner);
  assert.equal(h.user.role, 'helper');
  const { part, c, order } = await paidOrder('CEAT-1856515', 2);
  await db.query("INSERT INTO partner_events (id, partner_id, kind, message) VALUES (gen_random_uuid(), $1, 'payout', '₹5,000 paid for order X')", [part.partner_id]);

  const read = ['/v1/partner/me', '/v1/partner/today', '/v1/partner/orders', `/v1/partner/orders/${part.id}`, '/v1/partner/stock', '/v1/partner/events', '/v1/partner/ringing', '/v1/partner/sync', '/v1/partner/availability', '/v1/partner/jobs', '/v1/partner/change-requests', `/v1/partner/orders/${part.id}/bill`, '/v1/auth/me'];
  for (const url of read) seesNoMoney(await ok('GET', url, { token: h.token }), url);
  assert.ok((await ok('GET', '/v1/partner/events?limit=100', { token: owner })).items.some((e: any) => e.kind === 'payout'));
  assert.ok((await ok('GET', `/v1/partner/orders/${part.id}`, { token: owner })).netPayablePaise > 0);

  seesNoMoney(await ok('POST', `/v1/partner/orders/${part.id}/accept`, { token: h.token }), 'accept');
  const offer = await stock('CEAT-1856515', 40);
  seesNoMoney(await ok('PATCH', `/v1/partner/stock/${offer.id}`, { token: h.token, body: { onHand: 41 } }), 'count');
  await fails('FORBIDDEN', 'PATCH', `/v1/partner/stock/${offer.id}`, { token: h.token, body: { sellAtMrp: true } });
  await fails('FORBIDDEN', 'PATCH', `/v1/partner/stock/${offer.id}`, { token: h.token, body: { proposedNetPricePaise: 100_00 } });

  // Every other partner call is refused, and the list is spelled out so one cannot be opened by accident.
  const closed = Object.entries(routes).filter(([, r]) => r.path.startsWith('/v1/partner') && Array.isArray(r.auth) && !r.auth.includes('helper'));
  assert.deepEqual(closed.map(([id]) => id).sort(), ['pAlerts', 'pAlertsSet', 'pAlertsTest', 'pBillDraft', 'pBillSetup', 'pBillSetupSet', 'pCatalog', 'pHelperAdd', 'pHelperRemove', 'pHelpers', 'pHolidays', 'pInvoice', 'pMoney', 'pOfferAdd', 'pPause', 'pProfileChange', 'pSettlements', 'pStatement', 'pWeek']);
  for (const [, r] of closed) await fails('FORBIDDEN', r.method, r.path.replace(/:\w+/g, part.id), { token: h.token });

  // A helper can make the bill so the tyres may leave, without seeing it.
  const jpeg = Buffer.from('ffd8ffc00011080020004003012200021101031101ffd9', 'hex');
  const picture = (await (await import('./helpers.ts')).app.inject({ method: 'POST', url: '/v1/files?purpose=invoice', headers: { authorization: `Bearer ${owner}`, 'content-type': 'image/jpeg' }, payload: jpeg })).json().fileId;
  await ok('PUT', '/v1/partner/bill-setup', { token: owner, body: { gstin: (await import('../src/modules/gst.ts').then((g) => [...'0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ'].map((x) => `09AAPFU0939F1Z${x}`).find(g.validGstin)))!, prefix: 'HL', signatureFileId: picture, eInvoiceApplies: false, compositionScheme: false } });
  const bill = await ok('POST', `/v1/partner/orders/${part.id}/bill`, { token: h.token, body: {} });
  assert.deepEqual([bill.issued, bill.url], [true, null]);
  seesNoMoney(bill, 'bill');
  await ok('POST', `/v1/partner/orders/${part.id}/ready`, { token: h.token });
  const otp = (await orderOf(c.token, order.id)).handoverOtp;
  seesNoMoney(await ok('POST', `/v1/partner/orders/${part.id}/handover`, { token: h.token, body: { otp } }), 'handover');

  // Removing a helper signs their phone out at once.
  await fails('CONFLICT', 'POST', '/v1/partner/helpers', { token: owner, body: { name: 'Again', phone: h.phone } });
  await fails('CONFLICT', 'POST', '/v1/partner/helpers', { token: await partner('mrf'), body: { name: 'Poach', phone: h.phone } });
  await fails('NOT_FOUND', 'POST', `/v1/partner/helpers/${h.id}/remove`, { token: await partner('mrf') });
  const me = (await ok('GET', '/v1/partner/helpers', { token: owner })).items;
  assert.ok(me.some((x: any) => x.you && x.role === 'dealer') && me.some((x: any) => x.id === h.id && x.lastSignInAt));
  await fails('NOT_FOUND', 'POST', `/v1/partner/helpers/${me.find((x: any) => x.you).id}/remove`, { token: owner });
  await ok('POST', `/v1/partner/helpers/${h.id}/remove`, { token: owner });
  await fails('UNAUTHENTICATED', 'GET', '/v1/partner/today', { token: h.token });
  assert.notEqual((await call('POST', '/v1/auth/refresh', { body: { refreshToken: h.refresh } })).status, 200);
  const otpAgain = await ok('POST', '/v1/auth/otp/request', { body: { phone: h.phone, audience: 'partner' } });
  if (otpAgain.devCode) await fails('NOT_INVITED', 'POST', '/v1/auth/otp/verify', { body: { requestId: otpAgain.requestId, code: otpAgain.devCode, acceptPrivacy: true } });
  await ok('POST', '/v1/partner/helpers', { token: owner, body: { name: 'Back again', phone: h.phone } });
});

test('a walk-in sale takes stock once, and can be put back once', async () => {
  const owner = await partner('mrf');
  const offer = await stock('MRF-1856515', 10);
  const free = async () => { const o = await offerOf('MRF-1856515'); return o.on_hand - o.reserved; };
  const key = randomUUID();
  const body = { items: [{ offerId: offer.id, qty: 1 }, { offerId: offer.id, qty: 2 }], note: 'Walk-in' };
  const sale = await ok('POST', '/v1/partner/counter-sales', { token: owner, key, body });
  assert.deepEqual([sale.items.length, sale.items[0].qty, await free(), sale.canUndo, sale.shortForOrders], [1, 3, 7, true, false]);
  await db.query('DELETE FROM idempotency_keys WHERE key = $1', [key]); // as if sent again days later
  assert.equal((await ok('POST', '/v1/partner/counter-sales', { token: owner, key, body })).id, sale.id);
  await db.query('DELETE FROM idempotency_keys WHERE key = $1', [key]);
  await fails('IDEMPOTENCY_MISMATCH', 'POST', '/v1/partner/counter-sales', { token: owner, key, body: { items: [{ offerId: offer.id, qty: 9 }] } });
  assert.equal(await free(), 7);
  const refused = await fails('CONFLICT', 'POST', '/v1/partner/counter-sales', { token: owner, body: { items: [{ offerId: offer.id, qty: 500 }] } });
  assert.equal(refused.body.error.details.items[0].offerId, offer.id);
  await fails('NOT_FOUND', 'POST', '/v1/partner/counter-sales', { token: await partner('ceat'), body: { items: [{ offerId: offer.id, qty: 1 }] } });
  assert.ok((await ok('GET', '/v1/partner/counter-sales', { token: owner })).items.some((s: any) => s.id === sale.id));

  await fails('NOT_FOUND', 'POST', `/v1/partner/counter-sales/${sale.id}/undo`, { token: await partner('ceat') });
  const [a, b] = await Promise.all([1, 2].map(() => ok('POST', `/v1/partner/counter-sales/${sale.id}/undo`, { token: owner })));
  assert.deepEqual([a.undone, b.undone, await free()], [true, true, 10]);
  const moves = await rows(db, "SELECT delta FROM stock_moves WHERE offer_id = $1 AND (key LIKE 'sale:%' OR key LIKE 'undo:%')", [offer.id]);
  assert.equal(moves.reduce((n, m) => n + m.delta, 0), 0);
});

test('a barcode is learnt once and belongs to that shop alone', async () => {
  const owner = await partner('mrf');
  const offer = await stock('MRF-1856515', 10);
  const url = '/v1/partner/barcodes/8901234567890';
  await fails('NOT_FOUND', 'GET', url, { token: owner });
  await ok('PUT', url, { token: owner, body: { offerId: offer.id } });
  assert.equal((await ok('GET', url, { token: owner })).offerId, offer.id);
  await fails('NOT_FOUND', 'GET', url, { token: await partner('ceat') });
  await fails('NOT_FOUND', 'PUT', url, { token: await partner('ceat'), body: { offerId: offer.id } });
  await fails('VALIDATION', 'GET', '/v1/partner/barcodes/a%20b', { token: owner });
});

test('"I have 2 of the 4": the rest is passed on, and cancelling it refunds exactly what was not supplied', async () => {
  const owner = await partner('ceat');
  const { c, order, part } = await paidOrder('CEAT-1856515', 4);
  const url = `/v1/partner/orders/${part.id}/accept-partial`;
  const line = (await ok('GET', `/v1/partner/orders/${part.id}`, { token: owner })).lines[0];
  await fails('VALIDATION', 'POST', url, { token: owner, body: { lines: [{ lineId: line.id, have: 4 }] } });
  await fails('VALIDATION', 'POST', url, { token: owner, body: { lines: [{ lineId: line.id, have: 0 }] } });
  await fails('VALIDATION', 'POST', url, { token: owner, body: { lines: [{ lineId: line.id, have: 5 }] } });
  await fails('NOT_FOUND', 'POST', url, { token: await partner('mrf'), body: { lines: [{ lineId: line.id, have: 2 }] } });
  const events = async () => (await rows(db, "SELECT kind FROM partner_events WHERE part_id = ANY(SELECT id FROM order_parts WHERE order_id = $1) AND kind = 'order_cancelled'", [order.id])).length;
  const books = async () => Object.values(await ledger(order.id)).reduce((n, x) => n + x, 0);

  const kept = await ok('POST', url, { token: owner, body: { lines: [{ lineId: line.id, have: 2 }] } });
  assert.deepEqual([kept.status, kept.lines[0].qty, kept.invoiceAmountPaise], ['accepted', 2, part.items_paise / 2]);
  const after = await orderOf(c.token, order.id);
  assert.equal(after.bill.totalPaise, order.bill.totalPaise, 'nothing changes for the customer yet');
  const rest = after.parts.find((p: any) => p.status === 'rejected');
  assert.equal(rest.lines[0].qty, 2);
  const shelf = await offerOf('CEAT-1856515');
  assert.ok(shelf.on_hand <= shelf.reserved, 'nothing more is offered for sale');
  assert.ok((await one(db, "SELECT 1 FROM exceptions WHERE part_id = $1 AND kind = 'partner_rejected' AND status = 'open'", [rest.id])));

  assert.equal(after.canCancel, true);
  await ok('POST', `/v1/orders/${order.id}/cancel`, { token: c.token, body: { subOrderId: rest.id, reason: 'Only the two' } });
  await drain();
  const now = await orderOf(c.token, order.id);
  const refunded = Number((await one(db, "SELECT coalesce(sum(amount_paise), 0)::bigint AS n FROM refunds WHERE order_id = $1", [order.id]))!.n);
  assert.equal(refunded, order.bill.totalPaise - now.bill.totalPaise);
  assert.ok(refunded >= part.items_paise / 2);
  assert.equal(await books(), 0);
  assert.equal(await events(), 0, 'the dealer is not told to stop preparing what they keep');

  await invoice(owner, part.id);
  await ok('POST', `/v1/partner/orders/${part.id}/ready`, { token: owner });
  await ok('POST', `/v1/partner/orders/${part.id}/handover`, { token: owner, body: { otp: now.handoverOtp } });
  const paid = await one(db, 'SELECT net_paise FROM settlements WHERE part_id = $1', [part.id]);
  assert.equal(Number(paid!.net_paise), part.net_paise / 2);
  assert.equal((await orderOf(c.token, order.id)).status, 'fulfilled');
});

test('the office can move the rest to another dealer without disturbing what was kept', async () => {
  const owner = await partner('ceat');
  const { order, part } = await paidOrder('CEAT-1856515', 4);
  const line = (await ok('GET', `/v1/partner/orders/${part.id}`, { token: owner })).lines[0];
  await ok('POST', `/v1/partner/orders/${part.id}/accept-partial`, { token: owner, body: { lines: [{ lineId: line.id, have: 3 }], reason: 'One is damaged' } });
  const rest = (await one(db, "SELECT * FROM order_parts WHERE order_id = $1 AND status = 'rejected'", [order.id]))!;
  const ops = await staff('ops');
  // The backup dealer may or may not list this tyre; if they do, give them some to spare.
  await db.query("UPDATE offers SET on_hand = reserved + 10 WHERE partner_id = $1 AND product_id = (SELECT id FROM products WHERE sku = 'CEAT-1856515')", [await partnerIdOf('apollo')]);
  await ok('POST', `/v1/admin/orders/${order.id}/parts/${rest.id}/reassign`, { token: ops, body: { partnerId: await partnerIdOf('apollo'), netPricePaise: Number(rest.net_paise), reason: 'Passed on', customerApproval: 'Agreed by phone' } });
  const parts = await rows(db, 'SELECT p.status, p.partner_id, sum(l.qty)::int AS qty FROM order_parts p JOIN order_lines l ON l.part_id = p.id WHERE p.order_id = $1 GROUP BY p.id ORDER BY p.id', [order.id]);
  assert.deepEqual(parts.map((p) => [p.status, p.qty]), [['accepted', 3], ['placed', 1]]);
  const offer = await offerOf('CEAT-1856515');
  assert.ok(offer.reserved >= 3 && offer.on_hand >= 0);
  assert.equal((await rows(db, "SELECT 1 FROM partner_events WHERE part_id = $1 AND kind = 'order_cancelled'", [rest.id])).length, 0);
});
