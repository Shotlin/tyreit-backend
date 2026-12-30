// Load test on this machine: its own database (tyreit_load) filled with bulk data, one API process on port 4401,
// then reads under 100 connections, a checkout storm and a fight for the last units. Checks the books afterwards.
//   node scripts/loadtest.ts            (keeps the database for a second run with --reuse)
import { spawn } from 'node:child_process';
import autocannon from 'autocannon';
import pg from 'pg';

const BASE_DB = process.env.DATABASE_URL ?? 'postgres://tyreit:tyreit-dev-only@127.0.0.1:5480/tyreit';
const url = new URL(BASE_DB);
url.pathname = '/tyreit_load';
const PORT = 4401;
const env = { DATABASE_URL: url.href, DATABASE_READ_URL: '', REDIS_URL: 'redis://127.0.0.1:6391/1', PORT: String(PORT), RATE_LIMIT_OFF: '1', LOG_LEVEL: 'warn', FILE_DIR: 'var/load-files', NODE_ENV: 'development' };
Object.assign(process.env, env);

const CUSTOMERS = Number(process.env.LOAD_CUSTOMERS ?? 200_000);
const ORDERS = Number(process.env.LOAD_ORDERS ?? 500_000);
const EXTRA_SKUS = Number(process.env.LOAD_SKUS ?? 5_000);
const SECONDS = Number(process.env.LOAD_SECONDS ?? 20);
const CONNECTIONS = 100;

const { signAccess } = await import('../src/lib/auth.ts');
const { uuid } = await import('../src/lib/ids.ts');
const { addDays, istDay } = await import('../src/lib/time.ts');

