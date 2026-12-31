// Vendor app version 2, stage 1.
import assert from 'node:assert/strict';
import test from 'node:test';
import { randomUUID } from 'node:crypto';
import { simulatedPushes } from '../src/providers/push.ts';
import { ringPhones } from '../src/modules/ringing.ts';
import { addDays, istDay, plusMinutes } from '../src/lib/time.ts';
import { call, customer, db, DEMO, driver, drain, fails, invoice, offerOf, ok, one, orderOf, partner, pay, place, rows, signIn, staff, stock, tomorrow } from './helpers.ts';

const partnerIdOf = async (key: keyof typeof DEMO.partners) => (await one(db, 'SELECT partner_id FROM users WHERE phone = $1 AND partner_id IS NOT NULL', [DEMO.partners[key]]))!.partner_id as string;
/** The suite runs at any hour, so tests that are not about closing keep the shops open round the clock. */
const openAllDay = () => db.query("UPDATE partners SET opens = '00:00', closes = '23:59', week = NULL, paused_until = NULL");
const ringAll = async (at = new Date()) => { while ((await ringPhones(at)) > 0); };
const alerts = (partId: string) => simulatedPushes.filter((p) => p.data.partId === partId).map((p) => p.data.type);

async function paidOrder(sku = 'MRF-1856515', qty = 2) {
  const c = await customer();
  const { order } = await place(c.token, [{ sku, qty }]);
  await pay(c.token, order.id);
  const part = (await one(db, 'SELECT * FROM order_parts WHERE order_id = $1', [order.id]))!;
  return { c, order, part };
}

test('a new order rings until answered, then every phone is told to stop', async () => {
  await openAllDay();
  const mrf = await partner('mrf');
  const device = `phone-${randomUUID()}`;
  assert.equal((await ok('POST', '/v1/partner/devices', { token: mrf, body: { token: device, platform: 'android' } })).delivery, 'simulated');
  await ringAll();
  const { part } = await paidOrder();

  const start = new Date();
  await ringAll(start);
  await ringAll(plusMinutes(start, 0.1)); // too soon for a repeat
  assert.deepEqual(alerts(part.id), ['ring']);
  await ringAll(plusMinutes(start, 0.6));
  assert.deepEqual(alerts(part.id), ['ring', 'ring']);
  const waiting = (await ok('GET', '/v1/partner/ringing', { token: mrf })).items.find((x: any) => x.partId === part.id);
  assert.equal(waiting.kind, 'new_order');
  assert.ok(waiting.answerBy);

  await ringAll(plusMinutes(start, 11)); // nobody answered: the office is told, and it keeps ringing
  const flagged = await one(db, "SELECT detail FROM exceptions WHERE part_id = $1 AND kind = 'missed_sla'", [part.id]);
  assert.match(flagged!.detail, /phone them/);
  assert.equal(alerts(part.id).at(-1), 'ring');

  await ok('POST', `/v1/partner/orders/${part.id}/accept`, { token: mrf });
  await ringAll(new Date(Date.now() + 1000));
  assert.equal(alerts(part.id).at(-1), 'stop');
  const sent = alerts(part.id).length;
  await ringAll(plusMinutes(start, 30));
  assert.equal(alerts(part.id).length, sent);
  assert.ok(!(await ok('GET', '/v1/partner/ringing', { token: mrf })).items.some((x: any) => x.partId === part.id));
});

test('a closed shop gets one quiet notice and rings at opening time; a signed-out phone gets nothing', async () => {
  await openAllDay();
  const signedIn = await signIn(DEMO.partners.mrf, 'partner');
  const mrf = signedIn.accessToken as string;
  await db.query('DELETE FROM partner_devices');
  await ok('POST', '/v1/partner/devices', { token: mrf, body: { token: `phone-${randomUUID()}`, platform: 'android' } });
  await ringAll();
  const until = plusMinutes(new Date(), 180);
  const state = await ok('PUT', '/v1/partner/availability/pause', { token: mrf, body: { until: until.toISOString() } });
  assert.deepEqual([state.openNow, state.reason], [false, 'paused']);

  // Booked for tomorrow, so the order can still be placed while the shop is closed today.
  const { part } = await paidOrder();
  assert.ok(part.accept_by > until, 'the time to answer starts when the shop reopens');
  await ringAll();
  await ringAll(plusMinutes(new Date(), 60));
  assert.deepEqual(alerts(part.id), ['notice']);
  await ringAll(plusMinutes(until, 1));
  assert.deepEqual(alerts(part.id), ['notice', 'ring']);

  await ok('PUT', '/v1/partner/availability/pause', { token: mrf, body: { until: null } });
  await ok('POST', '/v1/auth/logout', { token: mrf, body: { refreshToken: signedIn.refreshToken } });
  await ringAll(plusMinutes(until, 5));
  assert.equal(alerts(part.id).length, 2);
});

