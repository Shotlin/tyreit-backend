import { Redis } from 'ioredis';
import { config } from '../config.ts';
import { db, one } from './db.ts';

/** Shared cache and counters. Redis in any multi-instance setup; a small in-process map only when REDIS_URL is empty. */
const redis = config.redisUrl ? new Redis(config.redisUrl, { maxRetriesPerRequest: 1, enableOfflineQueue: true, connectTimeout: 2000 }) : null;
redis?.on('error', () => {}); // a cache outage must not take the API down; callers fall back

const memory = new Map<string, { value: string; until: number }>();
function mem(key: string): string | null {
  const e = memory.get(key);
  if (!e) return null;
  if (e.until < Date.now()) { memory.delete(key); return null; }
  return e.value;
}
function memSet(key: string, value: string, seconds: number) {
  if (memory.size > 5000) memory.clear();
  memory.set(key, { value, until: Date.now() + seconds * 1000 });
}

/** What every instance must agree on when there is no Redis. The rest may differ between instances. */
const inDatabase = (key: string) => config.sharedInDatabase && !key.startsWith('rl:all:') && /^(revoked:|rl:|otp|pw:|watest:)/.test(key);

export async function cacheGet(key: string): Promise<string | null> {
  if (inDatabase(key)) return (await one(db, 'SELECT 1 FROM shared_counters WHERE key = $1 AND until > now()', [key])) ? '1' : null;
  if (!redis) return mem(key);
  try { return await redis.get(key); } catch { return null; }
}
export async function cacheSet(key: string, value: string, seconds: number): Promise<void> {
  if (inDatabase(key)) { // only marks are shared, never values
    await db.query('INSERT INTO shared_counters (key, n, until) VALUES ($1, 1, now() + make_interval(secs => $2)) ON CONFLICT (key) DO UPDATE SET until = EXCLUDED.until', [key, seconds]);
    return;
  }
  if (!redis) return memSet(key, value, seconds);
  try { await redis.set(key, value, 'EX', seconds); } catch { /* ignore */ }
}
export async function cacheDel(key: string): Promise<void> {
  if (!redis) { memory.delete(key); return; }
  try { await redis.del(key); } catch { /* ignore */ }
}

/** Fixed-window counter. Returns how many hits the key has in the window, this one included. */
export async function hit(key: string, windowSeconds: number): Promise<{ count: number; ttl: number }> {
  if (inDatabase(key)) {
    const r = (await one(db, `INSERT INTO shared_counters AS c (key, n, until) VALUES ($1, 1, now() + make_interval(secs => $2))
      ON CONFLICT (key) DO UPDATE SET n = CASE WHEN c.until <= now() THEN 1 ELSE c.n + 1 END, until = CASE WHEN c.until <= now() THEN EXCLUDED.until ELSE c.until END
      RETURNING n, ceil(extract(epoch FROM until - now()))::int AS ttl`, [key, windowSeconds]))!;
    return { count: r.n, ttl: r.ttl };
  }
  if (redis) {
    try {
      const [[, count], [, ttl]] = (await redis.multi().incr(key).ttl(key).exec()) as [[null, number], [null, number]];
      if (ttl < 0) await redis.expire(key, windowSeconds);
      return { count, ttl: ttl < 0 ? windowSeconds : ttl };
    } catch { /* fall back to this instance's memory rather than switching limits off */ }
  }
  const e = memory.get(key);
  if (!e || e.until < Date.now()) { memSet(key, '1', windowSeconds); return { count: 1, ttl: windowSeconds }; }
  e.value = String(Number(e.value) + 1);
  return { count: Number(e.value), ttl: Math.ceil((e.until - Date.now()) / 1000) };
}

export async function cacheReady(): Promise<boolean> {
  if (!redis) return true;
  try { return (await redis.ping()) === 'PONG'; } catch { return false; }
}
export async function closeCache() {
  if (redis) redis.disconnect();
}
