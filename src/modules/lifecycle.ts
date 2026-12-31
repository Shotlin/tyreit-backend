// How parts of an order move, and what each move does to stock, money, tasks and the order status.
import type { OrderStatus, SubOrderStatus } from '../contract/enums.ts';
import { AppError } from '../contract/errors.ts';
import { one, rows, type Db } from '../lib/db.ts';
import { uuid } from '../lib/ids.ts';
import { enqueue, notify, orderEvent, partnerEvent, raise, type Actor, SYSTEM } from '../lib/records.ts';
import { touchStock } from './pricing.ts';
import { releaseCoupon } from './coupons.ts';
import { allocate, createSettlement, refreshBill, refundExcess } from './money.ts';
import { freeSlot } from './serviceability.ts';

export const TRANSITIONS: Record<SubOrderStatus, SubOrderStatus[]> = {
  awaiting_confirmation: ['reserved', 'cancelled'],
  reserved: ['placed', 'cancelled', 'awaiting_confirmation'],
  placed: ['accepted', 'rejected', 'cancelled'],
  accepted: ['ready', 'rejected', 'cancelled', 'placed'],
  ready: ['in_transit', 'fulfilled', 'cancelled', 'placed'],
  in_transit: ['fulfilled', 'ready'],
  fulfilled: ['completed'],
  completed: [],
  rejected: ['placed', 'cancelled'],
  cancelled: [],
};

export function orderStatusOf(parts: { status: SubOrderStatus }[]): OrderStatus {
  const live = parts.map((p) => p.status).filter((s) => s !== 'cancelled');
  const all = (...ok: SubOrderStatus[]) => live.every((s) => ok.includes(s));
  const any = (...ok: SubOrderStatus[]) => live.some((s) => ok.includes(s));
  if (!live.length) return 'cancelled';
  if (any('awaiting_confirmation')) return 'awaiting_confirmation';
  if (any('reserved')) return 'awaiting_payment';
  if (all('completed')) return 'completed';
  if (all('fulfilled', 'completed')) return 'fulfilled';
  if (any('in_transit')) return 'out_for_delivery';
  if (all('ready', 'fulfilled', 'completed')) return 'ready';
  if (any('accepted', 'ready', 'fulfilled', 'completed')) return 'in_progress';
  return 'confirmed';
}

export async function recompute(q: Db, orderId: string): Promise<OrderStatus> {
  const parts = await rows(q, 'SELECT status FROM order_parts WHERE order_id = $1', [orderId]);
  const status = orderStatusOf(parts);
  await q.query(`UPDATE orders SET status = CASE WHEN status = 'expired' AND $2 = 'cancelled' THEN 'expired' ELSE $2 END,
    hold_expires_at = CASE WHEN $2 IN ('awaiting_payment','awaiting_confirmation') THEN hold_expires_at ELSE NULL END,
    completed_at = CASE WHEN $2 = 'completed' THEN coalesce(completed_at, now()) ELSE completed_at END WHERE id = $1`, [orderId, status]);
  return status;
}

/** Locks the order row so two changes to one order can never interleave. */
export async function lockOrder(q: Db, orderId: string) {
  const o = await one(q, 'SELECT * FROM orders WHERE id = $1 FOR UPDATE', [orderId]);
  if (!o) throw new AppError('NOT_FOUND');
  return o;
}

export async function releaseStock(q: Db, partId: string) {
  const freed = await rows(q, `UPDATE offers o SET reserved = greatest(o.reserved - l.qty, 0)
    FROM (SELECT offer_id, sum(qty)::int AS qty FROM order_lines WHERE part_id = $1 GROUP BY offer_id) l WHERE o.id = l.offer_id RETURNING o.id`, [partId]);
  await touchStock(q, freed.map((r) => r.id));
}

/** A brand on pause: the order is taken, but a person decides whether this partner gets it. */
export async function holdIfPaused(q: Db, orderId: string, partId: string, city: string) {
  const paused = await one(q, `SELECT 1 FROM order_lines l JOIN brand_assignments a ON a.brand_id = l.brand_id AND a.partner_id = l.partner_id AND a.city = $2
    AND a.to_at IS NULL AND a.paused WHERE l.part_id = $1`, [partId, city]);
  if (!paused) return false;
  await q.query('UPDATE order_parts SET held = true WHERE id = $1', [partId]);
  await raise(q, 'no_partner', 'Routing is paused for this brand. Release the part to the partner, or move it.', orderId, partId);
  return true;
}

export async function setPart(q: Db, part: any, to: SubOrderStatus, actor: Actor, message?: string) {
  if (!TRANSITIONS[part.status as SubOrderStatus].includes(to)) throw new AppError('INVALID_STATE', `A part that is ${part.status} cannot become ${to}.`);
  await q.query(`UPDATE order_parts SET status = $2, fulfilled_at = CASE WHEN $2 = 'fulfilled' THEN now() ELSE fulfilled_at END,
    accepted_at = CASE WHEN $2 = 'accepted' THEN now() ELSE accepted_at END, ready_at = CASE WHEN $2 = 'ready' THEN coalesce(ready_at, now()) ELSE ready_at END WHERE id = $1`, [part.id, to]);
  part.status = to;
  if (message) await orderEvent(q, part.order_id, to, message, actor, { partId: part.id });
}

