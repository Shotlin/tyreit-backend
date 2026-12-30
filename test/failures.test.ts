// When things go wrong: a partner says no, nobody answers, money does not match, goods come back.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { invoice, addAddress, call, customer, db, drain, driver, fails, ledger, offerOf, ok, one, orderOf, partner, pay, place, rows, staff, stock, upload } from './helpers.ts';
import { runHousekeeping, runTimers } from '../src/jobs.ts';
import { sign } from '../src/providers/payment.ts';
import { app } from './helpers.ts';
import { REPRICE } from '../src/modules/pricing.ts';

const partnerPart = async (token: string, number: string) => (await ok('GET', '/v1/partner/orders', { token })).items.find((p: any) => p.orderNumber === number);
const exceptions = async (token: string, orderId: string) => (await ok('GET', '/v1/admin/exceptions', { token })).items.filter((e: any) => e.orderId === orderId);

test('a partner rejects; operations move it to a backup supplier and the customer pays no more', async () => {
  const c = await customer();
  const { order } = await place(c.token, [{ sku: 'CEAT-1856515', qty: 2 }]);
  await pay(c.token, order.id);
  const paid = await orderOf(c.token, order.id);
  const [ceat, apollo, ops] = [await partner('ceat'), await partner('apollo'), await staff('ops')];
  const part = await partnerPart(ceat, paid.number);
  await ok('POST', `/v1/partner/orders/${part.id}/reject`, { token: ceat, body: { reason: 'Damaged in store' } });
  assert.equal((await exceptions(ops, order.id))[0].kind, 'partner_rejected');

  const backup = (await ok('GET', '/v1/admin/partners', { token: ops })).items.find((p: any) => p.legalName.includes('Apollo'));
  const reserved = (await offerOf('CEAT-1856515')).reserved;
  const net = part.netPayablePaise + 5000;
  const moved = await ok('POST', `/v1/admin/orders/${order.id}/parts/${part.id}/reassign`, { token: ops, body: { partnerId: backup.id, netPricePaise: net, reason: 'CEAT stock damaged' } });
  assert.equal(moved.parts[0].partnerId, backup.id);
  assert.equal(moved.parts[0].netPaise, net);
  assert.equal(moved.bill.totalPaise, paid.bill.totalPaise);
  assert.equal(moved.attention, false);
  assert.equal((await offerOf('CEAT-1856515')).reserved, reserved - 2, 'the first partner gets its stock back');
  const books = await ledger(order.id);
  assert.equal(books.supplier_payable, net);
  assert.equal(books.platform_commission, moved.bill.itemsPaise - net);
  assert.equal(books.customer_balance, 0);
  const line = await rows(db, "SELECT partner_id, sum(credit_paise - debit_paise)::bigint AS n FROM ledger_entries WHERE order_id = $1 AND account = 'supplier_payable' GROUP BY partner_id", [order.id]);
  assert.deepEqual(line.filter((l) => Number(l.n) !== 0).map((l) => l.partner_id), [backup.id]);
  await ok('POST', `/v1/partner/orders/${part.id}/accept`, { token: apollo });
  await fails('NOT_FOUND', 'GET', `/v1/partner/orders/${part.id}`, { token: ceat });
});

test('a partner who does not answer in time shows up in the queue once', async () => {
  const c = await customer();
  const { order } = await place(c.token, [{ sku: 'MRF-1956016', qty: 1 }]);
  await pay(c.token, order.id);
  await db.query("UPDATE order_parts SET accept_by = now() - interval '1 minute' WHERE order_id = $1", [order.id]);
  await runTimers();
  await runTimers();
  const ops = await staff('ops');
  const found = await exceptions(ops, order.id);
  assert.equal(found.length, 1);
  assert.equal(found[0].kind, 'missed_sla');
  await ok('POST', `/v1/admin/exceptions/${found[0].id}/resolve`, { token: ops, body: { resolution: 'Called the partner' } });
  await runTimers();
  assert.equal((await exceptions(ops, order.id)).length, 0);
});

