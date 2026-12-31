// Vendor app version 2, stage 4: the shop's own numbers, WhatsApp alerts and warranty claims.
import assert from 'node:assert/strict';
import test from 'node:test';
import { ringPhones } from '../src/modules/ringing.ts';
import { plusMinutes } from '../src/lib/time.ts';
import { simulatedWhatsapps } from '../src/providers/whatsapp.ts';
import { app, customer, db, DEMO, drain, fails, newPhone, ok, one, partner, pay, place, rows, staff, stock, upload } from './helpers.ts';

const partnerIdOf = async (key: keyof typeof DEMO.partners) => (await one(db, 'SELECT partner_id FROM users WHERE phone = $1 AND partner_id IS NOT NULL', [DEMO.partners[key]]))!.partner_id as string;
async function paidOrder(sku: string, qty = 1) {
  const c = await customer();
  const { order } = await place(c.token, [{ sku, qty }]);
  await pay(c.token, order.id);
  const part = (await one(db, 'SELECT * FROM order_parts WHERE order_id = $1', [order.id]))!;
  return { c, order, part };
}
const ringAll = async (at: Date) => { while ((await ringPhones(at)) > 0); };

test('a shop sees what sells, what is running out and what it was asked for, and only its own', async () => {
  const owner = await partner('ceat');
  const shop = await partnerIdOf('ceat');
  const offer = await stock('CEAT-1856515', 40);
  await ok('POST', '/v1/partner/counter-sales', { token: owner, body: { items: [{ offerId: offer.id, qty: 38 }] } });
  const { part } = await paidOrder('CEAT-1856515');
  await ok('POST', `/v1/partner/orders/${part.id}/reject`, { token: owner, body: { reason: 'Sold out' } });
  // Someone waits for a tyre of this brand that the shop has none of.
  const empty = (await one(db, 'SELECT o.id, o.product_id FROM offers o WHERE o.partner_id = $1 AND o.product_id <> (SELECT product_id FROM offers WHERE id = $2) ORDER BY o.id LIMIT 1', [shop, offer.id]))!;
  await db.query('UPDATE offers SET on_hand = reserved WHERE id = $1', [empty.id]);
  await db.query('INSERT INTO stock_alerts (user_id, product_id) VALUES ($1,$2)', [(await customer()).id, empty.product_id]);
  await db.query('UPDATE offers SET on_hand = reserved + 2 WHERE id = $1', [offer.id]);

  const r = await ok('GET', '/v1/partner/insights', { token: owner });
  const codes = r.sentences.map((s: any) => s.code);
  for (const code of ['running_out', 'asked_but_none', 'could_not_supply', 'top_seller']) assert.ok(codes.includes(code), `${code} in ${codes}`);
  assert.ok(r.topSellers.find((x: any) => x.offerId === offer.id).counter >= 38);
  assert.ok(r.runningOut.some((x: any) => x.offerId === offer.id && x.free === 2));
  assert.ok(r.missed.some((x: any) => x.productId === empty.product_id && x.waiting >= 1));
  assert.ok(r.missed.some((x: any) => x.refused >= 1));
  const own = new Set((await rows(db, 'SELECT id FROM offers WHERE partner_id = $1', [shop])).map((o) => o.id));
  for (const x of [...r.topSellers, ...r.runningOut]) assert.ok(own.has(x.offerId));
  assert.ok(!JSON.stringify(r).includes('Paise'));
});