/** Handed to the customer: the tyres leave the books, the invoice and payout become due. */
export async function fulfilPart(q: Db, part: any, actor: Actor) {
  await setPart(q, part, 'fulfilled', actor, 'Handed over.');
  const moved = await rows(q, `UPDATE offers o SET on_hand = greatest(o.on_hand - l.qty, 0), reserved = greatest(o.reserved - l.qty, 0)
    FROM (SELECT offer_id, sum(qty)::int AS qty FROM order_lines WHERE part_id = $1 GROUP BY offer_id) l WHERE o.id = l.offer_id RETURNING o.id`, [part.id]);
  await touchStock(q, moved.map((r) => r.id));
  await createSettlement(q, part);
  const status = await recompute(q, part.order_id);
  if (status === 'fulfilled' || status === 'completed') await serviceInvoice(q, part.order_id);
}

async function serviceInvoice(q: Db, orderId: string) {
  const o = (await one(q, 'SELECT number, bill, user_id FROM orders WHERE id = $1', [orderId]))!;
  const amount = o.bill.fittingPaise + o.bill.extrasPaise + o.bill.serviceFeePaise;
  if (amount > 0) {
    await q.query("INSERT INTO invoices (id, order_id, kind, number, amount_paise) SELECT $1,$2,'service_invoice',$3,$4 WHERE NOT EXISTS (SELECT 1 FROM invoices WHERE order_id = $2 AND kind = 'service_invoice')", [uuid(), orderId, `SI-${o.number}`, amount]);
  }
  await notify(q, o.user_id, 'order_fulfilled', `Order ${o.number} is complete. Your invoice and warranty card are in the app.`);
}

/**
 * Cancels parts (all live ones when partId is omitted): stock and slot go back, the bill and ledger follow,
 * and anything paid above the new total is refunded.
 */
export async function cancelParts(q: Db, order: any, reason: string, actor: Actor, partId?: string, opts: { expired?: boolean } = {}) {
  const parts = await rows(q, 'SELECT * FROM order_parts WHERE order_id = $1 ORDER BY id', [order.id]);
  const chosen = parts.filter((p) => p.status !== 'cancelled' && (!partId || p.id === partId));
  if (!chosen.length) throw new AppError(partId ? 'NOT_FOUND' : 'INVALID_STATE');
  if (chosen.some((p) => ['in_transit', 'fulfilled', 'completed'].includes(p.status))) throw new AppError('INVALID_STATE', 'This is already on its way or handed over. Raise a return or replacement instead.');
  for (const p of chosen) {
    const refused = p.status === 'rejected';
    await releaseStock(q, p.id);
    await setPart(q, p, 'cancelled', actor);
    // A partner who already said no is not rung to be told not to prepare it.
    if (!refused && order.paid_paise && !p.held) await partnerEvent(q, p.partner_id, 'order_cancelled', `Order ${order.number} was cancelled. Do not prepare it.`, { partId: p.id, orderNumber: order.number, needsAck: true });
  }
  const remaining = parts.filter((p) => p.status !== 'cancelled');
  if (!remaining.length) {
    if (order.service !== 'delivery' && order.workshop_partner_id) await freeSlot(q, order.workshop_partner_id, order.date, order.slot);
    await q.query("UPDATE promo_redemptions SET state = 'released' WHERE order_id = $1 AND state <> 'released'", [order.id]);
    await releaseCoupon(q, order.id);
    await q.query("UPDATE tasks SET status = 'failed', notes = 'Order cancelled' WHERE order_id = $1 AND status NOT IN ('completed','failed')", [order.id]);
    await q.query("UPDATE jobs SET status = 'cancelled' WHERE order_id = $1 AND status <> 'completed'", [order.id]);
    await q.query("UPDATE payments SET status = 'expired' WHERE order_id = $1 AND status = 'created'", [order.id]);
    await q.query("UPDATE modifications SET status = 'expired' WHERE order_id = $1 AND status <> 'applied'", [order.id]);
    if (opts.expired) await q.query("UPDATE orders SET status = 'expired' WHERE id = $1", [order.id]);
  }
  await recompute(q, order.id);
  await refreshBill(q, order.id);
  await orderEvent(q, order.id, opts.expired ? 'expired' : 'cancelled', opts.expired ? 'The stock hold ran out before payment.' : reason, actor, partId ? { partId } : {});
  await allocate(q, order.id, 'cancellation');
  if (order.paid_paise) await refundExcess(q, order.id, reason, actor);
  if (order.paid_paise) await notify(q, order.user_id, 'order_cancelled', `Order ${order.number} was updated: ${reason}`);
}

/** Holds that ran out unpaid. Locked rows are skipped, so several workers can run this at once. */
export async function expireHolds(tx: <T>(fn: (c: any) => Promise<T>) => Promise<T>, batch = 100): Promise<number> {
  let total = 0;
  for (let i = 0; i < batch; i++) {
    const done = await tx(async (q) => {
      const order = await one(q, `SELECT * FROM orders WHERE hold_expires_at < now() AND status IN ('awaiting_payment','awaiting_confirmation')
        ORDER BY hold_expires_at FOR UPDATE SKIP LOCKED LIMIT 1`);
      if (!order) return false;
      if (order.status === 'awaiting_confirmation') await enqueue(q, 'exception', { kind: 'stale_stock', orderId: order.id, detail: 'No stock answer from the partner in time.' });
      await cancelParts(q, order, 'Hold expired', SYSTEM, undefined, { expired: true });
      return true;
    });
    if (!done) break;
    total += 1;
  }
  return total;
}