test('a wrong amount from the provider is not accepted', async () => {
  const c = await customer();
  const { order } = await place(c.token, [{ sku: 'MRF-1658014', qty: 1 }]);
  const start = await ok('POST', `/v1/orders/${order.id}/payment`, { token: c.token, body: { method: 'upi' } });
  const event = JSON.stringify({ id: `evt_low_${order.id}`, type: 'paid', providerOrderId: start.providerOrderId, providerPaymentId: 'p', amountPaise: 100, currency: 'INR' });
  const r = await app.inject({ method: 'POST', url: '/v1/webhooks/payments', headers: { 'content-type': 'application/json', 'x-payment-signature': sign(event) }, payload: event });
  assert.equal(r.statusCode, 200);
  assert.equal((await orderOf(c.token, order.id)).status, 'awaiting_payment');
  assert.equal((await exceptions(await staff('ops'), order.id))[0].kind, 'payment_mismatch');
});

test('old stock is confirmed with the partner before the customer pays', async () => {
  const c = await customer();
  const offer = await stock('APOLLO-1856515');
  await db.query("UPDATE offers SET stock_updated_at = now() - interval '10 days' WHERE id = $1", [offer.id]);
  await runHousekeeping();
  const quote = await ok('POST', '/v1/quotes', { token: c.token, body: { items: [{ productId: offer.product_id, qty: 2 }], service: 'partner', date: new Date(Date.now() + 2 * 86400_000).toISOString().slice(0, 10), slot: '11:00' } });
  assert.equal(quote.needsStockConfirmation, true);
  const order = await ok('POST', '/v1/orders', { token: c.token, body: { quoteId: quote.id, acceptPolicies: true } });
  assert.equal(order.status, 'awaiting_confirmation');
  await fails('STOCK_CONFIRMATION_PENDING', 'POST', `/v1/orders/${order.id}/payment`, { token: c.token, body: { method: 'upi' } });
  const apollo = await partner('apollo');
  const part = await partnerPart(apollo, order.number);
  assert.equal(part.billing, null, 'no customer details before payment');
  await ok('POST', `/v1/partner/orders/${part.id}/confirm-stock`, { token: apollo, body: { available: true } });
  assert.equal((await orderOf(c.token, order.id)).status, 'awaiting_payment');
  await pay(c.token, order.id);
  assert.equal((await orderOf(c.token, order.id)).status, 'confirmed');
});

test('a failed delivery is queued, and the tyres can be sent again', async () => {
  const c = await customer();
  const { order } = await place(c.token, [{ sku: 'JK-1856515', qty: 1 }], { service: 'delivery', addressId: (await addAddress(c.token)).id });
  await pay(c.token, order.id);
  const [jk, ops, runner] = [await partner('jk'), await staff('ops'), await driver()];
  const paid = await orderOf(c.token, order.id);
  const part = await partnerPart(jk, paid.number);
  const task = (await ok('GET', '/v1/admin/tasks?type=tyre_delivery', { token: ops })).items.find((t: any) => t.orderId === order.id);
  const go = async () => {
    await ok('POST', `/v1/admin/tasks/${task.id}/assign`, { token: ops, body: { driverId: runner.id } });
    const code = /code: (\d{4})/.exec((await ok('GET', '/v1/driver/tasks', { token: runner.token })).items.find((t: any) => t.id === task.id).notes)![1];
    await invoice(jk, part.id);
    await ok('POST', `/v1/partner/orders/${part.id}/dispatch`, { token: jk, body: { otp: code } });
    await ok('POST', `/v1/driver/tasks/${task.id}/status`, { token: runner.token, body: { status: 'collected' } });
  };
  await ok('POST', `/v1/partner/orders/${part.id}/accept`, { token: jk });
  await ok('POST', `/v1/partner/orders/${part.id}/ready`, { token: jk });
  await go();
  await fails('REASON_REQUIRED', 'POST', `/v1/driver/tasks/${task.id}/status`, { token: runner.token, body: { status: 'failed' } });
  await ok('POST', `/v1/driver/tasks/${task.id}/status`, { token: runner.token, body: { status: 'failed', notes: 'Nobody home' } });
  assert.equal((await exceptions(ops, order.id))[0].kind, 'failed_delivery');
  await go();
  await ok('POST', `/v1/driver/tasks/${task.id}/status`, { token: runner.token, body: { status: 'in_transit' } });
  await ok('POST', `/v1/driver/tasks/${task.id}/status`, { token: runner.token, body: { status: 'completed', otp: paid.handoverOtp } });
  assert.equal((await orderOf(c.token, order.id)).status, 'fulfilled');
});

