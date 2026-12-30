// The customer buys, the partner supplies, the money is booked.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { invoice, addAddress, app, call, customer, db, drain, driver, fails, ledger, offerOf, ok, one, orderOf, partner, pay, place, rows, staff, stock, tomorrow, upload } from './helpers.ts';
import { sign } from '../src/providers/payment.ts';

test('browse: MRF comes first, prices carry MRP, a vehicle gives fit, pages do not repeat', async () => {
  const brands = await ok('GET', '/v1/brands');
  assert.equal(brands.items[0].id, 'mrf');
  const page = await ok('GET', '/v1/products?segment=passenger_car&limit=5');
  assert.equal(page.items.length, 5);
  assert.equal(page.items[0].brandId, 'mrf');
  assert.ok(page.items[0].price.pricePaise <= page.items[0].price.mrpPaise);
  const next = await ok('GET', `/v1/products?segment=passenger_car&limit=5&cursor=${page.nextCursor}`);
  assert.equal(new Set([...page.items, ...next.items].map((p: any) => p.id)).size, 10);
  const fit = await ok('GET', '/v1/products?variantId=swift-zxi&limit=50');
  assert.ok(fit.items.length > 2);
  // A chosen vehicle marks what fits; the list itself is not cut down (use `size` for that).
  assert.ok(fit.items.some((p: any) => p.fit === 'fits'));
  assert.ok(fit.items.every((p: any) => p.fit === (p.size.startsWith('185/65') && p.type === 'tyre' ? 'fits' : 'no')));
  const sized = await ok('GET', '/v1/products?size=185%2F65%20R15&limit=50');
  assert.ok(sized.items.length >= 5 && sized.items.every((p: any) => p.size.startsWith('185/65')));
  const cheap = await ok('GET', '/v1/products?segment=two_wheeler&sort=price_asc&limit=50');
  const prices = cheap.items.map((p: any) => p.price.pricePaise);
  assert.deepEqual(prices, [...prices].sort((a, b) => a - b));
  const tubes = await ok('GET', '/v1/products?type=tube');
  assert.ok(tubes.items.length >= 6, `tubes listed: ${tubes.items.length}`);
  assert.ok((await ok('GET', '/v1/products?condition=retread')).items.length >= 3);
  assert.ok((await ok('GET', '/v1/products?q=milaze')).items.length > 0);
});

