// One order through all three apps on a test server, by the calls the apps make. Used by the tests and,
// against a hosted server, by scripts/check-test-server.ts. It places a real (test) order each time.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { DEMO_NUMBERS } from '../src/demo.ts';
import { addDays, istDay } from '../src/lib/time.ts';

export interface Answer { status: number; body: any }
export type Send = (method: string, url: string, headers: Record<string, string>, body?: Buffer | string) => Promise<Answer>;

export async function journey(send: Send, { otp, password, log = (_: string) => {} }: { otp: string; password: string; log?: (line: string) => void }) {
  const call = async (method: string, url: string, token?: string, body?: unknown): Promise<any> => {
    const headers: Record<string, string> = {};
    if (token) headers.authorization = `Bearer ${token}`;
    if (method === 'POST') headers['idempotency-key'] = randomUUID();
    if (method !== 'GET') headers['content-type'] = 'application/json';
    const r = await send(method, url, headers, method === 'GET' ? undefined : JSON.stringify(body ?? {}));
    assert.equal(r.status, 200, `${method} ${url} -> ${r.status} ${JSON.stringify(r.body).slice(0, 400)}`);
    return r.body;
  };
  const signIn = async (phone: string, audience: string) => {
    const asked = await call('POST', '/v1/auth/otp/request', undefined, { phone, audience });
    assert.equal(asked.devCode, undefined, 'the test server must not return codes');
    return (await call('POST', '/v1/auth/otp/verify', undefined, { requestId: asked.requestId, code: otp, acceptPrivacy: true })).accessToken as string;
  };
  const office = async (phone: string) => (await call('POST', '/v1/auth/staff/login', undefined, { phone, password })).session.accessToken as string;

  const customer = await signIn(DEMO_NUMBERS.customers[0]!, 'customer');
  const dealer = await signIn(DEMO_NUMBERS.dealers.mrf, 'partner');
  log('customer and dealer signed in');

  const product = (await call('GET', '/v1/products?segment=passenger_car&brandId=mrf&inStock=true&limit=5', customer)).items[0];
  assert.ok(product, 'an MRF car tyre in stock');
  let quote: any;
  for (let day = 1; !quote; day++) {
    const date = addDays(istDay(), day);
    const r = await send('POST', '/v1/quotes', { authorization: `Bearer ${customer}`, 'content-type': 'application/json', 'idempotency-key': randomUUID() }, JSON.stringify({ items: [{ productId: product.id, qty: 2 }], service: 'partner', date, slot: '10:00' }));
    if (r.status === 200) quote = r.body;
    else assert.ok(day < 10, `no fitting slot: ${JSON.stringify(r.body)}`);
  }
  const order = await call('POST', '/v1/orders', customer, { quoteId: quote.id, acceptPolicies: true });
  const payment = await call('POST', `/v1/orders/${order.id}/payment`, customer, { method: 'upi' });
  await call('POST', `/v1/dev/payments/${payment.providerOrderId}/complete`, undefined, { outcome: 'success' });
  const paid = await call('GET', `/v1/orders/${order.id}`, customer);
  log(`order ${paid.number} placed and paid (test payment)`);

  const part = (await call('GET', '/v1/partner/orders?limit=50', dealer)).items.find((p: any) => p.orderNumber === paid.number);
  assert.ok(part, 'the order reaches the dealer');
  await call('POST', `/v1/partner/orders/${part.id}/accept`, dealer);
  const bill = await call('POST', `/v1/partner/orders/${part.id}/bill`, dealer);
  await call('POST', `/v1/partner/orders/${part.id}/ready`, dealer);
  await call('POST', `/v1/partner/orders/${part.id}/handover`, dealer, { otp: paid.handoverOtp });
  log(`dealer accepted, billed (${bill.number}), packed and handed over`);

  const owner = await office(DEMO_NUMBERS.staff.owner);
  const seen = (await call('GET', `/v1/admin/orders?q=${paid.number}`, owner)).items[0];
  assert.equal(seen?.parts[0].status, 'fulfilled', `dashboard: ${JSON.stringify(seen?.parts)}`);
  const accounts = await office(DEMO_NUMBERS.staff.accounts);
  const payout = (await call('GET', '/v1/admin/finance/settlements', accounts)).items.find((s: any) => s.orderNumber === paid.number);
  assert.ok(payout?.amountPaise > 0, 'the payout appears in the office');
  assert.ok((await call('GET', '/v1/partner/settlements', dealer)).items.some((s: any) => s.orderNumber === paid.number), 'and to the dealer');
  log(`dashboard shows it handed over; payout of Rs ${payout.amountPaise / 100} is listed`);
  return { orderNumber: paid.number as string, billUrl: bill.url as string, dealer, customer };
}
