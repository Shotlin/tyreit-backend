import { Redis } from 'ioredis';
import { config } from '../config.ts';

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

export async function cacheGet(key: string): Promise<string | null> {
  if (!redis) return mem(key);
  try { return await redis.get(key); } catch { return null; }
}
export async function cacheSet(key: string, value: string, seconds: number): Promise<void> {
  if (!redis) return memSet(key, value, seconds);
  try { await redis.set(key, value, 'EX', seconds); } catch { /* ignore */ }
}
export async function cacheDel(key: string): Promise<void> {
  if (!redis) { memory.delete(key); return; }
  try { await redis.del(key); } catch { /* ignore */ }
}

/** Fixed-window counter. Returns how many hits the key has in the window, this one included. */
export async function hit(key: string, windowSeconds: number): Promise<{ count: number; ttl: number }> {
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