test('partner fitting: order, pay, accept, ready, hand over with the customer code, close', async () => {
  const c = await customer();
  const { quote, order } = await place(c.token, [{ sku: 'MRF-1856515', qty: 4 }], { extras: ['alignment'] });
  assert.equal(order.status, 'awaiting_payment');
  assert.equal(order.bill.fittingFree, true, 'first order gets free fitting');
  assert.equal(order.bill.totalPaise, quote.bill.totalPaise);
  assert.equal(order.handoverOtp, null, 'no code before payment');
  const before = await offerOf('MRF-1856515');
  await pay(c.token, order.id);
  let mine = await orderOf(c.token, order.id);
  assert.equal(mine.status, 'confirmed');
  assert.equal(mine.paymentStatus, 'paid');
  assert.match(mine.handoverOtp, /^\d+$/);

  const dealer = await partner('mrf');
  const queue = await ok('GET', '/v1/partner/orders?status=placed', { token: dealer });
  const part = queue.items.find((p: any) => p.orderNumber === mine.number);
  assert.ok(part, 'the MRF partner sees the order');
  assert.equal(part.invoiceAmountPaise, mine.bill.itemsPaise);
  await ok('POST', `/v1/partner/orders/${part.id}/accept`, { token: dealer });
  await ok('POST', `/v1/partner/orders/${part.id}/ready`, { token: dealer, body: { dotCodes: ['3525'] } });
  const file = await upload(dealer, 'invoice');
  await fails('VALIDATION', 'POST', `/v1/partner/orders/${part.id}/invoice`, { token: dealer, body: { fileId: file, invoiceNumber: 'INV-1', amountPaise: part.netPayablePaise } });
  await ok('POST', `/v1/partner/orders/${part.id}/invoice`, { token: dealer, body: { fileId: file, invoiceNumber: 'INV-1', amountPaise: part.invoiceAmountPaise } });
  await fails('OTP_INVALID', 'POST', `/v1/partner/orders/${part.id}/handover`, { token: dealer, body: { otp: '0000' === mine.handoverOtp ? '1111' : '0000' } });
  await ok('POST', `/v1/partner/orders/${part.id}/handover`, { token: dealer, body: { otp: mine.handoverOtp } });
  mine = await orderOf(c.token, order.id);
  assert.equal(mine.status, 'fulfilled');

  const after = await offerOf('MRF-1856515');
  assert.equal(after.on_hand, before.on_hand - 4);
  assert.equal(after.reserved, before.reserved - 4);
  const invoices = await ok('GET', `/v1/orders/${order.id}/invoices`, { token: c.token });
  assert.ok(invoices.items.some((i: any) => i.kind === 'tyre_invoice' && i.url));
  assert.ok(invoices.items.some((i: any) => i.kind === 'service_invoice'));
  const link = invoices.items.find((i: any) => i.url).url;
  assert.equal((await app.inject({ url: new URL(link).pathname + new URL(link).search })).statusCode, 200);

  const settlements = await ok('GET', '/v1/partner/settlements', { token: dealer });
  const s = settlements.items.find((x: any) => x.orderNumber === mine.number);
  assert.equal(s.status, 'pending');
  const accounts = await staff('accounts');
  await ok('POST', `/v1/admin/finance/settlements/${s.id}/mark`, { token: accounts, body: { status: 'settled', reference: 'UTR123' } });
  await fails('INVALID_STATE', 'POST', `/v1/admin/finance/settlements/${s.id}/mark`, { token: accounts, body: { status: 'failed' } });
  const books = await ledger(order.id);
  assert.equal(books.customer_balance, 0, JSON.stringify(books));
  assert.equal(books.supplier_payable, 0, 'paid out');
  await ok('POST', `/v1/admin/orders/${order.id}/complete`, { token: await staff('ops') });
  await ok('POST', `/v1/orders/${order.id}/review`, { token: c.token, body: { rating: 5 } });

  const second = await place(c.token, [{ sku: 'MRF-1856515', qty: 1 }]);
  assert.equal(second.order.bill.fittingFree, false, 'only the first order is free');
  assert.ok(second.order.bill.fittingPaise > 0);
});

test('two brands go to two partners; the second set is carried to the fitting point', async () => {
  const c = await customer();
  const { order } = await place(c.token, [{ sku: 'CEAT-1856515', qty: 3 }, { sku: 'APOLLO-1657014', qty: 1 }]);
  assert.equal(order.parts.length, 2);
  await pay(c.token, order.id);
  const paid = await orderOf(c.token, order.id);
  const [ceat, apollo] = [await partner('ceat'), await partner('apollo')];
  const mine = async (token: string) => (await ok('GET', '/v1/partner/orders', { token })).items.find((p: any) => p.orderNumber === paid.number);
  const main = await mine(ceat);
  const other = await mine(apollo);
  assert.equal(main.destination.type, 'at_partner');
  assert.equal(other.destination.type, 'collect_by_runner');

  const ops = await staff('ops');
  const runner = await driver();
  const task = (await ok('GET', '/v1/admin/tasks?type=tyre_transfer', { token: ops })).items.find((t: any) => t.orderId === order.id);
  await ok('POST', `/v1/admin/tasks/${task.id}/assign`, { token: ops, body: { driverId: runner.id } });
  const seen = (await ok('GET', '/v1/driver/tasks', { token: runner.token })).items.find((t: any) => t.id === task.id);
  const code = /code: (\d{4})/.exec(seen.notes)![1];

  for (const [token, id] of [[ceat, main.id], [apollo, other.id]] as const) {
    await ok('POST', `/v1/partner/orders/${id}/accept`, { token });
    await ok('POST', `/v1/partner/orders/${id}/ready`, { token });
  }
  await fails('INVALID_STATE', 'POST', `/v1/driver/tasks/${task.id}/status`, { token: runner.token, body: { status: 'collected' } });
  await invoice(apollo, other.id);
  await ok('POST', `/v1/partner/orders/${other.id}/dispatch`, { token: apollo, body: { otp: code } });
  for (const status of ['collected', 'in_transit', 'completed']) await ok('POST', `/v1/driver/tasks/${task.id}/status`, { token: runner.token, body: { status } });
  await invoice(ceat, main.id);
  await ok('POST', `/v1/partner/orders/${main.id}/handover`, { token: ceat, body: { otp: paid.handoverOtp } });
  assert.equal((await orderOf(c.token, order.id)).status, 'fulfilled');
});

