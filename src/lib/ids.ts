import { createHash, createHmac, randomBytes, randomInt, timingSafeEqual } from 'node:crypto';

/** UUIDv7: time-ordered, so new rows land at the end of the index and ids sort by creation. */
let lastMs = 0;
let seq = 0;
export function uuid(): string {
  let ms = Date.now();
  if (ms <= lastMs) {
    ms = lastMs;
    seq += 1;
    if (seq > 0xfff) { ms += 1; seq = 0; }
  } else seq = 0;
  lastMs = ms;
  const b = randomBytes(16);
  b.writeUIntBE(ms, 0, 6);
  b[6] = 0x70 | (seq >> 8);
  b[7] = seq & 0xff;
  b[8] = 0x80 | (b[8]! & 0x3f);
  const h = b.toString('hex');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}

const ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
export const code = (prefix: string, length: number) => prefix + Array.from({ length }, () => ALPHABET[randomInt(ALPHABET.length)]).join('');
export const digits = (n: number) => Array.from({ length: n }, () => randomInt(10)).join('');
export const token = (bytes = 32) => randomBytes(bytes).toString('base64url');
export const sha256 = (s: string | Buffer) => createHash('sha256').update(s).digest('hex');
export const hmac = (secret: string, s: string | Buffer) => createHmac('sha256', secret).update(s).digest('hex');
export function safeEqual(a: string, b: string): boolean {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}