async function prepare() {
  const { migrate } = await import('./migrate.ts');
  const admin = new pg.Client({ connectionString: BASE_DB });
  await admin.connect();
  await admin.query('DROP DATABASE IF EXISTS tyreit_load WITH (FORCE)');
  await admin.query('CREATE DATABASE tyreit_load');
  await admin.end();
  await migrate(url.href);
  const { seed } = await import('./seed.ts');
  await seed();
  const { tx } = await import('../src/lib/db.ts');
  const { repriceBatch } = await import('../src/modules/pricing.ts');
  const c = new pg.Client({ connectionString: url.href });
  await c.connect();
  console.log('filling the database...');
  await c.query(`CREATE FUNCTION u7(t timestamptz) RETURNS uuid LANGUAGE sql VOLATILE AS $$
    SELECT (lpad(to_hex((extract(epoch from t) * 1000)::bigint), 12, '0') || '7' || substr(md5(random()::text), 1, 3) || '8' || substr(md5(random()::text), 1, 15))::uuid $$`);
  // A catalogue of realistic size: copies of the seeded products under new SKUs, with their offers.
  await c.query(`CREATE TEMP TABLE copies AS SELECT u7(now()) AS id, p.id AS from_id, g AS n FROM generate_series(1, ${EXTRA_SKUS}) g
    JOIN (SELECT id, row_number() OVER (ORDER BY id) - 1 AS r, count(*) OVER () AS total FROM products) p ON p.r = g % p.total`);
  await c.query(`INSERT INTO products (id, sku, brand_id, name, pattern, type, condition, segment, size_label, size_key, width, aspect, rim, construction, load_index, speed_rating, tube_type, use, warranty_months, warranty_terms, origin, description, mrp_paise)
    SELECT c.id, p.sku || '-' || c.n, p.brand_id, p.name || ' ' || c.n, p.pattern, p.type, p.condition, p.segment, p.size_label, p.size_key, p.width, p.aspect, p.rim, p.construction, p.load_index, p.speed_rating, p.tube_type, p.use, p.warranty_months, p.warranty_terms, p.origin, p.description, p.mrp_paise
    FROM copies c JOIN products p ON p.id = c.from_id`);
  await c.query(`INSERT INTO offers (id, partner_id, product_id, net_paise, on_hand, status, sell_at_mrp, retreader, inspection_note, tread_depth_mm, manufactured)
    SELECT u7(now()), o.partner_id, c.id, o.net_paise, 100000, 'active', o.sell_at_mrp, o.retreader, o.inspection_note, o.tread_depth_mm, o.manufactured FROM copies c JOIN offers o ON o.product_id = c.from_id`);
  await c.query('UPDATE offers SET on_hand = 100000, stock_updated_at = now()');
  await c.query('ANALYZE');
  for (let after: string | null = null; ; ) {
    after = await tx((q) => repriceBatch(q, {}, after));
    if (!after) break;
  }

  for (let m = 13; m >= 1; m--) {
    for (const t of ['order_events', 'audit_events', 'notifications']) {
      await c.query(`DO $$ DECLARE d date := (date_trunc('month', now()) - interval '${m} months')::date; BEGIN
        EXECUTE format('CREATE TABLE IF NOT EXISTS %I PARTITION OF ${t} FOR VALUES FROM (%L) TO (%L)', '${t}_' || to_char(d, 'YYYYMM'), d, (d + interval '1 month')::date); END $$`);
    }
  }
  await c.query(`CREATE TEMP TABLE people AS SELECT u7(now() - random() * interval '700 days') AS id, g AS n FROM generate_series(1, ${CUSTOMERS}) g`);
  await c.query("INSERT INTO users (id, phone, audience, role, name, referral_code) SELECT id, '+9170' || lpad(n::text, 8, '0'), 'customer', 'customer', 'Load ' || n, 'L' || n FROM people");
  await c.query("INSERT INTO addresses (id, user_id, label, name, phone, line, locality_id, pin, lat, lng) SELECT u7(now()), id, 'Home', 'Load ' || n, '+919812345678', 'Load street', 'jhansi-civil-lines', '284001', 25.442, 78.585 FROM people WHERE n <= 5000");
  await c.query('CREATE INDEX ON people (n)');
  await c.query(`CREATE TEMP TABLE sold AS SELECT row_number() OVER () - 1 AS r, o.id AS offer_id, o.partner_id, o.product_id, o.net_paise, o.price_paise, p.sku, p.name, p.brand_id, b.name AS brand_name, p.size_label, p.segment, p.type, p.mrp_paise
    FROM offers o JOIN products p ON p.id = o.product_id JOIN brands b ON b.id = p.brand_id WHERE o.price_paise IS NOT NULL`);
  await c.query('CREATE INDEX ON sold (r)');
  // Temporary tables are never analysed on their own, and without statistics these joins take minutes.
  await c.query('ANALYZE people');
  await c.query('ANALYZE sold');
  const soldCount = (await c.query('SELECT count(*)::int AS n FROM sold')).rows[0].n;
  await c.query(`CREATE TEMP TABLE past AS SELECT u7(t) AS id, u7(t) AS part_id, t, g AS n, 1 + floor(random() * ${CUSTOMERS})::int AS who, floor(random() * ${soldCount})::int AS what
    FROM (SELECT g, now() - (random() * interval '365 days') - interval '3 days' AS t FROM generate_series(1, ${ORDERS}) g) x`);
  await c.query('CREATE INDEX ON people (id)');
  await c.query('ANALYZE past');
  await c.query(`INSERT INTO orders (id, number, user_id, city, status, payment_status, service, date, slot, bill, total_paise, paid_paise, handover_otp, completed_at, created_at)
    SELECT x.id, 'LD' || x.n, p.id, 'Jhansi', 'completed', 'paid', 'delivery', x.t::date, '12:00-15:00',
      jsonb_build_object('itemsPaise', s.price_paise, 'mrpPaise', s.mrp_paise, 'discountPaise', s.mrp_paise - s.price_paise, 'fittingPaise', 0, 'fittingFree', false, 'extrasPaise', 0, 'serviceFeePaise', 0, 'totalPaise', s.price_paise),
      s.price_paise, s.price_paise, '1234', x.t, x.t FROM past x JOIN people p ON p.n = x.who JOIN sold s ON s.r = x.what`);
  await c.query('ANALYZE orders');
  await c.query(`INSERT INTO order_parts (id, order_id, partner_id, status, net_paise, items_paise, fulfilled_at, created_at) SELECT x.part_id, x.id, s.partner_id, 'completed', s.net_paise, s.price_paise, x.t, x.t FROM past x JOIN sold s ON s.r = x.what`);
  await c.query('ANALYZE order_parts');
  await c.query(`INSERT INTO order_lines (id, order_id, part_id, partner_id, product_id, offer_id, sku, name, brand_id, brand_name, size, segment, type, qty, unit_price_paise, mrp_paise, unit_net_paise)
    SELECT u7(x.t), x.id, x.part_id, s.partner_id, s.product_id, s.offer_id, s.sku, s.name, s.brand_id, s.brand_name, s.size_label, s.segment, s.type, 1, s.price_paise, s.mrp_paise, s.net_paise FROM past x JOIN sold s ON s.r = x.what`);
  await c.query(`INSERT INTO order_events (id, order_id, code, message, created_at) SELECT u7(x.t), x.id, e.code, e.message, x.t FROM past x, (VALUES ('paid', 'Payment received.'), ('fulfilled', 'Handed over.')) e(code, message)`);
  await c.query('ANALYZE');
  const size = (await c.query("SELECT pg_size_pretty(pg_database_size('tyreit_load')) AS s")).rows[0].s;
  console.log(`database ready: ${CUSTOMERS} customers, ${ORDERS} past orders, ${soldCount} priced products, ${size}`);
  await c.end();
}

