// Modify order (client change 15): price the change, take or return the difference, then rewrite the parts.
import { AppError } from '../contract/errors.ts';
import { one, rows, tx, type Db } from '../lib/db.ts';
import { digits, uuid } from '../lib/ids.ts';
import { orderEvent, partnerEvent, type Actor, SYSTEM } from '../lib/records.ts';
import { settings } from '../lib/settings.ts';
import { touchStock } from './pricing.ts';
import { allocate, refreshBill, refundExcess } from './money.ts';
import { dropPlan, planFulfilment } from './fulfilment.ts';
import { recompute, setPart, holdIfPaused } from './lifecycle.ts';
import type { Spec, SpecLine } from './quoting.ts';
import { bookSlot, freeSlot } from './serviceability.ts';

export interface ModPayload { spec: Spec; held: Record<string, number> }

const byOffer = (lines: { offerId?: string; offer_id?: string; qty: number }[]) => {
  const m = new Map<string, number>();
  for (const l of lines) m.set((l.offerId ?? l.offer_id)!, (m.get((l.offerId ?? l.offer_id)!) ?? 0) + l.qty);
  return m;
};

export const currentLines = (q: Db, orderId: string) => rows(q, "SELECT l.* FROM order_lines l JOIN order_parts p ON p.id = l.part_id WHERE l.order_id = $1 AND p.status <> 'cancelled' ORDER BY l.id", [orderId]);

/** Takes extra stock for the new basket before anything else changes. Returns what was taken per offer. */
export async function holdExtra(q: Db, orderId: string, spec: Spec): Promise<Record<string, number>> {
  const old = byOffer(await currentLines(q, orderId));
  const held: Record<string, number> = {};
  for (const [offerId, qty] of [...byOffer(spec.lines)].sort()) {
    const more = qty - (old.get(offerId) ?? 0);
    if (more <= 0) continue;
    const got = await q.query("UPDATE offers SET reserved = reserved + $2 WHERE id = $1 AND status = 'active' AND on_hand - reserved >= $2", [offerId, more]);
    if (!got.rowCount) throw new AppError('OUT_OF_STOCK');
    held[offerId] = more;
  }
  await touchStock(q, Object.keys(held));
  return held;
}

export async function releaseHeld(q: Db, held: Record<string, number>) {
  for (const [offerId, qty] of Object.entries(held)) await q.query('UPDATE offers SET reserved = greatest(reserved - $2, 0) WHERE id = $1', [offerId, qty]);
  await touchStock(q, Object.keys(held));
}

export async function insertLine(q: Db, orderId: string, partId: string, l: SpecLine) {
  await q.query(`INSERT INTO order_lines (id, order_id, part_id, partner_id, product_id, offer_id, sku, name, brand_id, brand_name, size, segment, type, qty, unit_price_paise, mrp_paise, unit_net_paise, unit_fitting_paise, price_rule_id, warranty_months)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20)`,
    [uuid(), orderId, partId, l.partnerId, l.productId, l.offerId, l.sku, l.name, l.brandId, l.brandName, l.size, l.segment, l.type, l.qty, l.unitPricePaise, l.mrpPaise, l.unitNetPaise, l.unitFittingPaise, l.priceRuleId, l.warrantyMonths]);
}

