// What the office does day to day: approvals, workshop, drivers, corrections, discount codes and triage.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { addAddress, call, customer, db, DEMO, drain, fails, invoice, ledger, newPhone, offerOf, ok, one, orderOf, partner, pay, place, signIn, staff, stock, tomorrow } from './helpers.ts';
import { runTimers } from '../src/jobs.ts';
import { addDays } from '../src/lib/time.ts';

const partnerPart = async (token: string, number: string) => (await ok('GET', '/v1/partner/orders', { token })).items.find((p: any) => p.orderNumber === number);

/** Accept, invoice and hand over one part collected at the partner. */
async function handOver(token: string, number: string, otp: string) {
  const part = await partnerPart(token, number);
  await ok('POST', `/v1/partner/orders/${part.id}/accept`, { token });
  await ok('POST', `/v1/partner/orders/${part.id}/ready`, { token });
  await invoice(token, part.id);
  await ok('POST', `/v1/partner/orders/${part.id}/handover`, { token, body: { otp } });
  return part;
}

test('a discount code is paid by the platform, and a return gives back only what was paid', async () => {
  const [owner, ops, ceat] = [await staff('owner'), await staff('ops'), await partner('ceat')];
  await fails('FORBIDDEN', 'POST', '/v1/admin/coupons', { token: ops, body: { code: 'SAVE10', kind: 'percent', value: 1000 } });
  await ok('POST', '/v1/admin/coupons', { token: owner, body: { code: 'save10', kind: 'percent', value: 1000, brandId: 'ceat', maxRedemptions: 2 } });
  const c = await customer();
  const items = [{ productId: (await stock('CEAT-1657014')).product_id, qty: 1 }, { productId: (await stock('CEAT-1856515')).product_id, qty: 1 }];
  const ask = { items, service: 'partner', date: addDays(tomorrow(), 7), slot: '10:00' };
  await fails('VALIDATION', 'POST', '/v1/quotes', { token: c.token, body: { ...ask, couponCode: 'NOPE' } });
  const quote = await ok('POST', '/v1/quotes', { token: c.token, body: { ...ask, couponCode: 'SAVE10' } });
  const discount = Math.floor(quote.bill.itemsPaise / 10);
  assert.equal(quote.couponCode, 'SAVE10');
  assert.equal(quote.bill.couponPaise, discount);
  assert.equal(quote.bill.totalPaise, quote.bill.itemsPaise - discount);

  const order = await ok('POST', '/v1/orders', { token: c.token, body: { quoteId: quote.id, acceptPolicies: true } });
  const used = async () => (await ok('GET', '/v1/admin/coupons', { token: owner })).items.find((x: any) => x.code === 'SAVE10').used;
  assert.equal(await used(), 1);
  await fails('VALIDATION', 'POST', '/v1/quotes', { token: c.token, body: { ...ask, couponCode: 'SAVE10' } }); // once per customer
  const start = await pay(c.token, order.id);
  assert.equal(start.amountPaise, quote.bill.totalPaise);
  const paid = await orderOf(c.token, order.id);
  const part = await partnerPart(ceat, paid.number);
  assert.equal(part.invoiceAmountPaise, quote.bill.itemsPaise, 'the partner still invoices the full price');
  await handOver(ceat, paid.number, paid.handoverOtp);

  const [first, second] = paid.parts[0].lines;
  const share = Math.ceil((discount * first.unitPricePaise) / quote.bill.itemsPaise);
  const request = await ok('POST', `/v1/orders/${order.id}/change-requests`, { token: c.token, body: { type: 'return', lineId: first.id, reason: 'Changed my mind' } });
  assert.equal(request.priceDifferencePaise, share - first.unitPricePaise);

  // The partner sees it, and can only record the old tyre once it is approved.
  const listed = (await ok('GET', '/v1/partner/change-requests', { token: ceat })).items.find((x: any) => x.id === request.id);
  assert.equal(listed.orderId, order.id);
  await fails('INVALID_STATE', 'POST', `/v1/partner/change-requests/${request.id}/received`, { token: ceat, body: { condition: 'good' } });
  await fails('NOT_FOUND', 'POST', `/v1/partner/change-requests/${request.id}/received`, { token: await partner('mrf'), body: { condition: 'good' } });
  await ok('POST', `/v1/admin/change-requests/${request.id}/decide`, { token: ops, body: { status: 'approved' } });
  const received = await ok('POST', `/v1/partner/change-requests/${request.id}/received`, { token: ceat, body: { condition: 'damaged', notes: 'Cut on the sidewall' } });
  assert.equal(received.received.condition, 'damaged');
  assert.ok((await ok('GET', '/v1/admin/exceptions?kind=wrong_tyre', { token: ops })).items.some((e: any) => e.orderId === order.id && e.severity === 'high'));

  await ok('POST', `/v1/admin/change-requests/${request.id}/decide`, { token: ops, body: { status: 'completed' } });
  const waiting = (await ok('GET', '/v1/admin/refunds?status=awaiting_approval', { token: owner })).items.find((r: any) => r.orderId === order.id);
  if (waiting) await ok('POST', `/v1/admin/refunds/${waiting.id}/decide`, { token: owner, body: { approve: true } });
  await drain();
  const books = await ledger(order.id);
  const offer = await offerOf('CEAT-1856515');
  assert.equal(books.customer_balance, 0, JSON.stringify(books));
  assert.equal(books.supplier_payable, offer.net_paise, 'only the kept tyre is owed');
  assert.equal(books.platform_commission, second.unitPricePaise - offer.net_paise);
  assert.equal(books.marketing_expense, -(discount - share), 'only the discount on the kept tyre remains a cost');
  const issues = (await ok('POST', '/v1/admin/finance/reconcile', { token: owner })).issues;
  assert.ok(!issues.some((i: any) => i.kind === 'unbalanced_journal' || i.kind === 'refund_total'), JSON.stringify(issues));
});

