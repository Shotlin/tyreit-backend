// Places paid orders through a running development server, so the partner app and dashboard have something to act on.
//   node scripts/demo-orders.ts [brandId] [server]      (default: ceat http://127.0.0.1:4400)
// Uses the development SMS code and the simulated payment provider, so it cannot run against production.
import { randomUUID } from 'node:crypto';
import { addDays, istDay } from '../src/lib/time.ts';

const [brand = 'ceat', base = 'http://127.0.0.1:4400'] = process.argv.slice(2);

async function call(method: string, path: string, body?: unknown, token?: string): Promise<any> {
  const r = await fetch(base + path, {
    method,
    headers: { 'idempotency-key': randomUUID(), ...(body ? { 'content-type': 'application/json' } : {}), ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await r.text();
  if (!r.ok) throw new Error(`${method} ${path} -> ${r.status} ${text}`);
  return JSON.parse(text);
}

const otp = await call('POST', '/v1/auth/otp/request', { phone: '+919876500002', audience: 'customer' });
const { accessToken: token } = await call('POST', '/v1/auth/otp/verify', { requestId: otp.requestId, code: otp.devCode, name: 'Demo Customer', acceptPrivacy: true });
const products = (await call('GET', `/v1/products?brandId=${brand}&type=tyre&inStock=true&limit=10`)).items;
if (products.length < 3) throw new Error(`Not enough ${brand} tyres in stock`);
const address = await call('POST', '/v1/me/addresses', { label: 'Home', name: 'Demo Customer', phone: '+919876500002', line: '12 Demo Street', localityId: 'jhansi-civil-lines', pin: '284001' }, token);
const date = addDays(istDay(), 2);

const wanted = [
  { service: 'partner', slot: '11:00', qty: 2 },
  { service: 'partner', slot: '15:00', qty: 4 },
  { service: 'delivery', slot: '12:00-15:00', qty: 1, addressId: address.id },
];
for (const [i, w] of wanted.entries()) {
  const quote = await call('POST', '/v1/quotes', { items: [{ productId: products[i].id, qty: w.qty }], service: w.service, addressId: w.addressId, date, slot: w.slot }, token);
  const order = await call('POST', '/v1/orders', { quoteId: quote.id, acceptPolicies: true }, token);
  if (order.status === 'awaiting_payment') {
    const start = await call('POST', `/v1/orders/${order.id}/payment`, { method: 'upi' }, token);
    await call('POST', `/v1/dev/payments/${start.providerOrderId}/complete`, { outcome: 'success' });
  }
  const after = await call('GET', `/v1/orders/${order.id}`, undefined, token);
  console.log(after.number, w.service, `${w.qty} x ${products[i].name} ${products[i].size}`, after.status, `handover code ${after.handoverOtp}`);
}
