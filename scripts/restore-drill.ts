// Backup and restore drill: dump a database, restore it into a new one, prove it is the same, and time it.
// Runs the PostgreSQL tools inside the local container, so nothing else needs installing.
//   node scripts/restore-drill.ts [database]      (default: tyreit)
// In production the database service's point-in-time recovery does this job; rehearse that the same way.
import { execFileSync } from 'node:child_process';

const source = process.argv[2] ?? 'tyreit';
if (!/^[a-z_][a-z0-9_]*$/.test(source)) throw new Error('Unexpected database name');
const target = 'tyreit_restore';
const container = process.env.DB_CONTAINER ?? 'tyreit-db-1';
const run = (...args: string[]) => execFileSync('docker', ['exec', container, ...args], { encoding: 'utf8', maxBuffer: 1 << 24 }).trim();
const sql = (db: string, query: string) => run('psql', '-U', 'tyreit', '-d', db, '-v', 'ON_ERROR_STOP=1', '-Atc', query);
const seconds = (from: number) => ((Date.now() - from) / 1000).toFixed(1);

// What must survive: every row of the records that matter, and books that still balance.
const FINGERPRINT = `SELECT concat_ws(' ',
  'users=' || (SELECT count(*) FROM users), 'orders=' || (SELECT count(*) FROM orders), 'lines=' || (SELECT count(*) FROM order_lines),
  'ledger=' || (SELECT count(*) FROM ledger_entries), 'ledger_sum=' || (SELECT coalesce(sum(debit_paise), 0) FROM ledger_entries),
  'payments=' || (SELECT count(*) FROM payments), 'events=' || (SELECT count(*) FROM order_events), 'audit=' || (SELECT count(*) FROM audit_events),
  'unbalanced=' || (SELECT count(*) FROM (SELECT journal_id FROM ledger_entries GROUP BY journal_id HAVING sum(debit_paise) <> sum(credit_paise)) x))`;

let from = Date.now();
run('pg_dump', '-U', 'tyreit', '-d', source, '-Fc', '-f', '/tmp/drill.dump');
const dumped = seconds(from);
const size = run('du', '-h', '/tmp/drill.dump').split('\t')[0];
const before = sql(source, FINGERPRINT);

sql('postgres', `DROP DATABASE IF EXISTS ${target} WITH (FORCE)`);
sql('postgres', `CREATE DATABASE ${target}`);
from = Date.now();
run('pg_restore', '-U', 'tyreit', '-d', target, '--exit-on-error', '-j', '4', '/tmp/drill.dump');
const restored = seconds(from);
const after = sql(target, FINGERPRINT);
run('rm', '/tmp/drill.dump');
sql('postgres', `DROP DATABASE ${target}`);

console.log(`source ${source}: dump ${dumped}s (${size}), restore ${restored}s`);
console.log(`before ${before}\nafter  ${after}`);
if (before !== after) {
  console.error('MISMATCH: the restored database differs from the source.');
  process.exit(1);
}
console.log('restore verified');