test('a discount shrinks with the order and the use is given back on cancel', async () => {
  const [owner, ops] = [await staff('owner'), await staff('ops')];
  await ok('POST', '/v1/admin/coupons', { token: owner, body: { code: 'FLAT500', kind: 'fixed', value: 50000, maxRedemptions: 1 } });
  const c = await customer();
  const productId = (await stock('CEAT-1657014')).product_id;
  const quote = await ok('POST', '/v1/quotes', { token: c.token, body: { items: [{ productId, qty: 4 }], service: 'partner', date: addDays(tomorrow(), 7), slot: '11:00', couponCode: 'FLAT500' } });
  assert.equal(quote.bill.couponPaise, 50000);
  const order = await ok('POST', '/v1/orders', { token: c.token, body: { quoteId: quote.id, acceptPolicies: true } });
  const other = await customer();
  await fails('VALIDATION', 'POST', '/v1/quotes', { token: other.token, body: { items: [{ productId, qty: 1 }], service: 'partner', date: addDays(tomorrow(), 7), slot: '11:00', couponCode: 'FLAT500' } });

  // Staff halve the quantity for the customer: half the discount stays.
  const preview = await ok('POST', `/v1/admin/orders/${order.id}/modify/preview`, { token: ops, body: { items: [{ productId, qty: 2 }] } });
  const out = await ok('POST', `/v1/admin/orders/${order.id}/modify/${preview.modificationId}/confirm`, { token: ops, body: { reason: 'Asked on the phone' } });
  assert.equal(out.order.bill.couponPaise, 25000);
  assert.equal(out.order.bill.totalPaise, out.order.bill.itemsPaise - 25000);
  await ok('POST', `/v1/orders/${order.id}/cancel`, { token: c.token, body: { reason: 'No longer needed' } });
  assert.equal((await one(db, "SELECT used FROM coupons WHERE code = 'FLAT500'"))!.used, 0);
});

