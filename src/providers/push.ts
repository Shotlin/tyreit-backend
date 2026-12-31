// Phone alerts. 'simulated' keeps them in memory; 'fcm' sends through Firebase Cloud Messaging.
import { createSign } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { config } from '../config.ts';

export type PushResult = 'sent' | 'gone' | 'failed';
export const pushDelivery = () => (config.pushProvider === 'fcm' ? 'live' : config.pushProvider === 'off' ? 'off' : 'simulated');
/** What the simulated provider "sent", newest last. */
export const simulatedPushes: { token: string; data: Record<string, string> }[] = [];

interface Account { project_id: string; client_email: string; private_key: string; token_uri?: string }
let account: Account | null = null;
let bearer: { value: string; until: number } | null = null;

const b64 = (x: unknown) => Buffer.from(JSON.stringify(x)).toString('base64url');

async function accessToken(): Promise<string> {
  if (bearer && bearer.until > Date.now()) return bearer.value;
  account ??= JSON.parse(await readFile(config.firebaseAccountFile, 'utf8')) as Account;
  const aud = account.token_uri ?? 'https://oauth2.googleapis.com/token';
  const now = Math.floor(Date.now() / 1000);
  const unsigned = `${b64({ alg: 'RS256', typ: 'JWT' })}.${b64({ iss: account.client_email, scope: 'https://www.googleapis.com/auth/firebase.messaging', aud, iat: now, exp: now + 3600 })}`;
  const signature = createSign('RSA-SHA256').update(unsigned).sign(account.private_key, 'base64url');
  const r = await fetch(aud, { method: 'POST', signal: AbortSignal.timeout(10_000), headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion: `${unsigned}.${signature}` }) });
  if (!r.ok) throw new Error(`Firebase sign-in failed with ${r.status}`);
  const t = (await r.json()) as { access_token: string; expires_in: number };
  bearer = { value: t.access_token, until: Date.now() + (t.expires_in - 60) * 1000 };
  return bearer.value;
}

export async function sendPush(token: string, data: Record<string, string>): Promise<PushResult> {
  if (config.pushProvider === 'off') return 'failed';
  if (config.pushProvider !== 'fcm') {
    simulatedPushes.push({ token, data });
    if (simulatedPushes.length > 500) simulatedPushes.shift();
    return 'sent';
  }
  const auth = await accessToken();
  const r = await fetch(`https://fcm.googleapis.com/v1/projects/${account!.project_id}/messages:send`, {
    method: 'POST', signal: AbortSignal.timeout(10_000), headers: { authorization: `Bearer ${auth}`, 'content-type': 'application/json' },
    body: JSON.stringify({ message: { token, data, android: { priority: data.type === 'notice' ? 'NORMAL' : 'HIGH', ttl: '600s' }, webpush: { headers: { Urgency: data.type === 'notice' ? 'normal' : 'high' } } } }),
  });
  if (r.ok) return 'sent';
  if (r.status === 401) bearer = null;
  const body = await r.text();
  return r.status === 404 || /UNREGISTERED|not a valid FCM registration token/.test(body) ? 'gone' : 'failed';
}
