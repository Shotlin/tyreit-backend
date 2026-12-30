// Drives the real application (every route, hook and database rule) without opening a port.
import assert from 'node:assert/strict';
import { after } from 'node:test';
import { randomInt, randomUUID } from 'node:crypto';
import { DEMO } from '../scripts/seed.ts';
import { buildApp } from '../src/app.ts';
import { drainOutbox } from '../src/jobs.ts';
import { closeCache } from '../src/lib/cache.ts';
import { closeDb, db, one, rows } from '../src/lib/db.ts';
import { addDays, istDay } from '../src/lib/time.ts';

export { DEMO, db, one, rows };
export const app = await buildApp();
after(async () => { await app.close(); await closeDb(); await closeCache(); });

export interface Reply { status: number; body: any; headers: Record<string, any>; raw: string }
export async function call(method: string, url: string, opts: { token?: string; body?: unknown; key?: string; headers?: Record<string, string> } = {}): Promise<Reply> {
  const headers: Record<string, string> = { ...opts.headers };
  if (opts.token) headers.authorization = `Bearer ${opts.token}`;
  if (method === 'POST') headers['idempotency-key'] = opts.key ?? randomUUID();
  const payload = opts.body === undefined ? (method === 'POST' || method === 'PUT' || method === 'PATCH' ? {} : undefined) : opts.body;
  const r = await app.inject({ method: method as 'GET', url, headers, payload: payload as any });
  let body: any = r.body;
  try { body = JSON.parse(r.body); } catch { /* files and CSV */ }
  return { status: r.statusCode, body, headers: r.headers, raw: r.body };
}
/** The same, failing the test with the server's answer if it is not a success. */
export async function ok(method: string, url: string, opts: Parameters<typeof call>[2] = {}) {
  const r = await call(method, url, opts);
  assert.equal(r.status, 200, `${method} ${url} -> ${r.status} ${r.raw.slice(0, 600)}`);
  return r.body;
}
export async function fails(code: string, method: string, url: string, opts: Parameters<typeof call>[2] = {}) {
  const r = await call(method, url, opts);
  assert.equal(r.body?.error?.code, code, `${method} ${url} -> ${r.status} ${r.raw.slice(0, 600)}`);
  return r;
}

export const newPhone = () => `+9198${String(randomInt(1e8)).padStart(8, '0')}`;
export async function signIn(phone: string, audience: 'customer' | 'partner' | 'staff', name?: string) {
  const req = await ok('POST', '/v1/auth/otp/request', { body: { phone, audience } });
  return ok('POST', '/v1/auth/otp/verify', { body: { requestId: req.requestId, code: req.devCode, name, acceptPrivacy: true } });
}
export const customer = async (name = 'Test Customer') => {
  const t = await signIn(newPhone(), 'customer', name);
  return { token: t.accessToken as string, id: t.user.id as string, refresh: t.refreshToken as string, phone: t.user.phone as string };
};
export const partner = async (key: keyof typeof DEMO.partners) => (await signIn(DEMO.partners[key], 'partner')).accessToken as string;
export const driver = async () => { const t = await signIn(DEMO.driver.phone, 'staff'); return { token: t.accessToken as string, id: t.user.id as string }; };
export async function staff(role: keyof typeof DEMO.staff) {
  const s = DEMO.staff[role];
  const step = await ok('POST', '/v1/auth/staff/login', { body: { phone: s.phone, password: s.password } });
  return (await ok('POST', '/v1/auth/staff/mfa', { body: { challengeId: step.challengeId, code: step.devCode } })).accessToken as string;
}