test('operations propose a price rule and the owner decides when it starts', async () => {
  const [owner, ops] = [await staff('owner'), await staff('ops')];
  const offer = await offerOf('APOLLO-1657014');
  const price = async () => (await ok('GET', '/v1/admin/offers?q=apollo-1657014', { token: owner })).items[0].pricePaise;
  const before = await price();
  const body = { scope: 'sku', productId: offer.product_id, mode: 'percent', value: 2500 };
  const proposed = await ok('POST', '/v1/admin/price-rules', { token: ops, body });
  assert.deepEqual([proposed.rule.status, proposed.repriced, await price()], ['proposed', 0, before]);
  await fails('FORBIDDEN', 'POST', `/v1/admin/price-rules/${proposed.rule.id}/decide`, { token: ops, body: { approve: true } });
  await ok('POST', `/v1/admin/price-rules/${proposed.rule.id}/decide`, { token: owner, body: { approve: true } });
  const raised = await price();
  assert.notEqual(raised, before);

  const later = await ok('POST', '/v1/admin/price-rules', { token: owner, body: { ...body, value: 3000, effectiveFrom: new Date(Date.now() + 3600_000).toISOString() } });
  await runTimers();
  assert.equal(await price(), raised, 'not before its start');
  await db.query("UPDATE price_rules SET effective_from = now() - interval '1 second' WHERE id = $1", [later.rule.id]);
  await runTimers();
  assert.ok((await price()) > raised);
  for (const id of [proposed.rule.id, later.rule.id]) await ok('DELETE', `/v1/admin/price-rules/${id}`, { token: owner });
  assert.equal(await price(), before);
});

test('a catalogue import waits for the owner and can be undone; products are switched off with a reason', async () => {
  const [owner, ops] = [await staff('owner'), await staff('ops')];
  const header = 'sku,brandId,name,segment,size,mrpPaise';
  await ok('POST', '/v1/admin/products/import', { token: owner, body: { csv: `${header}\nMRF-STAGE-1,mrf,Before,passenger_car,185/70 R14,450000`, dryRun: false } });
  const csv = `${header}\nMRF-STAGE-1,mrf,After,passenger_car,185/70 R14,460000\nMRF-STAGE-2,mrf,New one,passenger_car,185/70 R14,470000`;
  await fails('APPROVAL_REQUIRED', 'POST', '/v1/admin/products/import', { token: ops, body: { csv, dryRun: false } });
  const staged = await ok('POST', '/v1/admin/products/imports', { token: ops, body: { csv } });
  assert.deepEqual([staged.status, staged.rows], ['staged', 2]);
  const product = async (sku: string) => (await one(db, 'SELECT * FROM products WHERE sku = $1', [sku]));
  assert.equal((await product('MRF-STAGE-1'))!.name, 'Before');
  await fails('FORBIDDEN', 'POST', `/v1/admin/products/imports/${staged.id}/approve`, { token: ops });
  await ok('POST', `/v1/admin/products/imports/${staged.id}/approve`, { token: owner });
  assert.equal((await product('MRF-STAGE-1'))!.name, 'After');
  await ok('POST', `/v1/admin/products/imports/${staged.id}/rollback`, { token: owner });
  assert.deepEqual([(await product('MRF-STAGE-1'))!.name, (await product('MRF-STAGE-1'))!.mrp_paise, (await product('MRF-STAGE-2'))!.active], ['Before', 450000, false]);

  const id = (await product('MRF-STAGE-1'))!.id;
  await fails('REASON_REQUIRED', 'PATCH', `/v1/admin/products/${id}`, { token: ops, body: { active: false } });
  const off = await ok('PATCH', `/v1/admin/products/${id}`, { token: ops, body: { active: false, reason: 'Discontinued' } });
  assert.deepEqual([off.active, off.name, off.mrpPaise], [false, 'Before', 450000]);
});

