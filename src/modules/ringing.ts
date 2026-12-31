// Order alerts: ring the shop's phones until someone answers, then tell the office. Runs in the worker;
// any number of workers may run it, because each event is leased before anything is sent.
import { db, one, rows } from '../lib/db.ts';
import { enqueue, raise } from '../lib/records.ts';
import { settings } from '../lib/settings.ts';
import { plusMinutes } from '../lib/time.ts';
import { sendPush } from '../providers/push.ts';
import { holidaysOf, openState } from './shop.ts';

const TITLES: Record<string, string> = {
  new_order: 'New order', stock_check: 'Is this in stock?', order_changed: 'Order changed', order_cancelled: 'Order cancelled',
  change_request: 'Return or exchange', booking: 'New booking', payment_received: 'Payment received', payout: 'Payout',
};

/** Whether this event still waits for the shop. */
const OPEN_SQL = `CASE
  WHEN e.kind = 'new_order' THEN EXISTS (SELECT 1 FROM order_parts p WHERE p.id = e.part_id AND p.partner_id = e.partner_id AND p.status = 'placed' AND NOT p.held)
  WHEN e.kind = 'stock_check' AND e.part_id IS NOT NULL THEN EXISTS (SELECT 1 FROM order_parts p WHERE p.id = e.part_id AND p.partner_id = e.partner_id AND p.status = 'awaiting_confirmation')
  ELSE e.needs_ack AND e.acked_at IS NULL END`;

async function deviceTokens(partnerId: string): Promise<string[]> {
  // Signing out, or being removed from the shop, ends alerts to that phone.
  const list = await rows(db, `SELECT d.token FROM partner_devices d JOIN users u ON u.id = d.user_id AND u.active AND u.deleted_at IS NULL AND u.partner_id = d.partner_id
    JOIN sessions s ON s.id = d.session_id AND s.revoked_at IS NULL AND s.expires_at > now() WHERE d.partner_id = $1`, [partnerId]);
  return list.map((r) => r.token);
}

export async function pushTo(partnerId: string, data: Record<string, string>): Promise<number> {
  const results = await Promise.all((await deviceTokens(partnerId)).map(async (token) => {
    const result = await sendPush(token, data).catch(() => 'failed' as const);
    if (result === 'gone') await db.query('DELETE FROM partner_devices WHERE token = $1', [token]);
    return result;
  }));
  return results.filter((r) => r === 'sent').length;
}

const message = (e: any, type: 'ring' | 'notice' | 'stop', answerBy: Date | null) => ({
  type, eventId: e.id, kind: e.kind, partId: e.part_id ?? '', orderNumber: e.order_number ?? '',
  title: TITLES[e.kind] ?? 'Tyre It', body: e.message, answerBy: answerBy?.toISOString() ?? '',
});

const finish = (id: string, answered: boolean) => db.query('UPDATE partner_events SET next_ring_at = NULL, ring_open = ring_open AND NOT $2 WHERE id = $1', [id, answered]);

async function step(e: any, now: Date) {
  const s = await settings();
  const state = (await one(db, `SELECT ${OPEN_SQL} AS open, p.accept_by, p.order_id FROM partner_events e LEFT JOIN order_parts p ON p.id = e.part_id WHERE e.id = $1`, [e.id]))!;
  const answerable = e.kind === 'new_order' || e.needs_ack;
  if (!answerable) {
    await pushTo(e.partner_id, message(e, 'notice', null));
    return finish(e.id, true);
  }
  if (!state.open) {
    if (e.rings > 0) await pushTo(e.partner_id, message(e, 'stop', null));
    return finish(e.id, true);
  }
  const answerBy: Date | null = e.kind === 'new_order' ? state.accept_by : null;
  if (!s.ring_outside_hours && !e.rings) {
    const shop = (await one(db, 'SELECT opens, closes, week, paused_until FROM partners WHERE id = $1', [e.partner_id]))!;
    const open = openState(shop, await holidaysOf(db, e.partner_id), now);
    if (!open.openNow) {
      // Say so quietly now; ring when the shop opens.
      if (!e.ring_from) await pushTo(e.partner_id, message(e, 'notice', answerBy));
      return db.query('UPDATE partner_events SET ring_from = $2, next_ring_at = $2 WHERE id = $1', [e.id, open.nextOpenAt]);
    }
  }
  const since: Date = e.rings ? e.ring_from : now;
  if (!e.escalated_at && state.order_id && now >= plusMinutes(since, s.ring_escalate_after_seconds / 60)) {
    await raise(db, 'missed_sla', `No answer from the service partner after ${Math.round(s.ring_escalate_after_seconds / 60)} minutes. Please phone them.`, state.order_id, e.part_id);
    if (e.kind === 'new_order' && e.part_id) await enqueue(db, 'partner_alert', { partnerId: e.partner_id, partId: e.part_id, template: 'tyreit_answer_now' });
    await db.query('UPDATE partner_events SET escalated_at = $2 WHERE id = $1', [e.id, now]);
  }
  if ((answerBy && now >= answerBy) || now >= plusMinutes(since, s.ring_max_minutes)) return finish(e.id, false);
  await pushTo(e.partner_id, message(e, 'ring', answerBy));
  return db.query('UPDATE partner_events SET rings = rings + 1, ring_from = $2 WHERE id = $1', [e.id, since]);
}

/** One pass. Returns how many events were looked at. */
export async function ringPhones(now = new Date()): Promise<number> {
  const s = await settings();
  // The new time is also the lease: another worker passes over these until the next repeat is due.
  const due = await rows(db, `UPDATE partner_events SET next_ring_at = $1::timestamptz + make_interval(secs => $2)
    WHERE id IN (SELECT id FROM partner_events WHERE next_ring_at <= $1 ORDER BY next_ring_at FOR UPDATE SKIP LOCKED LIMIT 100) RETURNING *`, [now, s.ring_repeat_seconds]);
  for (let i = 0; i < due.length; i += 10) {
    await Promise.all(due.slice(i, i + 10).map((e) => step(e, now)));
  }
  return due.length;
}

/** Called when the shop has acted, so the other phones fall silent at once. */
export const answered = (q: Parameters<typeof rows>[0], partnerId: string, partId: string | null) =>
  q.query('UPDATE partner_events SET next_ring_at = now() WHERE partner_id = $1 AND part_id = $2 AND next_ring_at IS NOT NULL', [partnerId, partId]);

export async function ringingFor(partnerId: string) {
  const list = await rows(db, `SELECT e.*, p.accept_by FROM partner_events e LEFT JOIN order_parts p ON p.id = e.part_id
    WHERE e.partner_id = $1 AND e.ring_open AND (${OPEN_SQL}) ORDER BY e.id LIMIT 100`, [partnerId]);
  // One alert per order and kind, however many times it was recorded.
  const latest = new Map(list.map((e) => [`${e.kind}:${e.part_id ?? e.id}`, e]));
  return [...latest.values()].map((e) => ({
    eventId: e.id, kind: e.kind, partId: e.part_id, orderNumber: e.order_number, message: e.message, since: e.created_at.toISOString(),
    answerBy: e.kind === 'new_order' && e.accept_by ? e.accept_by.toISOString() : null,
  }));
}
