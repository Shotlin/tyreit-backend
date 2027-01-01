import pg from 'pg';
import { config } from '../config.ts';

pg.types.setTypeParser(20, Number); // bigint: paise and counts stay well inside 2^53
pg.types.setTypeParser(1700, Number); // numeric
pg.types.setTypeParser(1082, (v) => v); // date stays 'YYYY-MM-DD', never shifted by a time zone

const make = (connectionString: string, max: number) =>
  new pg.Pool({ connectionString, max, idleTimeoutMillis: config.pooled ? 5_000 : 30_000, connectionTimeoutMillis: 5_000, ...(config.pooled ? { query_timeout: 15_000 } : { statement_timeout: 10_000 }) });

export const primary = make(config.databaseUrl, config.poolSize);
/** Browsing reads. Point DATABASE_READ_URL at a replica; anything that decides money or stock uses the primary. */
export const replica = config.databaseReadUrl ? make(config.databaseReadUrl, config.poolSize) : primary;

export interface Db {
  query<T extends pg.QueryResultRow = any>(text: string, values?: unknown[]): Promise<pg.QueryResult<T>>;
}
export const db: Db = primary;

export async function rows<T = any>(q: Db, text: string, values?: unknown[]): Promise<T[]> {
  return (await q.query(text, values)).rows as T[];
}
export async function one<T = any>(q: Db, text: string, values?: unknown[]): Promise<T | undefined> {
  return (await q.query(text, values)).rows[0] as T | undefined;
}

/** Runs fn in one transaction and retries if the database reports a deadlock or serialisation clash. */
export async function tx<T>(fn: (c: pg.PoolClient) => Promise<T>, attempts = 3): Promise<T> {
  for (let i = 1; ; i++) {
    const c = await primary.connect();
    try {
      await c.query('BEGIN');
      const out = await fn(c);
      await c.query('COMMIT');
      return out;
    } catch (e: any) {
      await c.query('ROLLBACK').catch(() => {});
      if (i < attempts && (e?.code === '40P01' || e?.code === '40001')) continue;
      throw e;
    } finally {
      c.release();
    }
  }
}

/** Reads made for a partner run under the restricted database role, so row security hides everyone else's rows. */
export async function asPartner<T>(partnerId: string, fn: (c: pg.PoolClient) => Promise<T>): Promise<T> {
  return tx(async (c) => {
    await c.query("SELECT set_config('app.partner_id', $1, true)", [partnerId]);
    await c.query('SET LOCAL ROLE tyreit_partner');
    return fn(c);
  });
}

/** Keyset pagination: the cursor is the sort values of the last row, so deep pages cost the same as the first. */
export const encodeCursor = (parts: (string | number)[]) => Buffer.from(JSON.stringify(parts)).toString('base64url');
export function decodeCursor(cursor: string | undefined, length: number): (string | number)[] | null {
  if (!cursor) return null;
  try {
    const v = JSON.parse(Buffer.from(cursor, 'base64url').toString());
    if (Array.isArray(v) && v.length === length && v.every((x) => typeof x === 'string' || typeof x === 'number')) return v;
  } catch { /* fall through */ }
  return null;
}
export function paged<R>(found: R[], limit: number, key: (r: R) => (string | number)[]) {
  const more = found.length > limit;
  const items = more ? found.slice(0, limit) : found;
  return { items, nextCursor: more ? encodeCursor(key(items[items.length - 1]!)) : null };
}

export async function closeDb() {
  await primary.end();
  if (replica !== primary) await replica.end();
}