test('WhatsApp goes only to shops that turned it on, and only while an order waits', async () => {
  const owner = await partner('mrf');
  const off = await ok('GET', '/v1/partner/alerts', { token: owner });
  assert.deepEqual([off.whatsapp, off.delivery], [false, 'simulated']);
  await fails('INVALID_STATE', 'POST', '/v1/partner/alerts/test', { token: owner });
  const quiet = await paidOrder('MRF-1856515');
  assert.ok(!simulatedWhatsapps.some((m) => m.text.includes(quiet.order.number)));

  await db.query("UPDATE partners SET opens = '00:00', closes = '23:59', week = NULL, paused_until = NULL"); // the suite runs at any hour
  const number = newPhone();
  await ok('PUT', '/v1/partner/alerts', { token: owner, body: { whatsapp: true, number } });
  assert.deepEqual((await ok('POST', '/v1/partner/alerts/test', { token: owner })), { delivery: 'simulated', status: 'sent' });
  const { order, part } = await paidOrder('MRF-1856515');
  const mine = () => simulatedWhatsapps.filter((m) => m.text.includes(order.number));
  assert.deepEqual(mine().map((m) => [m.to, m.template]), [[number, 'tyreit_new_order']]);
  await ringAll(new Date());
  await ringAll(plusMinutes(new Date(), 700));
  await drain();
  assert.deepEqual(mine().map((m) => m.template), ['tyreit_new_order', 'tyreit_answer_now']);
  const after = await ok('GET', '/v1/partner/alerts', { token: owner });
  assert.deepEqual([after.lastStatus, after.number], ['sent', number]);

  await ok('POST', `/v1/partner/orders/${part.id}/accept`, { token: owner });
  await db.query("INSERT INTO outbox (topic, payload) VALUES ('partner_alert', $1)", [JSON.stringify({ partnerId: part.partner_id, partId: part.id, template: 'tyreit_answer_now' })]);
  await drain();
  assert.equal(mine().length, 2, 'nothing once answered');
  await ok('PUT', '/v1/partner/alerts', { token: owner, body: { whatsapp: false } });
});

test('a warranty claim goes to the office with photos and its progress comes back', async () => {
  const owner = await partner('ceat');
  const jpeg = Buffer.from('ffd8ffc00011080020004003012200021101031101ffd9', 'hex');
  const sent = await app.inject({ method: 'POST', url: '/v1/files?purpose=claim', headers: { authorization: `Bearer ${owner}`, 'content-type': 'image/jpeg' }, payload: jpeg });
  const photo = sent.json().fileId as string;
  const { order } = await paidOrder('CEAT-1856515');
  const body = { tyreName: 'CEAT Milaze X3', size: '185/65 R15', weekCode: '3525', damage: 'bulge', notes: 'Bulge on the outer side', orderNumber: order.number, customerName: 'Ravi', fileIds: [photo] };

  await fails('VALIDATION', 'POST', '/v1/partner/warranty-claims', { token: owner, body: { ...body, fileIds: [] } });
  await fails('VALIDATION', 'POST', '/v1/partner/warranty-claims', { token: owner, body: { ...body, weekCode: '9925' } });
  await fails('VALIDATION', 'POST', '/v1/partner/warranty-claims', { token: owner, body: { ...body, fileIds: [await upload(owner, 'claim')] } });
  const other = await partner('mrf');
  await fails('NOT_FOUND', 'POST', '/v1/partner/warranty-claims', { token: other, body: { ...body, orderNumber: undefined } });
  const claim = await ok('POST', '/v1/partner/warranty-claims', { token: owner, body });
  assert.match(claim.number, /^WC-\d{6}$/);
  assert.deepEqual([claim.status, claim.photos.length, claim.orderNumber, claim.partnerName], ['submitted', 1, order.number, undefined]);
  assert.ok((await ok('GET', '/v1/partner/warranty-claims', { token: owner })).items.some((x: any) => x.id === claim.id));
  await fails('NOT_FOUND', 'GET', `/v1/partner/warranty-claims/${claim.id}`, { token: other });
  assert.equal((await ok('GET', '/v1/partner/warranty-claims', { token: other })).items.length, 0);

  const ops = await staff('ops');
  const url = `/v1/admin/warranty-claims/${claim.id}/status`;
  assert.ok((await ok('GET', '/v1/admin/warranty-claims?status=submitted', { token: ops })).items.some((x: any) => x.id === claim.id && x.partnerName));
  await fails('REASON_REQUIRED', 'POST', url, { token: ops, body: { status: 'rejected' } });
  await ok('POST', url, { token: ops, body: { status: 'sent_to_maker' } });
  await fails('INVALID_STATE', 'POST', url, { token: ops, body: { status: 'closed' } });
  await ok('POST', url, { token: ops, body: { status: 'approved', note: 'Replacement in a week' } });
  const now = await ok('GET', `/v1/partner/warranty-claims/${claim.id}`, { token: owner });
  assert.deepEqual([now.status, now.officeNote, now.history.map((h: any) => h.status)], ['approved', 'Replacement in a week', ['submitted', 'sent_to_maker', 'approved']]);
  assert.ok((await ok('GET', '/v1/partner/events?limit=100', { token: owner })).items.some((e: any) => e.kind === 'warranty' && e.message.includes(claim.number)));
});