export const tomorrow = () => addDays(istDay(), 1);
export const offerOf = async (sku: string) => (await one(db, 'SELECT o.*, p.id AS product_id, s.phone FROM offers o JOIN products p ON p.id = o.product_id JOIN partners s ON s.id = o.partner_id WHERE p.sku = $1 ORDER BY o.created_at, o.id LIMIT 1', [sku]))!;
/** Gives a product plenty of fresh stock so one test never starves another. */
export async function stock(sku: string, onHand = 500) {
  const o = await offerOf(sku);
  await db.query('UPDATE offers SET on_hand = reserved + $2, stock_updated_at = now() WHERE id = $1', [o.id, onHand]);
  const { touchStock } = await import('../src/modules/pricing.ts');
  await touchStock(db, [o.id]);
  return o;
}

export async function addAddress(token: string, localityId = 'jhansi-civil-lines') {
  const loc = (await one(db, 'SELECT * FROM localities WHERE id = $1', [localityId]))!;
  return ok('POST', '/v1/me/addresses', { token, body: { label: 'Home', name: 'Test Customer', phone: '+919812345678', line: '12 Test Street', localityId, pin: loc.pin, lat: loc.lat, lng: loc.lng } });
}

export interface Buy { sku: string; qty: number }
/** Quote then order. Slots differ between tests so capacity is never the thing that fails. */
let slotNo = 0;
export async function place(token: string, items: Buy[], opts: { service?: 'partner' | 'pickup' | 'delivery'; addressId?: string; extras?: string[]; date?: string } = {}) {
  const service = opts.service ?? 'partner';
  const lines = [];
  for (const i of items) lines.push({ productId: (await stock(i.sku)).product_id, qty: i.qty });
  const slots = service === 'delivery' ? ['09:00-12:00', '12:00-15:00', '15:00-18:00'] : ['09:00', '10:00', '11:00', '12:00', '14:00', '15:00', '16:00', '17:00'];
  const n = slotNo++;
  const quote = await ok('POST', '/v1/quotes', { token, body: { items: lines, service, addressId: opts.addressId, extras: opts.extras, date: opts.date ?? addDays(tomorrow(), Math.floor(n / 24) % 8), slot: slots[n % slots.length] } });
  const order = await ok('POST', '/v1/orders', { token, body: { quoteId: quote.id, acceptPolicies: true } });
  return { quote, order };
}

export async function pay(token: string, orderId: string) {
  const start = await ok('POST', `/v1/orders/${orderId}/payment`, { token, body: { method: 'upi' } });
  await ok('POST', `/v1/dev/payments/${start.providerOrderId}/complete`, { body: { outcome: 'success' } });
  await drain();
  return start;
}
export async function drain() {
  for (let i = 0; i < 20 && (await drainOutbox()) > 0; i++);
}
export const orderOf = (token: string, id: string) => ok('GET', `/v1/orders/${id}`, { token });

export async function upload(token: string, purpose = 'proof') {
  const r = await app.inject({ method: 'POST', url: `/v1/files?purpose=${purpose}`, headers: { authorization: `Bearer ${token}`, 'content-type': 'application/pdf' }, payload: Buffer.from('%PDF-1.4 sample') });
  assert.equal(r.statusCode, 200, r.body);
  return r.json().fileId as string;
}

/** The seller's invoice, which must be on record before tyres leave. */
export async function invoice(token: string, partId: string) {
  const part = await ok('GET', `/v1/partner/orders/${partId}`, { token });
  if (part.invoiceUploaded) return;
  const fileId = await upload(token, 'invoice');
  await ok('POST', `/v1/partner/orders/${partId}/invoice`, { token, body: { fileId, invoiceNumber: `INV-${partId.slice(-10)}`, amountPaise: part.invoiceAmountPaise } });
}

/** Money per account for one order; positive means the account is owed (credit). */
export async function ledger(orderId: string): Promise<Record<string, number>> {
  const list = await rows(db, 'SELECT account, sum(credit_paise - debit_paise)::bigint AS n FROM ledger_entries WHERE order_id = $1 GROUP BY account', [orderId]);
  return Object.fromEntries(list.map((r) => [r.account, Number(r.n)]));
}
