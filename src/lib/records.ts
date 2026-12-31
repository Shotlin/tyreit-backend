// Things written beside a change, inside the same transaction: audit trail, order timeline, work for later.
import type { ExceptionKind } from '../contract/enums.ts';
import type { Db } from './db.ts';
import { uuid } from './ids.ts';

export interface Actor { id: string | null; role: string; ip?: string }
export const SYSTEM: Actor = { id: null, role: 'system' };

export async function audit(q: Db, actor: Actor, action: string, entity: string, entityId: string | null, detail?: unknown, reason?: string) {
  await q.query('INSERT INTO audit_events (id, actor_id, actor_role, action, entity, entity_id, reason, detail, ip) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)', [
    uuid(), actor.id, actor.role, action, entity, entityId, reason ?? null, detail === undefined ? null : JSON.stringify(detail), actor.ip ?? null,
  ]);
}

export async function orderEvent(q: Db, orderId: string, code: string, message: string, actor: Actor = SYSTEM, opts: { partId?: string; internal?: boolean } = {}) {
  await q.query('INSERT INTO order_events (id, order_id, part_id, code, message, actor_id, actor_role, customer_visible) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)', [
    uuid(), orderId, opts.partId ?? null, code, message, actor.id, actor.role, !opts.internal,
  ]);
}

/** Outbox: the job is stored with the change that caused it, and the worker carries it out after commit. */
export async function enqueue(q: Db, topic: string, payload: unknown) {
  await q.query('INSERT INTO outbox (topic, payload) VALUES ($1,$2)', [topic, JSON.stringify(payload)]);
}

export const notify = (q: Db, userId: string, template: string, body: string) => enqueue(q, 'notify', { userId, template, body });

/** How soon someone should look: money, custody and safety problems first. */
const HIGH: ExceptionKind[] = ['payment_mismatch', 'late_payment', 'cancellation_refund', 'wrong_tyre', 'failed_delivery', 'partner_rejected', 'missed_sla'];
const DUE_HOURS = { high: 2, medium: 8, low: 24 };

export async function raise(q: Db, kind: ExceptionKind, detail: string, orderId: string | null = null, partId: string | null = null) {
  const severity = HIGH.includes(kind) ? 'high' : 'medium';
  await q.query(
    `INSERT INTO exceptions (id, kind, order_id, part_id, detail, severity, due_at) VALUES ($1,$2,$3,$4,$5,$6, now() + make_interval(hours => $7))
     ON CONFLICT (kind, coalesce(order_id, '00000000-0000-0000-0000-000000000000'), coalesce(part_id, '00000000-0000-0000-0000-000000000000')) WHERE status = 'open'
     DO UPDATE SET detail = EXCLUDED.detail`,
    [uuid(), kind, orderId, partId, detail, severity, DUE_HOURS[severity]],
  );
  if (orderId) await q.query('UPDATE orders SET attention = true WHERE id = $1', [orderId]);
}

export async function partnerEvent(q: Db, partnerId: string, kind: string, message: string, opts: { partId?: string; orderNumber?: string; needsAck?: boolean } = {}) {
  await q.query('INSERT INTO partner_events (id, partner_id, kind, part_id, order_number, message, needs_ack, next_ring_at, ring_open) VALUES ($1,$2,$3,$4,$5,$6,$7, now(), $8)', [
    uuid(), partnerId, kind, opts.partId ?? null, opts.orderNumber ?? null, message, opts.needsAck ?? false, kind === 'new_order' || (opts.needsAck ?? false),
  ]);
  if (kind === 'new_order') await enqueue(q, 'partner_alert', { partnerId, partId: opts.partId, template: 'tyreit_new_order' });
}