test('a +/- stock change counts once however often it is sent, and never goes below zero', async () => {
  const mrf = await partner('mrf');
  const offer = await stock('MRF-1856515', 20);
  const count = async () => (await offerOf('MRF-1856515')).on_hand as number;
  const before = await count();
  const url = `/v1/partner/stock/${offer.id}/adjust`;
  const key = randomUUID();
  const first = await ok('POST', url, { token: mrf, key, body: { delta: -2, reason: 'counter_sale' } });
  assert.equal(first.onHand, before - 2);
  await ok('POST', url, { token: mrf, key, body: { delta: -2, reason: 'counter_sale' } });
  await db.query('DELETE FROM idempotency_keys WHERE key = $1', [key]); // as if it were resent days later
  assert.equal((await ok('POST', url, { token: mrf, key, body: { delta: -2, reason: 'counter_sale' } })).onHand, before - 2);
  await db.query('DELETE FROM idempotency_keys WHERE key = $1', [key]);
  await fails('IDEMPOTENCY_MISMATCH', 'POST', url, { token: mrf, key, body: { delta: -5, reason: 'counter_sale' } });
  assert.equal(await count(), before - 2);

  await Promise.all(Array.from({ length: 10 }, () => ok('POST', url, { token: mrf, body: { delta: 1, reason: 'received' } })));
  assert.equal(await count(), before + 8);
  const refused = await fails('CONFLICT', 'POST', url, { token: mrf, body: { delta: -100000, reason: 'correction' } });
  assert.equal(refused.body.error.details.onHand, before + 8);
  await fails('NOT_FOUND', 'POST', url, { token: await partner('ceat'), body: { delta: 1, reason: 'received' } });
});

test('a full count from an old figure is refused instead of overwriting newer changes', async () => {
  const mrf = await partner('mrf');
  const offer = await stock('MRF-1856515', 30);
  const url = `/v1/partner/stock/${offer.id}`;
  const seen = (await ok('GET', '/v1/partner/stock?q=MRF-1856515', { token: mrf })).items[0];
  await ok('POST', `${url}/adjust`, { token: mrf, body: { delta: -1, reason: 'counter_sale' } });
  const stale = await fails('STOCK_CHANGED', 'PATCH', url, { token: mrf, body: { onHand: 13, version: seen.version } });
  assert.equal(stale.body.error.details.onHand, seen.onHand - 1);
  const saved = await ok('PATCH', url, { token: mrf, body: { onHand: seen.onHand + 40, version: stale.body.error.details.version } });
  assert.deepEqual([saved.onHand, saved.version > stale.body.error.details.version], [seen.onHand + 40, true]);
  const bulk = await ok('POST', '/v1/partner/stock/bulk', { token: mrf, body: { rows: [{ sku: 'MRF-1856515', onHand: 5, version: seen.version }] } });
  assert.deepEqual([bulk.updated, bulk.errors.length], [0, 1]);
});