test('doorstep delivery: per-tyre fee, runner collects and delivers with the customer code', async () => {
  const c = await customer();
  const address = await addAddress(c.token);
  const { order } = await place(c.token, [{ sku: 'JK-1856515', qty: 2 }], { service: 'delivery', addressId: address.id });
  assert.ok(order.bill.serviceFeePaise >= 2 * 5000);
  assert.equal(order.bill.fittingPaise, 0);
  await pay(c.token, order.id);
  const paid = await orderOf(c.token, order.id);
  const dealer = await partner('jk');
  const part = (await ok('GET', '/v1/partner/orders', { token: dealer })).items.find((p: any) => p.orderNumber === paid.number);
  assert.equal(part.destination.type, 'deliver_to_customer');
  const ops = await staff('ops');
  const runner = await driver();
  const task = (await ok('GET', '/v1/admin/tasks?type=tyre_delivery', { token: ops })).items.find((t: any) => t.orderId === order.id);
  await ok('POST', `/v1/admin/tasks/${task.id}/assign`, { token: ops, body: { driverId: runner.id } });
  const code = /code: (\d{4})/.exec((await ok('GET', '/v1/driver/tasks', { token: runner.token })).items.find((t: any) => t.id === task.id).notes)![1];
  await ok('POST', `/v1/partner/orders/${part.id}/accept`, { token: dealer });
  await ok('POST', `/v1/partner/orders/${part.id}/ready`, { token: dealer });
  await invoice(dealer, part.id);
  await fails('OTP_INVALID', 'POST', `/v1/partner/orders/${part.id}/dispatch`, { token: dealer, body: {} });
  await ok('POST', `/v1/partner/orders/${part.id}/dispatch`, { token: dealer, body: { otp: code } });
  for (const status of ['collected', 'in_transit']) await ok('POST', `/v1/driver/tasks/${task.id}/status`, { token: runner.token, body: { status } });
  await fails('OTP_INVALID', 'POST', `/v1/driver/tasks/${task.id}/status`, { token: runner.token, body: { status: 'completed' } });
  await ok('POST', `/v1/driver/tasks/${task.id}/status`, { token: runner.token, body: { status: 'completed', otp: paid.handoverOtp } });
  assert.equal((await orderOf(c.token, order.id)).status, 'fulfilled');
});

