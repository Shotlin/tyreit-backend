import { config, devProviders } from '../config.ts';
import { demoAllowed } from '../demo.ts';
import type { Audience } from '../contract/enums.ts';
import { AppError } from '../contract/errors.ts';
import { ACCESS_SECONDS, checkPassword, signAccess, totp, totpMatches } from '../lib/auth.ts';
import { cacheSet, hit } from '../lib/cache.ts';
import { db, one, tx, type Db } from '../lib/db.ts';
import { actor, me, type Handlers } from '../lib/http.ts';
import { code, digits, hmac, safeEqual, token, sha256, uuid } from '../lib/ids.ts';
import { audit } from '../lib/records.ts';
import { sendCode } from '../providers/sms.ts';

const OTP_SECONDS = 300;
const REFRESH_DAYS: Record<Audience, number> = { customer: 90, partner: 30, staff: 1 };
const codeHash = (id: string, value: string) => hmac(config.signingSecret, `${id}:${value}`);

export const publicUser = (u: any) => ({ id: u.id, phone: u.phone, name: u.name, role: u.role, lang: u.lang, partnerId: u.partner_id });

async function startSession(q: Db, user: any, device: string | undefined) {
  const id = uuid();
  const refresh = token();
  await q.query('INSERT INTO sessions (id, user_id, audience, refresh_hash, device, expires_at) VALUES ($1,$2,$3,$4,$5, now() + make_interval(days => $6))', [
    id, user.id, user.audience, sha256(refresh), device ?? null, REFRESH_DAYS[user.audience as Audience],
  ]);
  return tokens(user, id, refresh);
}
async function tokens(user: any, sessionId: string, refresh: string) {
  const accessToken = await signAccess({ id: user.id, role: user.role, audience: user.audience, sessionId, partnerId: user.partner_id });
  return { accessToken, refreshToken: refresh, expiresInSec: ACCESS_SECONDS, audience: user.audience, user: publicUser(user) };
}

/** Access tokens are short, but a switched-off session must stop at once. */
export async function revokeSessions(q: Db, where: 'id' | 'user_id', value: string) {
  const { rows } = await q.query(`UPDATE sessions SET revoked_at = now() WHERE ${where} = $1 AND revoked_at IS NULL RETURNING id`, [value]);
  await Promise.all(rows.map((s: any) => cacheSet(`revoked:${s.id}`, '1', ACCESS_SECONDS)));
}

async function newChallenge(phone: string, audience: Audience, purpose: string, userId: string | null, value: string) {
  const id = uuid();
  await db.query('INSERT INTO otp_requests (id, phone, audience, purpose, user_id, code_hash, expires_at) VALUES ($1,$2,$3,$4,$5,$6, now() + make_interval(secs => $7))', [
    id, phone, audience, purpose, userId, codeHash(id, value), OTP_SECONDS,
  ]);
  return id;
}

/** Counts the attempt before comparing, so parallel guesses cannot exceed the limit. */
async function useChallenge(id: string, value: string, purpose: string) {
  const row = await one(db, 'UPDATE otp_requests SET attempts = attempts + 1 WHERE id = $1 AND purpose = $2 AND used_at IS NULL AND expires_at > now() RETURNING *', [id, purpose]);
  if (!row) throw new AppError('OTP_INVALID');
  if (row.attempts > 5) throw new AppError('OTP_LOCKED');
  return { row, matches: (expected?: string) => safeEqual(expected ? codeHash(id, expected) : row.code_hash, codeHash(id, value)) };
}