test('holidays, closed weekdays and a pause remove slots; accepted orders stay', async () => {
  await openAllDay();
  const mrf = await partner('mrf');
  const id = await partnerIdOf('mrf');
  const day = addDays(istDay(), 3);
  const open = async (date: string) => (await ok('GET', `/v1/slots?service=partner&date=${date}&localityId=jhansi-sipri-bazar`)).items.filter((x: any) => x.available).length;
  const routed = (await ok('GET', `/v1/slots?service=partner&date=${day}&localityId=jhansi-sipri-bazar`)).items.length;
  assert.ok(routed > 0);
  await db.query('DELETE FROM slot_bookings');
  assert.ok((await open(day)) > 0);

  await ok('PUT', '/v1/partner/availability/holidays', { token: mrf, body: { holidays: [{ date: day, note: 'Diwali' }] } });
  assert.equal(await open(day), 0);
  assert.ok((await open(addDays(day, 1))) > 0);
  await ok('PUT', '/v1/partner/availability/holidays', { token: mrf, body: { holidays: [] } });

  const weekday = new Date(`${day}T00:00:00Z`).getUTCDay();
  const week = Array.from({ length: 7 }, (_, i) => ({ day: i, open: i !== weekday, from: '09:00', to: '19:00' }));
  const saved = await ok('PUT', '/v1/partner/availability/week', { token: mrf, body: { days: week } });
  assert.equal(saved.week.filter((w: any) => !w.open).length, 1);
  assert.equal(await open(day), 0);
  assert.match((await one(db, 'SELECT open_hours FROM partners WHERE id = $1', [id]))!.open_hours, /9 AM to 7 PM.*closed|closed.*9 AM to 7 PM/);
  await fails('VALIDATION', 'PUT', '/v1/partner/availability/week', { token: mrf, body: { days: week.map((w) => ({ ...w, open: false })) } });

  await openAllDay();
  await ok('PUT', '/v1/partner/availability/pause', { token: mrf, body: { until: new Date(`${addDays(day, 1)}T00:00:00+05:30`).toISOString() } });
  assert.equal(await open(day), 0);
  assert.ok((await open(addDays(day, 1))) > 0);
  await fails('VALIDATION', 'PUT', '/v1/partner/availability/pause', { token: mrf, body: { until: '2020-01-01T00:00:00Z' } });
  await openAllDay();
});

test('the fitting shop walks a booking to the end without learning who else supplied it', async () => {
  await openAllDay();
  await db.query('DELETE FROM slot_bookings');
  const [mrf, ceat, ops, runner] = [await partner('mrf'), await partner('ceat'), await staff('ops'), await driver()];
  const c = await customer();
  const { order } = await place(c.token, [{ sku: 'MRF-1856515', qty: 4 }, { sku: 'CEAT-1657014', qty: 1 }]);
  await pay(c.token, order.id);
  const parts = await rows(db, 'SELECT * FROM order_parts WHERE order_id = $1', [order.id]);
  const [mrfId, ceatId] = [await partnerIdOf('mrf'), await partnerIdOf('ceat')];
  const own = parts.find((p) => p.partner_id === mrfId)!;
  const other = parts.find((p) => p.partner_id === ceatId)!;
  const number = (await orderOf(c.token, order.id)).number;

  const job = async () => (await ok('GET', '/v1/partner/jobs', { token: mrf })).items.find((j: any) => j.orderNumber === number);
  const first = await job();
  assert.equal(first.next, 'accept_order');
  assert.deepEqual(first.tyres.map((t: any) => [t.qty, t.yours, t.state]).sort(), [[1, false, 'coming'], [4, true, 'to_prepare']]);
  const supplier = (await one(db, 'SELECT * FROM partners WHERE id = $1', [ceatId]))!;
  const text = JSON.stringify(first);
  for (const secret of [supplier.id, supplier.legal_name, supplier.phone, supplier.address, other.id]) assert.ok(!text.includes(secret));
  await fails('NOT_FOUND', 'GET', `/v1/partner/jobs/${first.id}`, { token: ceat });
  await fails('NOT_FOUND', 'PATCH', `/v1/partner/jobs/${first.id}`, { token: ceat, body: { status: 'checked_in' } });

  const move = (body: object) => ok('PATCH', `/v1/partner/jobs/${first.id}`, { token: mrf, body });
  await ok('POST', `/v1/partner/orders/${own.id}/accept`, { token: mrf });
  assert.equal((await job()).next, 'mark_ready');
  await ok('POST', `/v1/partner/orders/${own.id}/ready`, { token: mrf, body: {} });
  assert.equal((await job()).next, 'add_invoice');
  await invoice(mrf, own.id);
  assert.equal((await move({ status: 'checked_in' })).next, 'wait_for_tyres');

  // The other tyres arrive with a runner.
  await ok('POST', `/v1/partner/orders/${other.id}/accept`, { token: ceat });
  await ok('POST', `/v1/partner/orders/${other.id}/ready`, { token: ceat, body: {} });
  await invoice(ceat, other.id);
  const task = (await ok('GET', '/v1/admin/tasks?type=tyre_transfer', { token: ops })).items.find((t: any) => t.orderId === order.id);
  await ok('POST', `/v1/admin/tasks/${task.id}/assign`, { token: ops, body: { driverId: runner.id } });
  const code = /code: (\d{4})/.exec((await ok('GET', '/v1/driver/tasks', { token: runner.token })).items.find((t: any) => t.id === task.id).notes)![1];
  await ok('POST', `/v1/partner/orders/${other.id}/dispatch`, { token: ceat, body: { otp: code } });
  for (const status of ['collected', 'in_transit', 'completed']) await ok('POST', `/v1/driver/tasks/${task.id}/status`, { token: runner.token, body: { status } });

  assert.equal((await job()).next, 'start');
  assert.equal((await move({ status: 'in_progress' })).next, 'check_fitment');
  const checked = await move({ fitmentVerified: true });
  assert.deepEqual([checked.next, checked.needsCustomerCode], ['finish', true]);
  const handover = (await orderOf(c.token, order.id)).handoverOtp;
  await fails('OTP_INVALID', 'PATCH', `/v1/partner/jobs/${first.id}`, { token: mrf, body: { status: 'completed' } });
  const done = await move({ status: 'completed', otp: handover });
  assert.deepEqual([done.status, done.next, done.customerPhone], ['completed', null, null]);
  assert.ok(done.tyres.every((t: any) => t.state === 'fitted'));
  assert.equal((await orderOf(c.token, order.id)).status, 'fulfilled');
});