test('a paused brand holds paid orders until a person releases them', async () => {
  const [ops, jk] = [await staff('ops'), await partner('jk')];
  const assignment = (await ok('GET', '/v1/admin/assignments', { token: ops })).items.find((a: any) => a.brandId === 'jk');
  await fails('REASON_REQUIRED', 'POST', `/v1/admin/assignments/${assignment.id}/pause`, { token: ops, body: { paused: true } });
  assert.equal((await ok('POST', `/v1/admin/assignments/${assignment.id}/pause`, { token: ops, body: { paused: true, reason: 'Supplier stock count' } })).paused, true);
  const c = await customer();
  const { order } = await place(c.token, [{ sku: 'JK-1856515', qty: 1 }]);
  await pay(c.token, order.id);
  const number = (await orderOf(c.token, order.id)).number;
  assert.equal(await partnerPart(jk, number), undefined, 'held parts are invisible to the partner');
  const held = await ok('GET', `/v1/admin/orders/${order.id}`, { token: ops });
  assert.equal(held.parts[0].held, true);
  await fails('NOT_FOUND', 'POST', `/v1/partner/orders/${held.parts[0].id}/accept`, { token: jk });
  await ok('POST', `/v1/admin/orders/${order.id}/parts/${held.parts[0].id}/release`, { token: ops });
  assert.equal((await partnerPart(jk, number)).status, 'placed');

  // A change that brings the paused brand into a paid order must not slip past the pause.
  const b = await customer();
  const { order: swap } = await place(b.token, [{ sku: 'CEAT-1856515', qty: 1 }]);
  await pay(b.token, swap.id);
  const jkTyre = (await stock('JK-1856515')).product_id;
  const preview = await ok('POST', `/v1/orders/${swap.id}/modifications`, { token: b.token, body: { items: [{ productId: jkTyre, qty: 1 }] } });
  const out = await ok('POST', `/v1/orders/${swap.id}/modifications/${preview.modificationId}/confirm`, { token: b.token });
  if (out.duePaise) await pay(b.token, swap.id);
  assert.equal(await partnerPart(jk, (await orderOf(b.token, swap.id)).number), undefined);
  await ok('POST', `/v1/admin/assignments/${assignment.id}/pause`, { token: ops, body: { paused: false } });
});

test('staff can answer a stock check, save a location and add a private note', async () => {
  const [ops, c] = [await staff('ops'), await customer()];
  const offer = await stock('APOLLO-1856515');
  await db.query("UPDATE offers SET stock_updated_at = now() - interval '30 days' WHERE id = $1", [offer.id]);
  const quote = await ok('POST', '/v1/quotes', { token: c.token, body: { items: [{ productId: offer.product_id, qty: 1 }], service: 'partner', date: addDays(tomorrow(), 6), slot: '12:00' } });
  const order = await ok('POST', '/v1/orders', { token: c.token, body: { quoteId: quote.id, acceptPolicies: true } });
  assert.equal(order.status, 'awaiting_confirmation');
  const part = (await ok('GET', `/v1/admin/orders/${order.id}`, { token: ops })).parts[0];
  const answered = await ok('POST', `/v1/admin/orders/${order.id}/parts/${part.id}/confirm-stock`, { token: ops, body: { available: true, reason: 'Confirmed by phone' } });
  assert.equal(answered.status, 'awaiting_payment');
  await ok('PUT', `/v1/admin/orders/${order.id}/location`, { token: ops, body: { lat: 25.45, lng: 78.57, note: 'Blue gate' } });
  const noted = await ok('POST', `/v1/admin/orders/${order.id}/notes`, { token: ops, body: { note: 'Customer prefers a call first' } });
  assert.ok(noted.events.some((e: any) => e.message === 'Customer prefers a call first'));
  assert.ok(!(await orderOf(c.token, order.id)).events.some((e: any) => e.message === 'Customer prefers a call first'));
  // Stock correction and a request to recount, both seen by the partner.
  const apollo = await partner('apollo');
  await ok('POST', `/v1/admin/offers/${offer.id}/stock`, { token: ops, body: { onHand: 9, damaged: 1, reason: 'Counted on a visit' } });
  await ok('POST', `/v1/admin/offers/${offer.id}/reconfirm`, { token: ops, body: { note: 'Before Friday' } });
  const events = (await ok('GET', '/v1/partner/events?limit=100', { token: apollo })).items;
  assert.ok(events.some((e: any) => e.kind === 'stock_check' && e.needsAck));
});

