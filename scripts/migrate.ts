// Applies migrations/*.sql in order, each once, in its own transaction. `--reset` empties a development database first.
import { readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { config } from '../src/config.ts';

export async function migrate(url = config.databaseUrl, reset = false): Promise<string[]> {
  if (reset && config.production) throw new Error('Refusing to reset a production database');
  const client = new pg.Client({ connectionString: url });
  await client.connect();
  try {
    if (reset) await client.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public');
    await client.query('SELECT pg_advisory_lock(7341)'); // two deploys cannot migrate at once
    await client.query('CREATE TABLE IF NOT EXISTS schema_migrations (name text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())');
    const dir = new URL('../migrations/', import.meta.url);
    const have = new Set((await client.query('SELECT name FROM schema_migrations')).rows.map((r) => r.name));
    const applied: string[] = [];
    for (const name of readdirSync(dir).filter((f) => f.endsWith('.sql')).sort()) {
      if (have.has(name)) continue;
      await client.query('BEGIN');
      try {
        await client.query(readFileSync(new URL(name, dir), 'utf8'));
        await client.query('INSERT INTO schema_migrations (name) VALUES ($1)', [name]);
        await client.query('COMMIT');
      } catch (e) {
        await client.query('ROLLBACK');
        throw e;
      }
      applied.push(name);
    }
    return applied;
  } finally {
    await client.end();
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const applied = await migrate(config.databaseUrl, process.argv.includes('--reset'));
  console.log(applied.length ? `applied ${applied.join(', ')}` : 'nothing to apply');
}