export async function applyModification(q: Db, order: any, modId: string, payload: ModPayload, actor: Actor = SYSTEM) {
  const { spec } = payload;
  const paid = order.paid_paise > 0;
  const oldLines = await currentLines(q, order.id);
  const before = byOffer(oldLines);
  const after = byOffer(spec.lines);
  // Extra stock is already held; give back what the new basket no longer needs.
  const give: Record<string, number> = {};
  for (const [offerId, qty] of before) if (qty > (after.get(offerId) ?? 0)) give[offerId] = qty - (after.get(offerId) ?? 0);
  await releaseHeld(q, give);

  const parts = await rows(q, "SELECT * FROM order_parts WHERE order_id = $1 AND status <> 'cancelled' ORDER BY id", [order.id]);
  const partnerIds = new Set(spec.lines.map((l) => l.partnerId));
  const signature = (list: any[]) => list.map((l) => `${l.productId ?? l.product_id}:${l.qty}`).sort().join(',');
  const timeChanged = order.date !== spec.date || order.slot !== spec.slot || order.service !== spec.service || (order.address?.id ?? null) !== (spec.address?.id ?? null);
  for (const p of parts) {
    const mine = spec.lines.filter((l) => l.partnerId === p.partner_id);
    const changed = signature(mine) !== signature(oldLines.filter((l) => l.part_id === p.id));
    if (!mine.length) {
      await setPart(q, p, 'cancelled', actor);
      await q.query('DELETE FROM order_lines WHERE part_id = $1', [p.id]);
      if (paid && !p.held) await partnerEvent(q, p.partner_id, 'order_cancelled', `The customer changed order ${order.number}. Do not prepare your items.`, { partId: p.id, orderNumber: order.number, needsAck: true });
      continue;
    }
    await q.query('DELETE FROM order_lines WHERE part_id = $1', [p.id]);
    for (const l of mine) await insertLine(q, order.id, p.id, l);
    await q.query('UPDATE order_parts SET fee_paise = $2 WHERE id = $1', [p.id, spec.fees[p.partner_id] ?? 0]);
    // A partner who already agreed to different items must agree again.
    if (changed && (p.status === 'accepted' || p.status === 'ready')) await setPart(q, p, 'placed', actor);
    if (paid && !p.held && (changed || timeChanged)) await partnerEvent(q, p.partner_id, 'order_changed', `Order ${order.number} was changed by the customer. Check the items and time.`, { partId: p.id, orderNumber: order.number, needsAck: true });
  }
  for (const partnerId of partnerIds) {
    if (parts.some((p) => p.partner_id === partnerId)) continue;
    const id = uuid();
    const s = (await one(q, 'SELECT sla_minutes FROM partners WHERE id = $1', [partnerId]))!;
    await q.query('INSERT INTO order_parts (id, order_id, partner_id, status, net_paise, items_paise, fee_paise, accept_by, collect_code) VALUES ($1,$2,$3,$4,0,0,$5, now() + make_interval(mins => $6), $7)',
      [id, order.id, partnerId, paid ? 'placed' : 'reserved', spec.fees[partnerId] ?? 0, s.sla_minutes, digits(4)]);
    for (const l of spec.lines.filter((x) => x.partnerId === partnerId)) await insertLine(q, order.id, id, l);
    if (paid && !(await holdIfPaused(q, order.id, id, order.city))) await partnerEvent(q, partnerId, 'new_order', `New order ${order.number}.`, { partId: id, orderNumber: order.number, needsAck: false });
  }

  if (order.date !== spec.date || order.slot !== spec.slot || order.workshop_partner_id !== spec.workshopPartnerId || order.service !== spec.service) {
    if (order.service !== 'delivery' && order.workshop_partner_id) await freeSlot(q, order.workshop_partner_id, order.date, order.slot);
    if (spec.service !== 'delivery') await bookSlot(q, spec.workshopPartnerId!, spec.date, spec.slot);
  }
  const freeFitting = order.free_fitting && spec.service === 'partner';
  if (order.free_fitting && !freeFitting) await q.query("UPDATE promo_redemptions SET state = 'released' WHERE order_id = $1", [order.id]);
  await q.query(`UPDATE orders SET service = $2, date = $3, slot = $4, address = $5, lat = $6, lng = $7, extras = $8, workshop_partner_id = $9, pickup_fee_paise = $10, free_fitting = $11 WHERE id = $1`,
    [order.id, spec.service, spec.date, spec.slot, spec.address ? JSON.stringify(spec.address) : null, spec.place?.lat ?? null, spec.place?.lng ?? null, JSON.stringify(spec.extras), spec.workshopPartnerId, spec.pickupFeePaise, freeFitting]);
  await q.query("UPDATE modifications SET status = 'applied' WHERE id = $1", [modId]);
  await q.query("UPDATE payments SET status = 'expired' WHERE order_id = $1 AND status = 'created'", [order.id]);
  await recompute(q, order.id);
  await refreshBill(q, order.id);
  await orderEvent(q, order.id, 'modified', 'The order was changed.', actor);
  if (paid) {
    await dropPlan(q, order.id);
    await planFulfilment(q, order.id);
    await allocate(q, order.id, 'order changed');
    await refundExcess(q, order.id, 'Order changed', actor);
  }
}

/** A change that was never paid for gives its extra stock back. */
export async function expireModifications(run: typeof tx, batch = 100): Promise<number> {
  let n = 0;
  for (; n < batch; n++) {
    const done = await run(async (q) => {
      const m = await one(q, "SELECT * FROM modifications WHERE status = 'awaiting_payment' AND expires_at < now() ORDER BY expires_at FOR UPDATE SKIP LOCKED LIMIT 1");
      if (!m) return false;
      await releaseHeld(q, m.payload.held);
      await q.query("UPDATE modifications SET status = 'expired' WHERE id = $1", [m.id]);
      await orderEvent(q, m.order_id, 'modify_expired', 'The change was not paid for in time. The order is unchanged.');
      return true;
    });
    if (!done) break;
  }
  return n;
}

export const modificationMinutes = async (q: Db) => (await settings(q)).hold_minutes;