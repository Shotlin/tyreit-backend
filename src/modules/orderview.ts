// What a customer is shown about their order.
import { one, rows, type Db } from '../lib/db.ts';
import { found } from '../lib/http.ts';
import { settings } from '../lib/settings.ts';
import { extrasOwed } from './money.ts';
import { publicPartner } from './serviceability.ts';

const iso = (d: Date | null) => (d ? d.toISOString() : null);
export const eventView = (e: any) => ({ at: e.created_at.toISOString(), code: e.code, message: e.message });
export const lineView = (l: any) => ({ id: l.id, productId: l.product_id, name: l.name, brandName: l.brand_name, size: l.size, qty: l.qty, unitPricePaise: l.unit_price_paise, mrpPaise: l.mrp_paise, warrantyMonths: l.warranty_months });

export const canModify = (status: string, parts: { status: string }[]) =>
  ['awaiting_confirmation', 'awaiting_payment', 'confirmed', 'in_progress', 'ready'].includes(status) && parts.every((p) => ['awaiting_confirmation', 'reserved', 'placed', 'accepted', 'ready', 'cancelled'].includes(p.status));
export const canCancel = (status: string, parts: { status: string }[]) =>
  !['cancelled', 'expired', 'completed', 'fulfilled'].includes(status) && !parts.some((p) => ['in_transit', 'fulfilled', 'completed'].includes(p.status));

/** Money the customer still has to pay right now. */
export async function dueFor(q: Db, order: any): Promise<{ amount: number; purpose: 'order' | 'modification' | 'exchange' | 'extras'; ref: string | null }> {
  const paidNet = order.paid_paise - order.refunded_paise;
  if (order.status === 'awaiting_payment') return { amount: Math.max(order.total_paise - paidNet, 0), purpose: 'order', ref: null };
  const mod = await one(q, "SELECT * FROM modifications WHERE order_id = $1 AND status = 'awaiting_payment' AND expires_at > now()", [order.id]);
  if (mod) return { amount: mod.new_total_paise - mod.old_total_paise, purpose: 'modification', ref: mod.id };
  const change = await one(q, `SELECT c.* FROM change_requests c WHERE c.order_id = $1 AND c.status = 'approved' AND c.difference_paise > 0
    AND NOT EXISTS (SELECT 1 FROM payments p WHERE p.change_request_id = c.id AND p.status = 'paid') ORDER BY c.id LIMIT 1`, [order.id]);
  if (change) return { amount: change.difference_paise, purpose: 'exchange', ref: change.id };
  if (order.paid_paise > 0 && !['cancelled', 'expired'].includes(order.status)) {
    const extras = await extrasOwed(q, order.id);
    if (extras > 0) return { amount: extras, purpose: 'extras', ref: null };
  }
  return { amount: 0, purpose: 'order', ref: null };
}

export async function orderView(q: Db, orderId: string, userId: string) {
  const o = found(await one(q, 'SELECT * FROM orders WHERE id = $1 AND user_id = $2', [orderId, userId]));
  const s = await settings(q);
  const parts = await rows(q, 'SELECT p.id, p.status, p.partner_id FROM order_parts p WHERE p.order_id = $1 ORDER BY p.id', [orderId]);
  const partnerIds = [...new Set([...parts.map((p) => p.partner_id), o.workshop_partner_id].filter(Boolean))];
  const partners = new Map((await rows(q, 'SELECT p.*, l.name AS locality_name FROM partners p JOIN localities l ON l.id = p.locality_id WHERE p.id = ANY($1)', [partnerIds])).map((p) => [p.id, p]));
  const lines = await rows(q, 'SELECT * FROM order_lines WHERE order_id = $1 ORDER BY id', [orderId]);
  // Events are never older than their order, which lets the database skip the months before it.
  const events = await rows(q, 'SELECT * FROM order_events WHERE order_id = $1 AND created_at >= $2 AND customer_visible ORDER BY id', [orderId, o.created_at]);
  const approvals = await rows(q, "SELECT l.id, l.name, l.price_paise, l.qty FROM job_lines l JOIN jobs j ON j.id = l.job_id WHERE j.order_id = $1 AND l.approval = 'pending' AND j.status <> 'cancelled'", [orderId]);
  const paid = o.paid_paise > 0;
  const due = await dueFor(q, o);
  return {
    id: o.id, number: o.number, createdAt: o.created_at.toISOString(), status: o.status, paymentStatus: o.payment_status, service: o.service, date: o.date, slot: o.slot,
    promisedAt: iso(o.promised_at), holdExpiresAt: iso(o.hold_expires_at), address: o.address, extras: o.extras.map((x: any) => x.code), bill: o.bill, vehicleId: o.vehicle_id,
    helper: o.helper, handoverOtp: paid && !['cancelled', 'completed'].includes(o.status) ? o.handover_otp : null,
    parts: parts.map((p) => ({
      id: p.id, status: p.status,
      // For pickup and visits the customer deals with one place: where the work is done.
      partner: publicPartner(partners.get(o.service === 'delivery' ? p.partner_id : (o.workshop_partner_id ?? p.partner_id)), s),
      lines: lines.filter((l) => l.part_id === p.id).map(lineView),
    })),
    events: events.map(eventView),
    canCancel: canCancel(o.status, parts), canModify: canModify(o.status, parts), canPay: due.amount > 0, duePaise: due.amount,
    pendingApprovals: approvals.map((a) => ({ id: a.id, name: a.name, pricePaise: a.price_paise * a.qty })),
  };
}