test('a service booking reaches the shop it was made at', async () => {
  await openAllDay();
  await db.query('DELETE FROM slot_bookings');
  const c = await customer();
  const visit = await ok('POST', '/v1/visits', { token: c.token, body: { date: tomorrow(), slot: '11:00', services: ['alignment'], localityId: 'jhansi-sipri-bazar' } });
  const job = await one(db, 'SELECT j.id, u.phone FROM jobs j JOIN users u ON u.partner_id = j.partner_id WHERE j.visit_id = $1 AND u.partner_id IS NOT NULL LIMIT 1', [visit.id]);
  const shop = (await signIn(job!.phone, 'partner')).accessToken as string;
  const seen = await ok('GET', `/v1/partner/jobs/${job!.id}`, { token: shop });
  assert.deepEqual([seen.kind, seen.work[0].name, seen.next], ['visit', 'Wheel alignment', null]);
  assert.ok((await ok('GET', '/v1/partner/events?limit=100', { token: shop })).items.some((e: any) => e.kind === 'booking'));
});

test('sync sends only what changed, only to its owner, and nothing when nothing did', async () => {
  await openAllDay();
  const [mrf, ceat] = [await partner('mrf'), await partner('ceat')];
  const sync = (token: string, since?: string) => ok('GET', `/v1/partner/sync${since ? `?since=${since}` : ''}`, { token });
  const start = await sync(mrf);
  assert.deepEqual([start.full, start.changed, start.counts !== null], [true, true, true]);
  const quiet = await sync(mrf, start.cursor);
  assert.deepEqual([quiet.changed, quiet.full, quiet.stock, quiet.orders], [false, false, [], []]);
  const other = await sync(ceat);

  const offer = await stock('MRF-1856515', 40);
  const changed = await sync(mrf, quiet.cursor);
  assert.deepEqual([changed.stock.map((s: any) => s.offerId), changed.orders], [[offer.id], []]);
  assert.equal((await sync(ceat, other.cursor)).changed, false);

  const { part } = await paidOrder();
  await drain();
  const arrived = await sync(mrf, changed.cursor);
  assert.ok(arrived.orders.some((o: any) => o.id === part.id));
  assert.ok(arrived.events.some((e: any) => e.partId === part.id && e.kind === 'new_order'));
  assert.ok(arrived.jobs.length === 1 && arrived.ringing.some((r: any) => r.partId === part.id));
  assert.equal((await sync(mrf, arrived.cursor)).changed, false);
  assert.equal((await sync(mrf, 'not-a-cursor')).full, true);
});

test('the app can check its version and test its alerts', async () => {
  const config = await ok('GET', '/v1/config');
  assert.equal(config.vendorApp.minVersion, '1.0.0');
  const mrf = await partner('mrf');
  await ok('POST', '/v1/partner/devices', { token: mrf, body: { token: `phone-${randomUUID()}`, platform: 'android' } });
  assert.ok((await ok('POST', '/v1/partner/devices/test', { token: mrf })).sent >= 1);
  await fails('FORBIDDEN', 'GET', '/v1/partner/sync', { token: (await customer()).token });
  assert.equal((await call('GET', '/v1/partner/jobs')).status, 401);

});
