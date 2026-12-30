// Runs the tests against their own database (tyreit_test), rebuilt and seeded every time.
import { spawnSync } from 'node:child_process';
import pg from 'pg';
import { config } from '../src/config.ts';
import { migrate } from './migrate.ts';

const url = new URL(config.databaseUrl);
url.pathname = '/tyreit_test';
const admin = new pg.Client({ connectionString: config.databaseUrl });
await admin.connect();
if (!(await admin.query("SELECT 1 FROM pg_database WHERE datname = 'tyreit_test'")).rowCount) await admin.query('CREATE DATABASE tyreit_test');
await admin.end();
await migrate(url.href, true);

const env = { ...process.env, DATABASE_URL: url.href, DATABASE_READ_URL: '', REDIS_URL: '', RATE_LIMIT_OFF: '1', LOG_LEVEL: process.env.LOG_LEVEL ?? 'silent', FILE_DIR: 'var/test-files', NODE_ENV: 'test' };
const run = (args: string[]) => {
  const r = spawnSync(process.execPath, args, { stdio: 'inherit', env });
  if (r.status !== 0) process.exit(r.status ?? 1);
};
run(['scripts/seed.ts']);
run(['--test', '--test-concurrency=1', ...(process.argv.length > 2 ? process.argv.slice(2) : ['test/*.test.ts'])]);