test('workshop jobs: booking, technician view, sign-off; drivers need papers for a vehicle', async () => {
  const [owner, ops] = [await staff('owner'), await staff('ops')];
  const tech = await signIn(DEMO.technician.phone, 'staff');
  const mrf = (await offerOf('MRF-1856515')).partner_id;
  const walkIn = { name: 'Walk In', phone: '+919812300000', vehicle: 'Swift' };
  const booked = await ok('POST', '/v1/admin/jobs', { token: ops, body: { walkIn, partnerId: mrf, date: addDays(tomorrow(), 5), slot: '15:00', bay: 'B1', technicianId: tech.user.id } });
  const other = await ok('POST', '/v1/admin/jobs', { token: ops, body: { walkIn, partnerId: mrf, date: addDays(tomorrow(), 5), slot: '16:00' } });
  const seen = (await ok('GET', '/v1/admin/jobs', { token: tech.accessToken })).items;
  assert.deepEqual(seen.map((j: any) => j.id), [booked.id]);
  assert.equal(seen[0].technicianName, 'Demo technician');
  await fails('NOT_FOUND', 'PATCH', `/v1/admin/jobs/${other.id}`, { token: tech.accessToken, body: { status: 'checked_in' } });
  await fails('FORBIDDEN', 'PATCH', `/v1/admin/jobs/${booked.id}`, { token: tech.accessToken, body: { bay: 'B2' } });
  await fails('FORBIDDEN', 'GET', '/v1/admin/orders', { token: tech.accessToken });
  await ok('PATCH', `/v1/admin/jobs/${booked.id}`, { token: tech.accessToken, body: { status: 'checked_in', odometerKm: 100 } });
  await fails('INVALID_STATE', 'PATCH', `/v1/admin/jobs/${booked.id}`, { token: tech.accessToken, body: { signOff: true } });
  await ok('PATCH', `/v1/admin/jobs/${booked.id}`, { token: tech.accessToken, body: { status: 'in_progress' } });
  const done = await ok('PATCH', `/v1/admin/jobs/${booked.id}`, { token: tech.accessToken, body: { status: 'completed', fitmentVerified: true, signOff: true } });
  assert.ok(done.signedOffAt);

  const added = await ok('POST', '/v1/admin/staff', { token: owner, body: { phone: newPhone(), name: 'New driver', role: 'driver' } });
  assert.equal(added.password, null);
  const c = await customer();
  const address = await addAddress(c.token);
  const { order } = await place(c.token, [{ sku: 'MRF-1956016', qty: 1 }], { service: 'pickup', addressId: address.id });
  await pay(c.token, order.id);
  await fails('VALIDATION', 'PUT', `/v1/admin/orders/${order.id}/location`, { token: ops, body: { lat: 26.22, lng: 78.18 } }); // beyond the pickup radius
  const task = (await ok('GET', '/v1/admin/tasks', { token: ops })).items.find((t: any) => t.orderId === order.id && t.type === 'vehicle_pickup');
  const assign = () => call('POST', `/v1/admin/tasks/${task.id}/assign`, { token: ops, body: { driverId: added.staff.id } });
  assert.equal((await assign()).body.error.code, 'VALIDATION');
  await ok('PUT', `/v1/admin/drivers/${added.staff.id}`, { token: ops, body: { licenceNumber: 'DL-1234', licenceExpires: '2020-01-01', insuranceRef: 'POL-1', insuranceExpires: '2099-01-01' } });
  assert.equal((await assign()).body.error.code, 'VALIDATION', 'expired licence');
  await ok('PUT', `/v1/admin/drivers/${added.staff.id}`, { token: ops, body: { licenceExpires: '2099-01-01' } });
  assert.equal((await assign()).status, 200);
});