test('a return refunds the tyres and takes the share back from the partner', async () => {
  const c = await customer();
  const { order } = await place(c.token, [{ sku: 'MRF-2056516', qty: 2 }]);
  await pay(c.token, order.id);
  const paid = await orderOf(c.token, order.id);
  const [mrf, ops, accounts] = [await partner('mrf'), await staff('ops'), await staff('accounts')];
  const part = await partnerPart(mrf, paid.number);
  await ok('POST', `/v1/partner/orders/${part.id}/accept`, { token: mrf });
  await ok('POST', `/v1/partner/orders/${part.id}/ready`, { token: mrf });
  await fails('INVALID_STATE', 'POST', `/v1/orders/${order.id}/change-requests`, { token: c.token, body: { type: 'return', lineId: paid.parts[0].lines[0].id, reason: 'too early' } });
  await invoice(mrf, part.id);
  await ok('POST', `/v1/partner/orders/${part.id}/handover`, { token: mrf, body: { otp: paid.handoverOtp } });
  const request = await ok('POST', `/v1/orders/${order.id}/change-requests`, { token: c.token, body: { type: 'return', lineId: paid.parts[0].lines[0].id, reason: 'Wrong size for my car' } });
  const items = paid.bill.itemsPaise;
  assert.equal(request.priceDifferencePaise, -items);
  await ok('POST', `/v1/admin/change-requests/${request.id}/decide`, { token: ops, body: { status: 'approved' } });
  await ok('POST', `/v1/admin/change-requests/${request.id}/decide`, { token: ops, body: { status: 'completed' } });
  // ₹ above the limit waits for the owner.
  const waiting = (await ok('GET', '/v1/admin/refunds?status=awaiting_approval', { token: accounts })).items.find((r: any) => r.orderId === order.id);
  assert.equal(waiting.amountPaise, items);
  await fails('FORBIDDEN', 'POST', `/v1/admin/refunds/${waiting.id}/decide`, { token: ops, body: { approve: true } });
  await ok('POST', `/v1/admin/refunds/${waiting.id}/decide`, { token: await staff('owner'), body: { approve: true } });
  await drain();
  const books = await ledger(order.id);
  assert.equal(books.customer_balance, 0, JSON.stringify(books));
  assert.equal(books.supplier_payable, 0);
  assert.equal(books.platform_commission, 0);
  const settlement = (await ok('GET', '/v1/partner/settlements', { token: mrf })).items.find((s: any) => s.orderNumber === paid.number);
  assert.equal(settlement.amountPaise, 0);
  const clean = await ok('POST', '/v1/admin/finance/reconcile', { token: accounts });
  assert.ok(!clean.issues.some((i: any) => i.kind === 'unbalanced_journal' || i.kind === 'refund_total'), JSON.stringify(clean.issues));
});

test('a size exchange collects the difference before it is completed', async () => {
  const c = await customer();
  const { order } = await place(c.token, [{ sku: 'CEAT-1657014', qty: 1 }]);
  await pay(c.token, order.id);
  const paid = await orderOf(c.token, order.id);
  const [ceat, ops] = [await partner('ceat'), await staff('ops')];
  const part = await partnerPart(ceat, paid.number);
  await ok('POST', `/v1/partner/orders/${part.id}/accept`, { token: ceat });
  await ok('POST', `/v1/partner/orders/${part.id}/ready`, { token: ceat });
  await invoice(ceat, part.id);
  await ok('POST', `/v1/partner/orders/${part.id}/handover`, { token: ceat, body: { otp: paid.handoverOtp } });
  const bigger = await stock('CEAT-1856515');
  const request = await ok('POST', `/v1/orders/${order.id}/change-requests`, { token: c.token, body: { type: 'size_exchange', lineId: paid.parts[0].lines[0].id, newProductId: bigger.product_id, reason: 'Upsizing' } });
  assert.ok(request.priceDifferencePaise > 0);
  await ok('POST', `/v1/admin/change-requests/${request.id}/decide`, { token: ops, body: { status: 'approved' } });
  await fails('INVALID_STATE', 'POST', `/v1/admin/change-requests/${request.id}/decide`, { token: ops, body: { status: 'completed' } });
  assert.equal((await orderOf(c.token, order.id)).canPay, true);
  const start = await pay(c.token, order.id);
  assert.equal(start.amountPaise, request.priceDifferencePaise);
  await ok('POST', `/v1/admin/change-requests/${request.id}/decide`, { token: ops, body: { status: 'completed' } });
  assert.equal((await ledger(order.id)).customer_balance, 0);
});

