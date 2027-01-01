// Fills the test server's database with made-up data.
//   node scripts/seed-test-server.ts            applies migrations, then fills the database only if it is empty
//   node scripts/seed-test-server.ts --reset    wipes a test database and fills it again
// Needs DEMO_SERVER=1, DATABASE_URL (a direct connection, not the pooler) and DEMO_STAFF_PASSWORD.
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { config } from '../src/config.ts';
import { DEMO_NUMBERS } from '../src/demo.ts';
import { closeCache } from '../src/lib/cache.ts';
import { closeDb, one, type Db } from '../src/lib/db.ts';
import { uuid } from '../src/lib/ids.ts';
import { storeFile } from '../src/modules/files.ts';
import { validGstin } from '../src/modules/gst.ts';
import { migrate } from './migrate.ts';
import { seed } from './seed.ts';

/** Shaped like a GSTIN so that bills work at once; `AAAAA` marks it as made up. */
function testGstin(n: number) {
  for (const c of '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ') if (validGstin(`09AAAAA${String(n).padStart(4, '0')}A1Z${c}`)) return `09AAAAA${String(n).padStart(4, '0')}A1Z${c}`;
  throw new Error('no check digit');
}

async function testData(q: Db, partners: Map<string, string>) {
  const picture = readFileSync(new URL('./test-stamp.jpg', import.meta.url));
  // A tester may be working at any hour, for days, without anyone confirming stock.
  await q.query("UPDATE partners SET opens = '00:00', closes = '23:59', open_hours = 'Open all day', week = NULL, paused_until = NULL");
  await q.query('UPDATE offers SET on_hand = greatest(on_hand, 40), stock_updated_at = now()');
  await q.query("INSERT INTO settings (key, value) VALUES ('stock_stale_hours', '87600') ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value");
  for (const [i, phone] of DEMO_NUMBERS.customers.entries()) {
    await q.query("INSERT INTO users (id, phone, audience, role, name, lang, referral_code, privacy_accepted_at) VALUES ($1,$2,'customer','customer',$3,'en',$4, now())", [uuid(), phone, `Test Customer ${i + 1}`, `TYTEST${i + 1}`]);
  }
  await q.query("INSERT INTO users (id, phone, audience, role, partner_id, name) VALUES ($1,$2,'partner','helper',$3,'Test Helper')", [uuid(), DEMO_NUMBERS.helper, partners.get('mrf')]);
  let n = 1;
  for (const id of partners.values()) {
    // A bill needs a signature or a stamp: a picture that says it is a test.
    const { owner } = (await one(q, "SELECT id AS owner FROM users WHERE partner_id = $1 AND role = 'dealer'", [id]))!;
    const stamp = await storeFile(q, owner, id, 'invoice', 'image/jpeg', picture);
    await q.query(`INSERT INTO bill_setup (partner_id, trade_name, address, gstin, prefix, start_number, terms, stamp_file_id, e_invoice, composition)
      SELECT id, legal_name, address, $2, $3, 1, 'TEST BILL made from made-up data. Not a tax invoice.', $4, false, false FROM partners WHERE id = $1`, [id, testGstin(n), `T${n}`, stamp]);
    n++;
  }
}

/** Returns false when the database already has data and was left alone. */
export async function seedTestServer({ reset = false, password = process.env.DEMO_STAFF_PASSWORD ?? '', url = config.databaseUrl } = {}): Promise<boolean> {
  if (!config.demo) throw new Error('Set DEMO_SERVER=1: this script writes test sign-ins');
  if (password.length < 8) throw new Error('DEMO_STAFF_PASSWORD needs at least 8 characters');
  if (reset) {
    const client = new pg.Client({ connectionString: url });
    await client.connect();
    // Only a database that this script filled, or an empty one, may be wiped.
    const { rows: [at] } = await client.query("SELECT to_regclass('public.demo_database') AS mark, to_regclass('public.partners') AS partners");
    const used = at.partners && (await client.query('SELECT 1 FROM partners LIMIT 1')).rowCount;
    await client.end();
    if (!at.mark && used) throw new Error('This database was not filled by the test seed: refusing to wipe it');
  }
  await migrate(url, reset);
  const filled = await seed({ staffPassword: password, extra: async (q, partners) => { await testData(q, partners); await q.query('CREATE TABLE demo_database (filled_at timestamptz NOT NULL DEFAULT now())'); } });
  return filled;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  if (!process.env.DATABASE_URL) throw new Error('Set DATABASE_URL');
  const filled = await seedTestServer({ reset: process.argv.includes('--reset') });
  console.log(filled ? 'test data written' : 'the database already has data and was left alone; add --reset to wipe a test database');
  await closeDb();
  await closeCache();
}