export const authHandlers: Handlers = {
  async otpRequest(c) {
    const { phone, audience } = c.body as { phone: string; audience: Audience };
    if (config.demo && !demoAllowed(phone, audience)) throw new AppError('NOT_INVITED', 'This test server only accepts the test numbers.');
    if (!config.rateLimitOff) {
      // Testers sign in often: more codes in ten minutes, and no daily limit that would lock them out until tomorrow.
      const short = await hit(`otp10:${phone}`, 600);
      const day = config.demo ? { count: 0, ttl: 0 } : await hit(`otp24:${phone}`, 86400);
      const most = config.demo ? 10 : 3;
      if (short.count > most || day.count > 10) throw new AppError('RATE_LIMITED', 'Too many codes for this number.', { retryAfterSeconds: short.count > most ? short.ttl : day.ttl });
    }
    const value = config.demo ? config.demoOtp : digits(6);
    const requestId = await newChallenge(phone, audience, 'login', null, value);
    // Partner and staff codes are only sent to invited phones; the answer looks the same either way.
    const invited = audience === 'customer' || (await one(db, "SELECT 1 FROM users WHERE phone = $1 AND audience = $2 AND active AND deleted_at IS NULL AND (audience <> 'staff' OR role IN ('driver','technician'))", [phone, audience]));
    if (invited) await sendCode(phone, value);
    return { requestId, expiresInSec: OTP_SECONDS, ...(devProviders.sms && invited ? { devCode: value } : {}) };
  },

  async otpVerify(c) {
    const { requestId, code: value, name, acceptPrivacy, lang, device } = c.body;
    const challenge = await useChallenge(requestId, value, 'login');
    if (!challenge.matches()) throw new AppError('OTP_INVALID');
    const { phone, audience } = challenge.row;
    return tx(async (q) => {
      const claimed = await one(q, 'UPDATE otp_requests SET used_at = now() WHERE id = $1 AND used_at IS NULL RETURNING id', [requestId]);
      if (!claimed) throw new AppError('OTP_INVALID');
      let user = await one(q, 'SELECT * FROM users WHERE phone = $1 AND audience = $2 AND deleted_at IS NULL', [phone, audience]);
      if (!user) {
        if (audience !== 'customer') throw new AppError('NOT_INVITED');
        user = await one(q, "INSERT INTO users (id, phone, audience, role, name, lang, referral_code, privacy_accepted_at) VALUES ($1,$2,'customer','customer',$3,$4,$5,$6) ON CONFLICT (phone, audience) WHERE deleted_at IS NULL DO UPDATE SET phone = EXCLUDED.phone RETURNING *", [
          uuid(), phone, name ?? null, lang ?? 'en', code('TY', 7), acceptPrivacy ? new Date() : null,
        ]);
      }
      if (!user.active) throw new AppError('ACCOUNT_DISABLED');
      if (audience === 'staff' && !['driver', 'technician'].includes(user.role)) throw new AppError('FORBIDDEN', 'Staff sign in with a password and authenticator.');
      return startSession(q, user, device);
    });
  },

  async staffLogin(c) {
    const { phone, password } = c.body;
    if (config.demo && !demoAllowed(phone, 'staff')) throw new AppError('INVALID_CREDENTIALS');
    if (!config.rateLimitOff && (await hit(`pw:${phone}`, 900)).count > 10) throw new AppError('RATE_LIMITED', undefined, { retryAfterSeconds: 900 });
    const user = await one(db, "SELECT * FROM users WHERE phone = $1 AND audience = 'staff' AND role NOT IN ('driver','technician') AND deleted_at IS NULL", [phone]);
    if (!(await checkPassword(password, user?.password_hash ?? null)) || !user?.active) throw new AppError('INVALID_CREDENTIALS');
    // The test server has no authenticator step: the password alone opens the session.
    if (config.demo) {
      return tx(async (q) => {
        await audit(q, { id: user.id, role: user.role, ip: c.req.ip }, 'staff.login', 'user', user.id);
        return { challengeId: uuid(), expiresInSec: OTP_SECONDS, session: await startSession(q, user, 'dashboard') };
      });
    }
    const challengeId = await newChallenge(phone, 'staff', 'mfa', user.id, 'totp');
    return { challengeId, expiresInSec: OTP_SECONDS, ...(devProviders.sms ? { devCode: totp(user.totp_secret) } : {}) };
  },

  async staffMfa(c) {
    const { challengeId, code: value } = c.body;
    const challenge = await useChallenge(challengeId, value, 'mfa');
    const user = await one(db, "SELECT * FROM users WHERE id = $1 AND active AND deleted_at IS NULL", [challenge.row.user_id]);
    if (!user || !totpMatches(user.totp_secret, value)) throw new AppError('INVALID_CREDENTIALS');
    return tx(async (q) => {
      if (!(await one(q, 'UPDATE otp_requests SET used_at = now() WHERE id = $1 AND used_at IS NULL RETURNING id', [challengeId]))) throw new AppError('OTP_INVALID');
      await audit(q, { id: user.id, role: user.role, ip: c.req.ip }, 'staff.login', 'user', user.id);
      return startSession(q, user, 'dashboard');
    });
  },

  async refresh(c) {
    const hash = sha256(c.body.refreshToken);
    const next = token();
    const session = await one(db, 'UPDATE sessions SET previous_hash = refresh_hash, refresh_hash = $2 WHERE refresh_hash = $1 AND revoked_at IS NULL AND expires_at > now() RETURNING *', [hash, sha256(next)]);
    if (!session) {
      // A refresh token used twice means it was copied: end that session.
      const stolen = await one(db, 'SELECT id FROM sessions WHERE previous_hash = $1 AND revoked_at IS NULL', [hash]);
      if (stolen) await revokeSessions(db, 'id', stolen.id);
      throw new AppError('UNAUTHENTICATED');
    }
    const user = await one(db, 'SELECT * FROM users WHERE id = $1 AND active AND deleted_at IS NULL', [session.user_id]);
    if (!user) throw new AppError('UNAUTHENTICATED');
    return tokens(user, session.id, next);
  },

  async logout(c) {
    await revokeSessions(db, 'id', me(c).sessionId);
    return { ok: true };
  },

  async me(c) {
    const user = await one(db, 'SELECT * FROM users WHERE id = $1', [actor(c).id]);
    return publicUser(user);
  },
};