test('verification before go-live, personal refund limits, ledger corrections and triage', async () => {
  const [owner, ops, accounts] = [await staff('owner'), await staff('ops'), await staff('accounts')];
  const newPartner = await ok('POST', '/v1/admin/partners', { token: ops, body: { legalName: 'Checks Pending Tyres', phone: newPhone(), address: '1 Test Road, Jhansi', localityId: 'jhansi-civil-lines' } });
  const refused = await fails('APPROVAL_REQUIRED', 'POST', `/v1/admin/partners/${newPartner.id}/status`, { token: owner, body: { status: 'active' } });
  assert.ok(refused);
  await ok('PATCH', `/v1/admin/partners/${newPartner.id}`, { token: ops, body: { checks: { legalEntity: true, gstin: true, dealershipEvidence: true, paymentKyc: true, pickupLocation: true }, settlementDays: 7 } });
  assert.equal((await ok('POST', `/v1/admin/partners/${newPartner.id}/status`, { token: owner, body: { status: 'active' } })).settlementDays, 7);

  const c = await customer();
  const { order } = await place(c.token, [{ sku: 'CEAT-1657014', qty: 1 }]);
  await pay(c.token, order.id);
  const paid = await orderOf(c.token, order.id);
  const ceat = await partner('ceat');
  const part = await handOver(ceat, paid.number, paid.handoverOtp);
  const owed = async () => (await ok('GET', '/v1/partner/settlements', { token: ceat })).items.find((s: any) => s.partId === part.id).amountPaise;
  const before = await owed();
  await ok('POST', '/v1/admin/finance/adjustments', { token: owner, body: { orderId: order.id, debitAccount: 'refund_expense', creditAccount: 'supplier_payable', partnerId: (await offerOf('CEAT-1657014')).partner_id, amountPaise: 10000, reason: 'Valve paid by the partner' }, key: 'adjust-once-0001' });
  assert.equal(await owed(), before + 10000);

  const people = (await ok('GET', '/v1/admin/staff', { token: owner })).items;
  const opsId = people.find((p: any) => p.phone === DEMO.staff.ops.phone).id;
  await ok('PATCH', `/v1/admin/staff/${opsId}`, { token: owner, body: { refundLimitPaise: 100 } });
  const refund = await ok('POST', '/v1/admin/refunds', { token: ops, body: { orderId: order.id, amountPaise: 200, reason: 'Goodwill' } });
  assert.equal(refund.status, 'awaiting_approval');
  await ok('PATCH', `/v1/admin/staff/${opsId}`, { token: owner, body: { refundLimitPaise: null } });
  const small = await ok('POST', '/v1/admin/refunds', { token: accounts, body: { orderId: order.id, amountPaise: 200, reason: 'Goodwill' } });
  await db.query("UPDATE refunds SET status = 'failed' WHERE id = $1", [small.id]);
  await ok('POST', `/v1/admin/refunds/${small.id}/retry`, { token: accounts });
  await drain();
  assert.equal((await one(db, 'SELECT status FROM refunds WHERE id = $1', [small.id]))!.status, 'processed');

  const ticket = await ok('POST', '/v1/tickets', { token: c.token, body: { topic: 'order', orderId: order.id, message: 'Where is my invoice?' } });
  const replied = await ok('POST', `/v1/admin/tickets/${ticket.id}/messages`, { token: ops, body: { message: 'Partner is slow with invoices', internal: true } });
  assert.equal(replied.messages.length, 2);
  assert.equal((await ok('GET', `/v1/tickets/${ticket.id}`, { token: c.token })).messages.length, 1);
  const triaged = await ok('PATCH', `/v1/admin/tickets/${ticket.id}`, { token: ops, body: { priority: 'high', escalated: true, assigneeId: opsId } });
  assert.deepEqual([triaged.priority, triaged.escalated, triaged.assigneeId], ['high', true, opsId]);

  const exception = (await ok('GET', '/v1/admin/exceptions', { token: ops })).items[0];
  await ok('PATCH', `/v1/admin/exceptions/${exception.id}`, { token: ops, body: { assigneeId: opsId, severity: 'low' } });
  await fails('VALIDATION', 'PATCH', `/v1/admin/exceptions/${exception.id}`, { token: ops, body: { assigneeId: c.id } });
});