async function json(method: string, path: string, token?: string, body?: unknown) {
  const r = await fetch(`http://127.0.0.1:${PORT}${path}`, { method, headers: { ...(body ? { 'content-type': 'application/json' } : {}), ...(token ? { authorization: `Bearer ${token}` } : {}), 'idempotency-key': uuid() }, body: body ? JSON.stringify(body) : undefined });
  const text = await r.text();
  return { status: r.status, body: JSON.parse(text) };
}

const pct = (list: number[], p: number) => [...list].sort((a, b) => a - b)[Math.min(list.length - 1, Math.floor((list.length * p) / 100))] ?? 0;

async function main() {
  if (!process.argv.includes('--reuse')) await prepare();
  else await (await import('./migrate.ts')).migrate(url.href); // newer schema, same data
  const db = new pg.Client({ connectionString: url.href });
  await db.connect();
  const server = spawn(process.execPath, ['src/main.ts'], { env: process.env, stdio: ['ignore', 'inherit', 'inherit'] });
  try {
    for (let i = 0; ; i++) {
      if (await fetch(`http://127.0.0.1:${PORT}/readyz`).then((r) => r.ok, () => false)) break;
      if (i > 100) throw new Error('server did not start');
      await new Promise((r) => setTimeout(r, 200));
    }
    const shoppers = (await db.query(`SELECT u.id, a.id AS address_id FROM users u JOIN addresses a ON a.user_id = u.id WHERE u.phone LIKE '+9170%' LIMIT 2000`)).rows;
    const tokens: string[] = [];
    for (const s of shoppers) tokens.push(await signAccess({ id: s.id, role: 'customer', audience: 'customer', sessionId: uuid(), partnerId: null }));
    const productIds: string[] = (await db.query("SELECT product_id FROM listings WHERE segment = 'passenger_car' ORDER BY random() LIMIT 500")).rows.map((r) => r.product_id);
    const history = (await db.query(`SELECT o.id, o.user_id FROM orders o WHERE o.number LIKE 'LD%' LIMIT 2000`)).rows;
    const historyTokens: { token: string; id: string }[] = [];
    for (const h of history) historyTokens.push({ id: h.id, token: await signAccess({ id: h.user_id, role: 'customer', audience: 'customer', sessionId: uuid(), partnerId: null }) });

    const pick = <T>(list: T[]) => list[Math.floor(Math.random() * list.length)]!;
    const filters = ['', '?segment=passenger_car', '?segment=two_wheeler', '?brandId=mrf', '?brandId=ceat&segment=passenger_car', '?size=185%2F65%20R15', '?q=milaze', '?q=zlx', '?sort=price_asc&segment=passenger_car', '?inStock=true&segment=hcv', '?variantId=swift-zxi&size=185%2F65%20R15', '?type=tube'];
    const read = async (title: string, requests: any[]) => {
      const r = await autocannon({ url: `http://127.0.0.1:${PORT}`, connections: CONNECTIONS, duration: SECONDS, requests });
      return { scenario: title, 'req/s': Math.round(r.requests.average), 'p50 ms': r.latency.p50, 'p97.5 ms': r.latency.p97_5, 'p99 ms': r.latency.p99, errors: r.errors + r.non2xx };
    };
    const results = [];
    results.push(await read('catalogue list and search', filters.map((f) => ({ method: 'GET' as const, path: `/v1/products${f}` }))));
    results.push(await read('product page', [{ method: 'GET', path: '/', setupRequest: (req: any) => ({ ...req, path: `/v1/products/${pick(productIds)}` }) }]));
    results.push(await read('my orders (signed in)', [{ method: 'GET', path: '/v1/orders', setupRequest: (req: any) => ({ ...req, headers: { authorization: `Bearer ${pick(historyTokens).token}` } }) }]));
    results.push(await read('one order (signed in)', [{ method: 'GET', path: '/', setupRequest: (req: any) => { const h = pick(historyTokens); return { ...req, path: `/v1/orders/${h.id}`, headers: { authorization: `Bearer ${h.token}` } }; } }]));

    // Checkout: quote, order, pay, provider webhook. 50 shoppers in parallel, each doing one after another.
    const date = addDays(istDay(), 2);
    const times: Record<string, number[]> = { quote: [], order: [], payment: [], webhook: [] };
    const failures: Record<string, number> = {};
    let bought = 0;
    const timed = async (name: string, fn: () => Promise<{ status: number; body: any }>) => {
      const from = performance.now();
      const r = await fn();
      times[name]!.push(performance.now() - from);
      if (r.status !== 200) { failures[`${name} ${r.body?.error?.code}`] = (failures[`${name} ${r.body?.error?.code}`] ?? 0) + 1; return null; }
      return r.body;
    };
    const buy = async (i: number, productId: string, qty: number) => {
      const token = tokens[i]!;
      const quote = await timed('quote', () => json('POST', '/v1/quotes', token, { items: [{ productId, qty }], service: 'delivery', addressId: shoppers[i]!.address_id, date, slot: '12:00-15:00' }));
      if (!quote) return false;
      const order = await timed('order', () => json('POST', '/v1/orders', token, { quoteId: quote.id, acceptPolicies: true }));
      if (!order) return false;
      const start = await timed('payment', () => json('POST', `/v1/orders/${order.id}/payment`, token, { method: 'upi' }));
      if (!start) return false;
      return !!(await timed('webhook', () => json('POST', `/v1/dev/payments/${start.providerOrderId}/complete`, undefined, { outcome: 'success' })));
    };
    const until = Date.now() + SECONDS * 1000;
    let next = 0;
    const started = Date.now();
    await Promise.all(Array.from({ length: 50 }, async () => {
      while (Date.now() < until) if (await buy(next++ % shoppers.length, pick(productIds), 1)) bought++;
    }));
    const elapsed = (Date.now() - started) / 1000;
    console.table(results);
    console.log(`\ncheckout with 50 shoppers for ${SECONDS}s: ${bought} paid orders, ${(bought / elapsed).toFixed(1)} per second`);
    console.table(Object.entries(times).map(([step, t]) => ({ step, count: t.length, 'p50 ms': Math.round(pct(t, 50)), 'p95 ms': Math.round(pct(t, 95)), 'p99 ms': Math.round(pct(t, 99)) })));
    if (Object.keys(failures).length) console.log('refused:', failures);

    // 300 people want the same tyre and 50 are left.
    const hot = (await db.query("SELECT offer_id, product_id FROM listings WHERE segment = 'passenger_car' LIMIT 1")).rows[0];
    await db.query('UPDATE offers SET on_hand = reserved + 50 WHERE id = $1', [hot.offer_id]);
    const before = (await db.query('SELECT reserved, on_hand FROM offers WHERE id = $1', [hot.offer_id])).rows[0];
    for (const k of Object.keys(failures)) delete failures[k];
    const fight = await Promise.all(Array.from({ length: 300 }, (_, i) => buy(i, hot.product_id, 1)));
    const after = (await db.query('SELECT reserved, on_hand FROM offers WHERE id = $1', [hot.offer_id])).rows[0];
    console.log(`\n300 buyers, 50 units: ${fight.filter(Boolean).length} succeeded, reserved rose by ${after.reserved - before.reserved}, on hand ${after.on_hand}`);
    console.log('refused:', failures);

    await new Promise((r) => setTimeout(r, 3000));
    const checks = (await db.query(`SELECT
      (SELECT count(*) FROM offers WHERE reserved > on_hand) AS oversold,
      (SELECT count(*) FROM offers o LEFT JOIN (SELECT l.offer_id, sum(l.qty) AS qty FROM order_parts p JOIN order_lines l ON l.part_id = p.id
        WHERE p.status NOT IN ('cancelled','fulfilled','completed') GROUP BY l.offer_id) held ON held.offer_id = o.id WHERE o.reserved <> coalesce(held.qty, 0)) AS wrong_reservations,
      (SELECT count(*) FROM (SELECT journal_id FROM ledger_entries GROUP BY journal_id HAVING sum(debit_paise) <> sum(credit_paise)) x) AS unbalanced_journals,
      (SELECT count(*) FROM (SELECT order_id FROM ledger_entries WHERE account = 'customer_balance' GROUP BY order_id HAVING sum(debit_paise) <> sum(credit_paise)) x) AS unallocated_orders,
      (SELECT count(*) FROM outbox WHERE done_at IS NULL) AS outbox_waiting,
      (SELECT count(*) FROM exceptions) AS exceptions`)).rows[0];
    console.log('\nafter the run:', checks);
  } finally {
    server.kill();
    await db.end();
  }
}
await main();
const { closeDb } = await import('../src/lib/db.ts');
const { closeCache } = await import('../src/lib/cache.ts');
await closeDb();
await closeCache();