test('vehicle pickup and drop: ₹129 within range, photos and codes at each handover', async () => {
  const c = await customer();
  const address = await addAddress(c.token);
  const { order } = await place(c.token, [{ sku: 'MRF-1956016', qty: 4 }], { service: 'pickup', addressId: address.id });
  assert.equal(order.bill.serviceFeePaise, 12900);
  await pay(c.token, order.id);
  const paid = await orderOf(c.token, order.id);
  const [ops, runner, dealer] = [await staff('ops'), await driver(), await partner('mrf')];
  const tasks = (await ok('GET', '/v1/admin/tasks', { token: ops })).items.filter((t: any) => t.orderId === order.id);
  assert.deepEqual(tasks.map((t: any) => t.type).sort(), ['vehicle_pickup', 'vehicle_return']);
  const step = async (type: string, status: string, body: Record<string, unknown> = {}) => {
    const task = tasks.find((t: any) => t.type === type);
    return call('POST', `/v1/driver/tasks/${task.id}/status`, { token: runner.token, body: { status, ...body } });
  };
  for (const t of tasks) await ok('POST', `/v1/admin/tasks/${t.id}/assign`, { token: ops, body: { driverId: runner.id } });
  const photo = await upload(runner.token);
  const proof = { odometerKm: 12000, fuel: 'half', fileIds: [photo] };
  assert.equal((await step('vehicle_pickup', 'collected')).body.error.code, 'VALIDATION');
  assert.equal((await step('vehicle_pickup', 'collected', { ...proof, otp: paid.handoverOtp })).body.error.code, 'VALIDATION', 'needs authorisation');
  assert.equal((await step('vehicle_pickup', 'collected', { ...proof, otp: paid.handoverOtp, customerAuthorised: true })).status, 200);
  for (const s of ['in_transit', 'completed']) assert.equal((await step('vehicle_pickup', s)).status, 200);
  assert.equal((await step('vehicle_return', 'collected', proof)).body.error.code, 'INVALID_STATE', 'not before the work is done');

  const part = (await ok('GET', '/v1/partner/orders', { token: dealer })).items.find((p: any) => p.orderNumber === paid.number);
  await ok('POST', `/v1/partner/orders/${part.id}/accept`, { token: dealer });
  await ok('POST', `/v1/partner/orders/${part.id}/ready`, { token: dealer });
  const job = (await ok('GET', '/v1/admin/jobs', { token: ops })).items.find((j: any) => j.orderId === order.id);
  // Extra work waits for the customer and only then joins the bill.
  await ok('PATCH', `/v1/admin/jobs/${job.id}`, { token: ops, body: { status: 'checked_in', odometerKm: 12003 } });
  await ok('POST', `/v1/admin/jobs/${job.id}/lines`, { token: ops, body: { serviceCode: 'balancing', qty: 4 } });
  const asked = await orderOf(c.token, order.id);
  assert.equal(asked.pendingApprovals.length, 1);
  assert.equal(asked.bill.totalPaise, paid.bill.totalPaise);
  await ok('POST', `/v1/orders/${order.id}/approvals/${asked.pendingApprovals[0].id}`, { token: c.token, body: { approve: true } });
  assert.equal((await orderOf(c.token, order.id)).bill.totalPaise, paid.bill.totalPaise + asked.pendingApprovals[0].pricePaise);
  await fails('INVALID_STATE', 'PATCH', `/v1/admin/jobs/${job.id}`, { token: ops, body: { status: 'completed' } });
  await ok('PATCH', `/v1/admin/jobs/${job.id}`, { token: ops, body: { status: 'completed', fitmentVerified: true, signOff: true } });
  assert.equal((await step('vehicle_return', 'collected', proof)).status, 200);
  assert.equal((await step('vehicle_return', 'in_transit')).status, 200);
  assert.equal((await step('vehicle_return', 'completed', { ...proof, otp: paid.handoverOtp })).status, 200);
  assert.equal((await orderOf(c.token, order.id)).status, 'fulfilled');
});

test('pickup is refused beyond the radius', async () => {
  const c = await customer();
  const far = await addAddress(c.token, 'jhansi-babina');
  const offer = await stock('MRF-1856515');
  await fails('PICKUP_OUT_OF_RANGE', 'POST', '/v1/quotes', { token: c.token, body: { items: [{ productId: offer.product_id, qty: 1 }], service: 'pickup', addressId: far.id, date: tomorrow(), slot: '10:00' } });
});

test('ten buyers race for the last three tyres: exactly three orders, never more', async () => {
  const offer = await stock('CEAT-2056516', 3);
  const buyers = await Promise.all(Array.from({ length: 10 }, () => customer()));
  const quotes: any[] = [];
  for (const b of buyers) quotes.push(await ok('POST', '/v1/quotes', { token: b.token, body: { items: [{ productId: offer.product_id, qty: 1 }], service: 'delivery', addressId: (await addAddress(b.token)).id, date: tomorrow(), slot: '12:00-15:00' } }));
  const results = await Promise.all(buyers.map((b, i) => call('POST', '/v1/orders', { token: b.token, body: { quoteId: quotes[i].id, acceptPolicies: true } })));
  assert.equal(results.filter((r) => r.status === 200).length, 3);
  assert.ok(results.filter((r) => r.status !== 200).every((r) => r.body.error.code === 'OUT_OF_STOCK'), results.map((r) => r.raw.slice(0, 100)).join('\n'));
  const after = await offerOf('CEAT-2056516');
  assert.equal(after.reserved - offer.reserved, 3);
  assert.ok(after.reserved <= after.on_hand);
});