test('approved workshop extras are asked for and paid once, and never taken out of a refund too', async () => {
  const [ops, mrf] = [await staff('ops'), await partner('mrf')];
  const c = await customer();
  const { order } = await place(c.token, [{ sku: 'MRF-1856515', qty: 2 }, { sku: 'CEAT-1657014', qty: 1 }]);
  await pay(c.token, order.id);
  const booked = await ok('POST', '/v1/admin/jobs', { token: ops, body: { orderId: order.id, partnerId: (await offerOf('MRF-1856515')).partner_id, date: addDays(tomorrow(), 4), slot: '17:00' } }).catch(() => null);
  const job = booked ?? (await ok('GET', '/v1/admin/jobs', { token: ops })).items.find((j: any) => j.orderId === order.id);
  const card = (await ok('GET', '/v1/admin/jobs', { token: ops })).items.find((j: any) => j.id === job.id);
  assert.equal(card.customerName, 'Test Customer');
  await ok('POST', `/v1/admin/jobs/${job.id}/lines`, { token: ops, body: { serviceCode: 'balancing', qty: 2 } });
  const asked = (await orderOf(c.token, order.id)).pendingApprovals[0];
  await ok('POST', `/v1/orders/${order.id}/approvals/${asked.id}`, { token: c.token, body: { approve: true } });
  const owed = (await orderOf(c.token, order.id));
  const extra = asked.pricePaise;
  assert.deepEqual([owed.canPay, owed.duePaise], [true, extra]);
  assert.equal((await ok('GET', `/v1/admin/orders/${order.id}`, { token: ops })).duePaise, extra);

  // Cancelling the other brand refunds those tyres in full: the unpaid work is not netted off as well.
  const parts = (await ok('GET', `/v1/admin/orders/${order.id}`, { token: ops })).parts;
  const ceatPart = parts.find((p: any) => p.lines[0].brandName === 'CEAT');
  await ok('POST', `/v1/admin/orders/${order.id}/cancel`, { token: ops, body: { subOrderId: ceatPart.id, reason: 'Customer asked' } });
  await drain();
  const refunded = (await one(db, 'SELECT coalesce(sum(amount_paise), 0)::bigint AS n FROM refunds WHERE order_id = $1', [order.id]))!.n;
  assert.equal(Number(refunded), ceatPart.lines[0].unitPricePaise);

  const start = await pay(c.token, order.id);
  assert.equal(start.amountPaise, extra);
  const settled = await orderOf(c.token, order.id);
  assert.deepEqual([settled.canPay, settled.duePaise, settled.paymentStatus], [false, 0, 'paid']);
  assert.equal((await ledger(order.id)).customer_balance, 0);

  // Calling the job off gives the money for the work back.
  await ok('PATCH', `/v1/admin/jobs/${job.id}`, { token: ops, body: { status: 'cancelled' } });
  await drain();
  const after = (await one(db, 'SELECT coalesce(sum(amount_paise), 0)::bigint AS n FROM refunds WHERE order_id = $1', [order.id]))!.n;
  assert.equal(Number(after), Number(refunded) + extra);
  assert.equal((await ledger(order.id)).customer_balance, 0);
  assert.ok(mrf);
});

test('operations get a staff directory without phone numbers', async () => {
  const list = (await ok('GET', '/v1/admin/staff/directory', { token: await staff('ops') })).items;
  assert.ok(list.some((u: any) => u.role === 'technician'));
  assert.ok(list.every((u: any) => !('phone' in u)));
});

test('a lost database connection asks the caller to retry, and settings keep answering', async () => {
  const token = (await customer()).token;
  const real = db.query;
  const config = await ok('GET', '/v1/config');
  db.query = (async () => { throw new Error('Connection terminated due to connection timeout'); }) as typeof db.query;
  try {
    const r = await call('GET', '/v1/me', { token });
    assert.deepEqual([r.status, r.body.error.code, r.headers['retry-after']], [503, 'UNAVAILABLE', '2']);
    await new Promise((done) => setTimeout(done, 5100));
    assert.deepEqual(await ok('GET', '/v1/config'), config);
  } finally {
    db.query = real;
  }
});
