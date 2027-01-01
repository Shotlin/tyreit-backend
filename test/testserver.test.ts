// The test server (DEMO_SERVER=1): test sign-ins only, no codes returned, nothing on disk, no Redis, and
// one order through customer, dealer and dashboard. Uses a database of its own.
import assert from 'node:assert/strict';
import { randomBytes, randomInt } from 'node:crypto';
import { after, before, test } from 'node:test';
import pg from 'pg';

const url = new URL(process.env.DATABASE_URL!);
url.pathname = '/tyreit_testserver_test';
const password = randomBytes(12).toString('base64url');
const otp = String(randomInt(200000, 1000000));
Object.assign(process.env, {
  DEMO_SERVER: '1', DATABASE_URL: url.href, REDIS_URL: '', RATE_LIMIT_OFF: '0', DEMO_OTP: otp, DEMO_STAFF_PASSWORD: password,
  JWT_SECRET: randomBytes(32).toString('hex'), SIGNING_SECRET: randomBytes(32).toString('hex'), PAYMENT_WEBHOOK_SECRET: randomBytes(32).toString('hex'),
  PUBLIC_URL: 'http://testserver.local', CORS_ORIGINS: 'https://dashboard.example',
});
{
  const server = new pg.Client({ connectionString: new URL('/postgres', url).href });
  await server.connect();
  if (!(await server.query("SELECT 1 FROM pg_database WHERE datname = 'tyreit_testserver_test'")).rowCount) await server.query('CREATE DATABASE tyreit_testserver_test');
  await server.end();
}
const { seedTestServer } = await import('../scripts/seed-test-server.ts');
const { journey } = await import('../scripts/journey.ts');
const { buildApp } = await import('../src/app.ts');
const { tick } = await import('../src/jobs.ts');
const { closeCache } = await import('../src/lib/cache.ts');
const { closeDb, db, one } = await import('../src/lib/db.ts');

let app: Awaited<ReturnType<typeof buildApp>>;
const send = async (method: string, path: string, headers: Record<string, string>, payload?: Buffer | string) => {
  const r = await app.inject({ method: method as 'GET', url: path.replace('http://testserver.local', ''), headers, payload });
  let body: any = r.body;
  try { body = JSON.parse(r.body); } catch { /* a file */ }
  return { status: r.statusCode, body };
};
const post = (path: string, body: unknown, token?: string) => send('POST', path, { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) }, JSON.stringify(body));

before(async () => {
  assert.equal(await seedTestServer({ reset: true, password, url: url.href }), true);
  app = await buildApp();
});
after(async () => { await app.close(); await closeDb(); await closeCache(); });

test('the seed leaves a filled database alone', async () => {
  assert.equal(await seedTestServer({ password, url: url.href }), false);
});

test('only the test numbers sign in, and no code is ever returned', async () => {
  for (const audience of ['customer', 'partner', 'staff']) {
    assert.equal((await post('/v1/auth/otp/request', { phone: '+919812345670', audience })).body.error.code, 'NOT_INVITED');
  }
  const asked = (await post('/v1/auth/otp/request', { phone: '+919000000202', audience: 'customer' })).body;
  assert.equal(asked.devCode, undefined);
  assert.equal((await post('/v1/auth/otp/verify', { requestId: asked.requestId, code: '111111' })).body.error.code, 'OTP_INVALID');
  for (let i = 0; i < 4; i++) await post('/v1/auth/otp/verify', { requestId: asked.requestId, code: '111111' });
  assert.equal((await post('/v1/auth/otp/verify', { requestId: asked.requestId, code: otp })).body.error.code, 'OTP_LOCKED');
  assert.equal((await post('/v1/auth/staff/login', { phone: '+919000000001', password: 'tyreit-demo-owner-pass' })).body.error.code, 'INVALID_CREDENTIALS');
});

test('one order travels from the customer to the payout', async () => {
  const r = await journey(send, { otp, password });
  const pdf = await send('GET', r.billUrl, {});
  assert.equal(pdf.status, 200);
  assert.ok(String(pdf.body).startsWith('%PDF-'), 'the bill is served from the database');
  assert.equal((await one(db, 'SELECT count(*)::int AS n FROM files WHERE content IS NULL'))!.n, 0);

  // Without a worker, a pass after a request does the queued work.
  await tick({ error: (o) => assert.fail(String((o as any).err)) });
  assert.equal((await one(db, 'SELECT count(*)::int AS n FROM outbox WHERE done_at IS NULL AND available_at <= now()'))!.n, 0);

  // Signing out is seen by every instance, because it is kept in the database.
  const me = () => send('GET', '/v1/partner/today', { authorization: `Bearer ${r.dealer}` });
  assert.equal((await me()).status, 200);
  await post('/v1/auth/logout', {}, r.dealer);
  assert.equal((await me()).status, 401);
});