test('a repeated request with the same key makes one order', async () => {
  const c = await customer();
  const offer = await stock('CEAT-1856515');
  const quote = await ok('POST', '/v1/quotes', { token: c.token, body: { items: [{ productId: offer.product_id, qty: 1 }], service: 'partner', date: tomorrow(), slot: '17:00' } });
  const key = 'same-key-123456';
  const body = { quoteId: quote.id, acceptPolicies: true };
  const [a, b] = await Promise.all([call('POST', '/v1/orders', { token: c.token, key, body }), call('POST', '/v1/orders', { token: c.token, key, body })]);
  const again = await ok('POST', '/v1/orders', { token: c.token, key, body });
  const good = [a, b].filter((r) => r.status === 200);
  assert.ok(good.length >= 1);
  assert.ok(good.every((r) => r.body.id === again.id));
  assert.equal((await one(db, 'SELECT count(*)::int AS n FROM orders WHERE user_id = $1', [c.id]))!.n, 1);
  await fails('IDEMPOTENCY_MISMATCH', 'POST', '/v1/orders', { token: c.token, key, body: { ...body, locationNote: 'x' } });
});

test('the payment webhook books money once, whatever is repeated or forged', async () => {
  const c = await customer();
  const { order } = await place(c.token, [{ sku: 'APOLLO-1856515', qty: 2 }]);
  const start = await ok('POST', `/v1/orders/${order.id}/payment`, { token: c.token, body: { method: 'card' } });
  const event = JSON.stringify({ id: `evt_${order.id}`, type: 'paid', providerOrderId: start.providerOrderId, providerPaymentId: 'pay_x', amountPaise: start.amountPaise, currency: 'INR' });
  const send = (signature: string) => app.inject({ method: 'POST', url: '/v1/webhooks/payments', headers: { 'content-type': 'application/json', 'x-payment-signature': signature }, payload: event });
  assert.equal((await send('forged')).statusCode, 401);
  const answers = await Promise.all([send(sign(event)), send(sign(event)), send(sign(event))]);
  assert.ok(answers.every((r) => r.statusCode === 200), answers.map((r) => r.body).join());
  await drain();
  const books = await ledger(order.id);
  const lines = await rows(db, 'SELECT unit_price_paise AS price, unit_net_paise AS net, qty FROM order_lines WHERE order_id = $1', [order.id]);
  const net = lines.reduce((n, l) => n + l.net * l.qty, 0);
  const items = lines.reduce((n, l) => n + l.price * l.qty, 0);
  assert.equal(books.supplier_payable, net);
  assert.equal(books.platform_commission, items - net);
  assert.equal(books.gateway_clearing, -start.amountPaise);
  assert.equal(books.customer_balance, 0);
});

test('cancelling a paid order refunds in full and returns the stock', async () => {
  const c = await customer();
  const { order } = await place(c.token, [{ sku: 'MRF-2156017', qty: 2 }]);
  const held = await offerOf('MRF-2156017');
  await pay(c.token, order.id);
  const cancelled = await ok('POST', `/v1/orders/${order.id}/cancel`, { token: c.token, body: { reason: 'Changed my mind' } });
  assert.equal(cancelled.status, 'cancelled');
  await drain();
  const after = await orderOf(c.token, order.id);
  assert.equal(after.paymentStatus, 'refunded');
  assert.equal((await offerOf('MRF-2156017')).reserved, held.reserved - 2);
  const books = await ledger(order.id);
  for (const [account, balance] of Object.entries(books)) assert.equal(balance, 0, `${account} should be back to zero: ${JSON.stringify(books)}`);
});