test('the owner sees the day, imports products and exports reports', async () => {
  const owner = await staff('owner');
  const day = await ok('GET', '/v1/admin/overview', { token: owner });
  assert.ok(day.ordersToday > 0 && day.gmvTodayPaise > 0);
  const csvText = 'sku,brandId,name,segment,size,mrpPaise\nMRF-TEST-1,mrf,"Test, quoted",passenger_car,185/70 R14,450000\nBAD-1,nobody,X,passenger_car,185/70 R14,450000\nBAD-2,mrf,X,passenger_car,banana,450000';
  const dry = await ok('POST', '/v1/admin/products/import', { token: owner, body: { csv: csvText, dryRun: true } });
  assert.deepEqual([dry.valid, dry.created, dry.errors.length], [1, 1, 2]);
  assert.equal((await one(db, "SELECT count(*)::int AS n FROM products WHERE sku = 'MRF-TEST-1'"))!.n, 0);
  await ok('POST', '/v1/admin/products/import', { token: owner, body: { csv: csvText, dryRun: false } });
  assert.equal((await one(db, "SELECT name FROM products WHERE sku = 'MRF-TEST-1'"))!.name, 'Test, quoted');
  for (const name of ['sales', 'partners', 'finance', 'services']) {
    const r = await call('GET', `/v1/admin/reports/${name}?from=2020-01-01&to=2099-01-01`, { token: owner });
    assert.equal(r.status, 200, r.raw);
    assert.ok(r.raw.split('\r\n').length > 1, name);
  }
  const preview = await ok('POST', '/v1/admin/price-rules/preview', { token: owner, body: { scope: 'brand', brandId: 'ceat', mode: 'percent', value: 2000 } });
  assert.ok(preview.affected > 5);
  await ok('PUT', '/v1/admin/settings/pickup_fee_paise', { token: owner, body: { value: 15000 } });
  await fails('VALIDATION', 'PUT', '/v1/admin/settings/pickup_fee_paise', { token: owner, body: { value: 'free' } });
  await new Promise((r) => setTimeout(r, 10));
  assert.equal((await ok('GET', '/v1/config')).pickupFeePaise, 15000);
  await ok('PUT', '/v1/admin/settings/pickup_fee_paise', { token: owner, body: { value: 12900 } });
});

test('a price change across a large catalogue is worked off in batches', async () => {
  const owner = await staff('owner');
  const before = await offerOf('CEAT-1956016');
  const saved = { ...REPRICE };
  Object.assign(REPRICE, { inline: 2, batch: 3 });
  try {
    const added = await ok('POST', '/v1/admin/price-rules', { token: owner, body: { scope: 'brand', brandId: 'ceat', mode: 'percent', value: 2500 } });
    assert.ok(added.repriced > 5);
    assert.equal((await offerOf('CEAT-1956016')).price_paise, before.price_paise, 'not yet: queued');
    await drain();
    assert.ok((await offerOf('CEAT-1956016')).price_paise > before.price_paise);
    assert.equal((await one(db, "SELECT count(*)::int AS n FROM outbox WHERE topic = 'reprice' AND done_at IS NULL"))!.n, 0);
    await ok('DELETE', `/v1/admin/price-rules/${added.rule.id}`, { token: owner });
    await drain();
    assert.equal((await offerOf('CEAT-1956016')).price_paise, before.price_paise);
  } finally {
    Object.assign(REPRICE, saved);
  }
});
