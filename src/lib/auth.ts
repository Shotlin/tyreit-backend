import { createHmac, randomBytes, scrypt as scryptCb, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';
import { jwtVerify, SignJWT } from 'jose';
import { config } from '../config.ts';
import type { Audience, Role } from '../contract/enums.ts';
import { AppError } from '../contract/errors.ts';

export interface Identity { id: string; role: Role; audience: Audience; sessionId: string; partnerId: string | null }

const key = new TextEncoder().encode(config.jwtSecret);
export const ACCESS_SECONDS = 15 * 60;

export async function signAccess(i: Identity): Promise<string> {
  return new SignJWT({ role: i.role, sid: i.sessionId, pid: i.partnerId ?? undefined })
    .setProtectedHeader({ alg: 'HS256' })
    .setSubject(i.id)
    .setAudience(i.audience)
    .setIssuer('tyreit')
    .setIssuedAt()
    .setExpirationTime(`${ACCESS_SECONDS}s`)
    .sign(key);
}

export async function verifyAccess(token: string): Promise<Identity> {
  try {
    const { payload } = await jwtVerify(token, key, { issuer: 'tyreit', algorithms: ['HS256'] });
    return { id: payload.sub!, role: payload.role as Role, audience: payload.aud as Audience, sessionId: payload.sid as string, partnerId: (payload.pid as string) ?? null };
  } catch {
    throw new AppError('UNAUTHENTICATED');
  }
}

const scrypt = promisify(scryptCb) as (pw: string, salt: Buffer, len: number) => Promise<Buffer>;
export async function hashPassword(password: string): Promise<string> {
  const salt = randomBytes(16);
  return `s1$${salt.toString('base64')}$${(await scrypt(password, salt, 32)).toString('base64')}`;
}
export async function checkPassword(password: string, stored: string | null): Promise<boolean> {
  const [, salt, hash] = (stored ?? 's1$AAAAAAAAAAAAAAAAAAAAAA==$AAAA').split('$');
  const got = await scrypt(password, Buffer.from(salt!, 'base64'), 32);
  const want = Buffer.from(hash!, 'base64');
  return stored !== null && got.length === want.length && timingSafeEqual(got, want);
}

// Time-based one-time codes (RFC 6238), as used by authenticator apps.
const B32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
export const newTotpSecret = () => Array.from(randomBytes(32), (b) => B32[b % 32]).join('');
export function totp(secret: string, at = Date.now()): string {
  let bits = '';
  for (const ch of secret) bits += B32.indexOf(ch).toString(2).padStart(5, '0');
  const bytes = Buffer.from(bits.match(/.{8}/g)!.map((b) => parseInt(b, 2)));
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(Math.floor(at / 30_000)));
  const h = createHmac('sha1', bytes).update(counter).digest();
  const o = h[h.length - 1]! & 0xf;
  return String((h.readUInt32BE(o) & 0x7fffffff) % 1_000_000).padStart(6, '0');
}
export const totpMatches = (secret: string, code: string) => [-1, 0, 1].some((step) => totp(secret, Date.now() + step * 30_000) === code);