test('changing an order takes or returns the difference', async () => {
  const c = await customer();
  const { order } = await place(c.token, [{ sku: 'CEAT-1657014', qty: 2 }]);
  await pay(c.token, order.id);
  const bigger = await stock('CEAT-1856515');
  const preview = await ok('POST', `/v1/orders/${order.id}/modifications`, { token: c.token, body: { items: [{ productId: bigger.product_id, qty: 2 }] } });
  assert.equal(preview.sizeChanged, true);
  assert.ok(preview.differencePaise > 0);
  const confirm = await ok('POST', `/v1/orders/${order.id}/modifications/${preview.modificationId}/confirm`, { token: c.token });
  assert.equal(confirm.applied, false);
  assert.equal(confirm.duePaise, preview.differencePaise);
  await pay(c.token, order.id);
  let now = await orderOf(c.token, order.id);
  assert.equal(now.bill.totalPaise, preview.newTotalPaise);
  assert.equal(now.parts[0].lines[0].size.includes('185/65'), true);
  // And back down: the excess comes back without asking.
  const smaller = await stock('CEAT-1657014');
  const down = await ok('POST', `/v1/orders/${order.id}/modifications`, { token: c.token, body: { items: [{ productId: smaller.product_id, qty: 1 }] } });
  assert.ok(down.differencePaise < 0);
  const applied = await ok('POST', `/v1/orders/${order.id}/modifications/${down.modificationId}/confirm`, { token: c.token });
  assert.equal(applied.applied, true);
  await drain();
  now = await orderOf(c.token, order.id);
  assert.equal(now.paymentStatus, 'part_refunded');
  const books = await ledger(order.id);
  assert.equal(books.customer_balance, 0, JSON.stringify(books));
  assert.equal(-books.gateway_clearing!, now.bill.totalPaise);
});

test('an unpaid hold runs out and frees the stock; money that arrives too late is sent back', async () => {
  const { runTimers } = await import('../src/jobs.ts');
  const c = await customer();
  const { order } = await place(c.token, [{ sku: 'JK-2156016', qty: 2 }]);
  const start = await ok('POST', `/v1/orders/${order.id}/payment`, { token: c.token, body: { method: 'upi' } });
  const held = await offerOf('JK-2156016');
  await db.query("UPDATE orders SET hold_expires_at = now() - interval '1 second' WHERE id = $1", [order.id]);
  await runTimers();
  assert.equal((await orderOf(c.token, order.id)).status, 'expired');
  assert.equal((await offerOf('JK-2156016')).reserved, held.reserved - 2);
  await fails('HOLD_EXPIRED', 'POST', `/v1/orders/${order.id}/payment`, { token: c.token, body: { method: 'upi' } });
  // All the stock has gone to someone else by the time the old payment lands.
  await db.query('UPDATE offers SET on_hand = reserved WHERE id = $1', [held.id]);
  await ok('POST', `/v1/dev/payments/${start.providerOrderId}/complete`, { body: { outcome: 'success' } });
  await drain();
  const after = await orderOf(c.token, order.id);
  assert.equal(after.paymentStatus, 'refunded');
  assert.equal((await ledger(order.id)).customer_balance, 0);
});

test('a price is fixed when the order is placed', async () => {
  const c = await customer();
  const owner = await staff('owner');
  const offer = await stock('APOLLO-1657014');
  await ok('PATCH', `/v1/admin/offers/${offer.id}`, { token: owner, body: { netPricePaise: 120000 } });
  const made = await ok('POST', '/v1/admin/price-rules', { token: owner, body: { scope: 'sku', productId: offer.product_id, mode: 'fixed', value: 9900 } });
  const { order } = await place(c.token, [{ sku: 'APOLLO-1657014', qty: 1 }]);
  assert.equal(order.parts[0].lines[0].unitPricePaise, 129900, 'net 1200 plus markup is sold at 1299');
  await ok('DELETE', `/v1/admin/price-rules/${made.rule.id}`, { token: owner });
  await pay(c.token, order.id);
  assert.equal((await orderOf(c.token, order.id)).parts[0].lines[0].unitPricePaise, 129900);
  const books = await ledger(order.id);
  assert.equal(books.platform_commission, 9900);
  assert.equal(books.supplier_payable, 120000);
});
