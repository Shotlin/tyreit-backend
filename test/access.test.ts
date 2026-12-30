// Who may see and do what, and what never leaves the server.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { addAddress, app, call, customer, db, DEMO, drain, driver, fails, ledger, newPhone, offerOf, ok, one, orderOf, partner, pay, place, rows, signIn, staff, stock, tomorrow, upload } from './helpers.ts';
import { routes } from '../src/contract/routes.ts';
import { buildOpenApi } from '../src/contract/openapi.ts';
import { asPartner } from '../src/lib/db.ts';

test('the published contract is the one the server runs', () => {
  const published = readFileSync(new URL('../contract/openapi.json', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
  assert.equal(published.trim(), buildOpenApi().trim(), 'run `npm run contract`');
});

test('every route that is not public refuses a caller without a token, and a signed-in customer elsewhere', async () => {
  const c = await customer();
  const id = '00000000-0000-7000-8000-000000000000';
  for (const [name, r] of Object.entries(routes)) {
    if (r.auth === 'public' || r.auth === 'optional') continue;
    const url = r.path.replace(/:[a-zA-Z]+/g, id);
    assert.equal((await call(r.method, url)).status, 401, `${name} without a token`);
    if (!r.auth.includes('customer')) assert.equal((await call(r.method, url, { token: c.token })).status, 403, `${name} as a customer`);
  }
});

test('partners and customers cannot reach each other\'s records, even by id', async () => {
  const [a, b] = [await customer(), await customer()];
  const { order } = await place(a.token, [{ sku: 'MRF-1856515', qty: 1 }]);
  await pay(a.token, order.id);
  await fails('NOT_FOUND', 'GET', `/v1/orders/${order.id}`, { token: b.token });
  await fails('NOT_FOUND', 'POST', `/v1/orders/${order.id}/cancel`, { token: b.token, body: { reason: 'not mine' } });
  await fails('NOT_FOUND', 'GET', `/v1/orders/${order.id}/invoices`, { token: b.token });

  const [mrf, ceat] = [await partner('mrf'), await partner('ceat')];
  const paid = await orderOf(a.token, order.id);
  const part = (await ok('GET', '/v1/partner/orders', { token: mrf })).items.find((p: any) => p.orderNumber === paid.number);
  await fails('NOT_FOUND', 'GET', `/v1/partner/orders/${part.id}`, { token: ceat });
  await fails('NOT_FOUND', 'POST', `/v1/partner/orders/${part.id}/accept`, { token: ceat });
  await fails('NOT_FOUND', 'PATCH', `/v1/partner/stock/${(await offerOf('MRF-1856515')).id}`, { token: ceat, body: { onHand: 0 } });
  assert.ok(!(await ok('GET', '/v1/partner/orders', { token: ceat })).items.some((p: any) => p.orderNumber === paid.number));

  // The database itself hides other partners, even from a query that forgets to filter.
  const ids = await rows(db, "SELECT partner_id FROM users WHERE phone = ANY($1) AND audience = 'partner'", [[DEMO.partners.ceat]]);
  const ceatId = ids[0]!.partner_id;
  const seen = await asPartner(ceatId, async (q) => ({
    offers: (await q.query('SELECT DISTINCT partner_id FROM offers')).rows.map((r) => r.partner_id),
    parts: (await q.query('SELECT DISTINCT partner_id FROM order_parts')).rows.map((r) => r.partner_id),
    partners: (await q.query('SELECT id FROM partners')).rows.map((r) => r.id),
    orders: (await q.query('SELECT 1 FROM orders WHERE id = $1', [order.id])).rowCount,
  }));
  assert.deepEqual(seen.offers, [ceatId]);
  assert.ok(seen.parts.every((x) => x === ceatId));
  assert.deepEqual(seen.partners, [ceatId]);
  assert.equal(seen.orders, 0);
  await assert.rejects(asPartner(ceatId, (q) => q.query('SELECT phone FROM users')), /permission denied/);
});

test('customers never see who the dealer is, what they are paid or the margin', async () => {
  const c = await customer();
  const { quote, order } = await place(c.token, [{ sku: 'CEAT-1856515', qty: 2 }]);
  await pay(c.token, order.id);
  const answers = [
    quote, await orderOf(c.token, order.id), await ok('GET', '/v1/service-partners'), await ok('GET', '/v1/products?limit=50', { token: c.token }),
    await ok('GET', '/v1/brands'), await ok('GET', '/v1/config'), await ok('GET', '/v1/me/export', { token: c.token }),
  ];
  const text = JSON.stringify(answers);
  const names = (await rows(db, 'SELECT legal_name FROM partners')).map((r) => r.legal_name);
  for (const name of names) assert.ok(!text.includes(name), `customer answers mention ${name}`);
  for (const field of ['netPrice', 'net_paise', 'unitNet', 'netPaise', 'commission', 'legalName', 'payout']) assert.ok(!text.includes(field), `customer answers contain ${field}`);
  // A dealer sees their own money, never the platform's margin.
  const ceat = await partner('ceat');
  assert.ok(!JSON.stringify(await ok('GET', '/v1/partner/orders', { token: ceat })).includes('commission'));
});

test('staff roles are limited to their job, and every override is recorded', async () => {
  const [owner, ops, accounts] = [await staff('owner'), await staff('ops'), await staff('accounts')];
  const offer = await stock('BRIDGESTONE-1856515');
  await fails('FORBIDDEN', 'PATCH', `/v1/admin/offers/${offer.id}`, { token: ops, body: { overridePaise: 500000, reason: 'try' } });
  await fails('FORBIDDEN', 'GET', '/v1/admin/finance/ledger', { token: ops });
  await fails('FORBIDDEN', 'GET', '/v1/admin/audit', { token: accounts });
  await fails('REASON_REQUIRED', 'PATCH', `/v1/admin/offers/${offer.id}`, { token: owner, body: { overridePaise: 500000 } });
  const changed = await ok('PATCH', `/v1/admin/offers/${offer.id}`, { token: owner, body: { overridePaise: 500000, reason: 'Festival price' } });
  assert.equal(changed.pricePaise, 500000);
  const audit = await ok('GET', `/v1/admin/audit?entity=offer&entityId=${offer.id}`, { token: owner });
  assert.equal(audit.items[0].reason, 'Festival price');
  assert.equal(audit.items[0].detail.before.overridePaise, null);
  await assert.rejects(db.query('UPDATE audit_events SET reason = $1', ['edited']), /append-only/);
  await assert.rejects(db.query('DELETE FROM ledger_entries'), /append-only/);
  await ok('PATCH', `/v1/admin/offers/${offer.id}`, { token: owner, body: { overridePaise: null } });
});

test('MRF stays with its own account unless the owner says why', async () => {
  const [owner, ops] = [await staff('owner'), await staff('ops')];
  const list = (await ok('GET', '/v1/admin/assignments', { token: owner })).items;
  const mrf = list.find((a: any) => a.brandId === 'mrf');
  const ceat = list.find((a: any) => a.brandId === 'ceat');
  assert.equal(mrf.locked, true);
  const body = { brandId: 'mrf', city: 'Jhansi', partnerId: ceat.partnerId };
  await fails('BRAND_LOCKED', 'PUT', '/v1/admin/assignments', { token: ops, body });
  await fails('REASON_REQUIRED', 'PUT', '/v1/admin/assignments', { token: owner, body });
  await ok('PUT', '/v1/admin/assignments', { token: owner, body: { ...body, reason: 'Test move' } });
  assert.equal((await ok('GET', '/v1/products?brandId=mrf')).items.length, 0, 'the new partner has no MRF offers');
  await ok('PUT', '/v1/admin/assignments', { token: owner, body: { ...body, partnerId: mrf.partnerId, reason: 'Back' } });
  assert.ok((await ok('GET', '/v1/products?brandId=mrf&limit=7')).items.length > 0, 'back on sale (the list is cached for five seconds, so ask differently)');
});

test('a suspended partner disappears from sale and a removed dealer user is signed out', async () => {
  const [owner, ops] = [await staff('owner'), await staff('ops')];
  const jk = (await ok('GET', '/v1/admin/partners', { token: ops })).items.find((p: any) => p.legalName.includes('JK'));
  await ok('POST', `/v1/admin/partners/${jk.id}/status`, { token: owner, body: { status: 'suspended', reason: 'Test' } });
  assert.equal((await ok('GET', '/v1/products?brandId=jk')).items.length, 0);
  await ok('POST', `/v1/admin/partners/${jk.id}/status`, { token: owner, body: { status: 'active' } });
  assert.ok((await ok('GET', '/v1/products?brandId=jk&limit=7')).items.length > 0);

  const phone = newPhone();
  await ok('POST', `/v1/admin/partners/${jk.id}/users`, { token: ops, body: { phone, name: 'Helper' } });
  const session = await signIn(phone, 'partner');
  await ok('GET', '/v1/partner/me', { token: session.accessToken });
  const user = (await ok('GET', `/v1/admin/partners/${jk.id}`, { token: ops })).users.find((u: any) => u.phone === phone);
  await ok('DELETE', `/v1/admin/partners/${jk.id}/users/${user.id}`, { token: ops });
  await fails('UNAUTHENTICATED', 'GET', '/v1/partner/me', { token: session.accessToken });
});

test('sign-in: uninvited phones get nothing, wrong codes lock, a reused refresh token ends the session', async () => {
  const req = await ok('POST', '/v1/auth/otp/request', { body: { phone: newPhone(), audience: 'partner' } });
  assert.equal(req.devCode, undefined);
  const r = await ok('POST', '/v1/auth/otp/request', { body: { phone: newPhone(), audience: 'customer' } });
  const wrong = r.devCode === '000000' ? '111111' : '000000';
  for (let i = 0; i < 5; i++) await fails('OTP_INVALID', 'POST', '/v1/auth/otp/verify', { body: { requestId: r.requestId, code: wrong } });
  await fails('OTP_LOCKED', 'POST', '/v1/auth/otp/verify', { body: { requestId: r.requestId, code: r.devCode } });
  await fails('INVALID_CREDENTIALS', 'POST', '/v1/auth/staff/login', { body: { phone: DEMO.staff.owner.phone, password: 'not-the-password' } });

  const c = await customer();
  const next = await ok('POST', '/v1/auth/refresh', { body: { refreshToken: c.refresh } });
  await fails('UNAUTHENTICATED', 'POST', '/v1/auth/refresh', { body: { refreshToken: c.refresh } });
  await fails('UNAUTHENTICATED', 'GET', '/v1/auth/me', { token: next.accessToken });
});

test('a customer can ask for help, and can delete their account', async () => {
  const c = await customer('Erase Me');
  await addAddress(c.token);
  const file = await upload(c.token, 'claim');
  const other = await customer();
  await fails('NOT_FOUND', 'POST', '/v1/tickets', { token: other.token, body: { topic: 'damaged', message: 'using their file', fileIds: [file] } });
  const ticket = await ok('POST', '/v1/tickets', { token: c.token, body: { topic: 'damaged', message: 'Sidewall cut', fileIds: [file] } });
  const ops = await staff('ops');
  await ok('POST', `/v1/admin/tickets/${ticket.id}/messages`, { token: ops, body: { message: 'We are looking at it.', status: 'in_progress' } });
  const seen = await ok('GET', `/v1/tickets/${ticket.id}`, { token: c.token });
  assert.deepEqual(seen.messages.map((m: any) => m.from), ['you', 'support']);
  await fails('NOT_FOUND', 'GET', `/v1/tickets/${ticket.id}`, { token: other.token });
  await ok('DELETE', '/v1/me', { token: c.token });
  await fails('UNAUTHENTICATED', 'GET', '/v1/me', { token: c.token });
  const left = (await one(db, 'SELECT phone, name, email, deleted_at FROM users WHERE id = $1', [c.id]))!;
  assert.ok(left.deleted_at && left.phone !== c.phone && left.name === null);
  assert.equal((await one(db, 'SELECT count(*)::int AS n FROM addresses WHERE user_id = $1 AND deleted_at IS NULL', [c.id]))!.n, 0);
});

test('a browser is allowed to send every method the API uses, from the apps only', async () => {
  const preflight = (origin: string, method: string) => app.inject({ method: 'OPTIONS', url: '/v1/me', headers: { origin, 'access-control-request-method': method } });
  for (const method of ['GET', 'POST', 'PUT', 'PATCH', 'DELETE']) {
    const r = await preflight('http://localhost:5200', method);
    assert.ok(String(r.headers['access-control-allow-methods']).split(/,\s*/).includes(method), method);
  }
  assert.equal((await preflight('http://elsewhere.example', 'DELETE')).headers['access-control-allow-origin'], undefined);
});
