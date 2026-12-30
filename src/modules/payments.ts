// Money is marked received only by a signed provider event, never by what the app reports.
import { config, devProviders } from '../config.ts';
import { AppError } from '../contract/errors.ts';
import { db, one, rows, tx, type Db } from '../lib/db.ts';
import { found, me, uuidParam, type Handlers } from '../lib/http.ts';
import { code, uuid } from '../lib/ids.ts';
import { audit, notify, orderEvent, partnerEvent, raise, SYSTEM } from '../lib/records.ts';
import { plusMinutes } from '../lib/time.ts';
import { provider, sign, type ProviderEvent } from '../providers/payment.ts';
import { applyModification } from './changes.ts';
import { planFulfilment, readyByFor } from './fulfilment.ts';
import { retakeCoupon } from './coupons.ts';
import { lockOrder, recompute, setPart } from './lifecycle.ts';
import { allocate, post, requestRefund } from './money.ts';
import { dueFor } from './orderview.ts';
import { touchStock } from './pricing.ts';
import { bookSlot, freeSlot, nextSlot, slotList, slotStart } from './serviceability.ts';

async function assertSlotStillMakesSense(q: Db, order: any) {
  const partner = await one(q, 'SELECT p.* FROM partners p WHERE p.id = coalesce($1, (SELECT partner_id FROM order_parts WHERE order_id = $2 ORDER BY id LIMIT 1))', [order.workshop_partner_id, order.id]);
  const slot = (await slotList(q, partner, order.service, order.date)).find((s) => s.time === order.slot);
  // "full" is fine here: this order already holds its place.
  if (slot && !slot.available && slot.reason !== 'full') throw new AppError('SLOT_TOO_SOON', 'That time has passed the same-day buffer. Change the time, then pay.');
}

/** Payment landed too late for the chosen time: move to the next open one and say so. */
async function keepBuffer(q: Db, order: any, paidAt: Date) {
  if (order.slot === 'asap') return;
  const buffer = 30 * 60_000;
  const [, end] = String(order.slot).split('-');
  const last = end ? slotStart(order.date, end) : slotStart(order.date, order.slot);
  const needed = paidAt.getTime() + buffer;
  if (end ? last.getTime() > needed : last.getTime() >= needed) return;
  const partner = await one(q, 'SELECT p.* FROM partners p WHERE p.id = coalesce($1, (SELECT partner_id FROM order_parts WHERE order_id = $2 ORDER BY id LIMIT 1))', [order.workshop_partner_id, order.id]);
  const next = await nextSlot(q, partner, order.service, order.date, paidAt);
  if (!next) return raise(q, 'missed_appointment', 'No open time after payment.', order.id);
  if (order.service !== 'delivery') {
    await freeSlot(q, partner.id, order.date, order.slot);
    await bookSlot(q, partner.id, next.date, next.slot);
  }
  await q.query('UPDATE orders SET date = $2, slot = $3 WHERE id = $1', [order.id, next.date, next.slot]);
  Object.assign(order, next);
  await orderEvent(q, order.id, 'rescheduled', `Payment came after the cut-off, so your time moved to ${next.date} ${next.slot}.`);
  await notify(q, order.user_id, 'rescheduled', `Order ${order.number} moved to ${next.date} ${next.slot}.`);
}

/** The hold had lapsed: take the stock again if it is still there. */
async function retake(q: Db, order: any): Promise<boolean> {
  await q.query('SAVEPOINT retake');
  const lines = await rows(q, 'SELECT offer_id, sum(qty)::int AS qty FROM order_lines WHERE order_id = $1 GROUP BY offer_id ORDER BY offer_id', [order.id]);
  for (const l of lines) {
    const got = await q.query("UPDATE offers SET reserved = reserved + $2 WHERE id = $1 AND status = 'active' AND on_hand - reserved >= $2", [l.offer_id, l.qty]);
    if (!got.rowCount) {
      await q.query('ROLLBACK TO SAVEPOINT retake');
      return false;
    }
  }
  if (order.service !== 'delivery') {
    try { await bookSlot(q, order.workshop_partner_id, order.date, order.slot); } catch (e) {
      if (!(e instanceof AppError)) throw e;
      await q.query('ROLLBACK TO SAVEPOINT retake');
      return false;
    }
  }
  await retakeCoupon(q, order.id);
  if (order.free_fitting) await q.query("UPDATE promo_redemptions SET state = 'held' WHERE order_id = $1 AND NOT EXISTS (SELECT 1 FROM promo_redemptions r WHERE r.user_id = $2 AND r.state <> 'released')", [order.id, order.user_id]);
  await q.query("UPDATE order_parts SET status = 'reserved' WHERE order_id = $1", [order.id]);
  await q.query("UPDATE orders SET status = 'awaiting_payment' WHERE id = $1", [order.id]);
  await touchStock(q, lines.map((l) => l.offer_id));
  return true;
}

async function confirmOrder(q: Db, order: any) {
  const paidAt = new Date();
  await keepBuffer(q, order, paidAt);
  const parts = await rows(q, "SELECT p.*, s.sla_minutes FROM order_parts p JOIN partners s ON s.id = p.partner_id WHERE p.order_id = $1 AND p.status = 'reserved' ORDER BY p.id", [order.id]);
  const readyBy = await readyByFor(q, order.date, order.slot, paidAt);
  for (const p of parts) {
    await setPart(q, p, 'placed', SYSTEM);
    // A brand on pause: the order is taken, but a person decides whether this partner gets it.
    const held = !!(await one(q, `SELECT 1 FROM order_lines l JOIN brand_assignments a ON a.brand_id = l.brand_id AND a.partner_id = l.partner_id AND a.city = $2
      AND a.to_at IS NULL AND a.paused WHERE l.part_id = $1`, [p.id, order.city]));
    await q.query('UPDATE order_parts SET accept_by = $2, ready_by = $3, held = $4 WHERE id = $1', [p.id, plusMinutes(paidAt, p.sla_minutes), readyBy, held]);
    if (held) await raise(q, 'no_partner', 'Routing is paused for this brand. Release the part to the partner, or move it.', order.id, p.id);
    else await partnerEvent(q, p.partner_id, 'new_order', `New paid order ${order.number}. Accept it.`, { partId: p.id, orderNumber: order.number });
  }
  await q.query('UPDATE orders SET promised_at = $2 WHERE id = $1', [order.id, readyBy]);
  await q.query("UPDATE promo_redemptions SET state = 'used' WHERE order_id = $1 AND state = 'held'", [order.id]);
  await q.query('DELETE FROM cart_items WHERE user_id = $1 AND product_id IN (SELECT product_id FROM order_lines WHERE order_id = $2)', [order.user_id, order.id]);
  await recompute(q, order.id);
  await planFulfilment(q, order.id);
  await orderEvent(q, order.id, 'paid', 'Payment received. Your order is confirmed.');
  await notify(q, order.user_id, 'order_paid', `Order ${order.number} is confirmed.`);
}

export async function applyPaymentEvent(e: ProviderEvent): Promise<void> {
  await tx(async (q) => {
    const fresh = await q.query('INSERT INTO payment_events (id, provider_order_id, type, payload) VALUES ($1,$2,$3,$4) ON CONFLICT (id) DO NOTHING', [e.id, e.providerOrderId, e.type, JSON.stringify(e)]);
    if (!fresh.rowCount) return; // a repeat delivery changes nothing
    const ref = await one(q, 'SELECT id, order_id FROM payments WHERE provider_order_id = $1', [e.providerOrderId]);
    if (!ref) return raise(q, 'payment_mismatch', `Event ${e.id} names an unknown provider order ${e.providerOrderId}.`);
    const order = await lockOrder(q, ref.order_id);
    const payment = (await one(q, 'SELECT * FROM payments WHERE id = $1', [ref.id]))!;
    if (payment.status === 'paid') return;
    if (e.type === 'failed') {
      await q.query("UPDATE payments SET status = 'failed' WHERE id = $1", [payment.id]);
      if (!order.paid_paise) await q.query("UPDATE orders SET payment_status = 'failed' WHERE id = $1", [order.id]);
      await orderEvent(q, order.id, 'payment_failed', 'The payment did not go through. You can try again while your tyres are held.');
      return;
    }
    if (e.amountPaise !== payment.amount_paise || e.currency !== 'INR') {
      return raise(q, 'payment_mismatch', `Expected ${payment.amount_paise} paise, provider reports ${e.amountPaise} ${e.currency}.`, order.id);
    }
    await q.query("UPDATE payments SET status = 'paid', provider_payment_id = $2, paid_at = now() WHERE id = $1", [payment.id, e.providerPaymentId]);
    await post(q, order.id, 'payment received', [{ account: 'gateway_clearing', amount: e.amountPaise }, { account: 'customer_balance', amount: -e.amountPaise }]);
    await q.query("UPDATE orders SET paid_paise = paid_paise + $2, payment_status = 'paid' WHERE id = $1", [order.id, e.amountPaise]);
    order.paid_paise += e.amountPaise;

    const giveBack = async (why: string) => {
      await raise(q, 'late_payment', why, order.id);
      await requestRefund(q, order.id, e.amountPaise, why);
      await orderEvent(q, order.id, 'refund_started', 'Your payment arrived but we could not use it, so it is being refunded in full.');
    };

    if (payment.modification_id) {
      const mod = (await one(q, 'SELECT * FROM modifications WHERE id = $1', [payment.modification_id]))!;
      if (mod.status !== 'awaiting_payment') return giveBack('The change had already expired.');
      return applyModification(q, order, mod.id, mod.payload);
    }
    if (payment.change_request_id) {
      // The price difference of a size exchange: money in, shared between the partner and the platform.
      const c = (await one(q, 'SELECT c.*, l.partner_id, l.unit_net_paise, l.unit_price_paise, l.qty FROM change_requests c JOIN order_lines l ON l.id = c.line_id WHERE c.id = $1', [payment.change_request_id]))!;
      const next = await one(q, 'SELECT o.net_paise FROM listings x JOIN offers o ON o.id = x.offer_id WHERE x.product_id = $1 AND x.city = $2', [c.new_product_id, order.city]);
      const netDiff = Math.min(Math.max(((next?.net_paise ?? c.unit_net_paise) - c.unit_net_paise) * c.qty, 0), e.amountPaise);
      await post(q, order.id, 'exchange difference', [
        { account: 'customer_balance', amount: e.amountPaise },
        { account: 'supplier_payable', partnerId: c.partner_id, amount: -netDiff },
        { account: 'platform_commission', amount: -(e.amountPaise - netDiff) },
      ]);
      return orderEvent(q, order.id, 'difference_paid', 'The price difference for your exchange is paid.');
    }
    if (order.status === 'expired' || order.status === 'cancelled') {
      const revived = order.status === 'expired' && (await retake(q, order));
      if (!revived) return giveBack('The order was no longer open.');
      order.status = 'awaiting_payment';
    }
    if (order.status !== 'awaiting_payment') return giveBack('The order had already been paid.');
    if (order.paid_paise - order.refunded_paise < order.total_paise) return raise(q, 'payment_mismatch', 'Paid less than the order total.', order.id);
    await confirmOrder(q, order);
    await allocate(q, order.id, 'sale');
  });
}

export const paymentHandlers: Handlers = {
  async payStart(c) {
    const userId = me(c).id;
    const orderId = uuidParam(c);
    const due = await tx(async (q) => {
      const order = await lockOrder(q, orderId);
      if (order.user_id !== userId) throw new AppError('NOT_FOUND');
      if (order.status === 'awaiting_confirmation') throw new AppError('STOCK_CONFIRMATION_PENDING');
      if (order.status === 'expired') throw new AppError('HOLD_EXPIRED');
      if (order.status === 'awaiting_payment') {
        if (order.hold_expires_at && order.hold_expires_at < new Date()) throw new AppError('HOLD_EXPIRED');
        await assertSlotStillMakesSense(q, order);
      }
      const d = await dueFor(q, order);
      if (d.amount <= 0) throw new AppError('INVALID_STATE', 'Nothing is due on this order.');
      return { ...d, expiresAt: order.hold_expires_at as Date | null };
    });
    const modificationId = due.purpose === 'modification' ? due.ref : null;
    const changeId = due.purpose === 'exchange' ? due.ref : null;
    const view = (p: any) => ({ paymentId: p.id, provider: p.provider, providerOrderId: p.provider_order_id, amountPaise: p.amount_paise, currency: 'INR', publicKey: provider().publicKey, expiresAt: due.expiresAt?.toISOString() ?? null });
    const open = await one(db, "SELECT * FROM payments WHERE order_id = $1 AND status = 'created' AND amount_paise = $2 AND modification_id IS NOT DISTINCT FROM $3 AND change_request_id IS NOT DISTINCT FROM $4", [orderId, due.amount, modificationId, changeId]);
    if (open) return view(open);
    const id = uuid();
    // The provider is called outside any database transaction, so a slow network never holds locks.
    const created = await provider().createOrder({ amountPaise: due.amount, receipt: id }).catch(() => { throw new AppError('PAYMENT_PROVIDER'); });
    const row = await one(db, 'INSERT INTO payments (id, order_id, user_id, modification_id, change_request_id, provider, provider_order_id, method, amount_paise) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING *',
      [id, orderId, userId, modificationId, changeId, provider().name, created.providerOrderId, c.body.method, due.amount]);
    await db.query("UPDATE orders SET payment_status = 'pending' WHERE id = $1 AND payment_status IN ('none','failed')", [orderId]);
    return view(row);
  },
  async payStatus(c) {
    const o = found(await one(db, 'SELECT * FROM orders WHERE id = $1 AND user_id = $2', [uuidParam(c), me(c).id]));
    return { paymentStatus: o.payment_status, orderStatus: o.status, duePaise: (await dueFor(db, o)).amount };
  },
  async paymentWebhook(c) {
    const e = provider().readWebhook(c.req.rawBody ?? Buffer.alloc(0), c.req.headers['x-payment-signature'] as string | undefined);
    await applyPaymentEvent(e);
    return { ok: true };
  },
  async devPay(c) {
    if (!devProviders.payment || config.production) throw new AppError('NOT_FOUND');
    const p = found(await one(db, 'SELECT * FROM payments WHERE provider_order_id = $1', [String(c.params.providerOrderId)]));
    const event: ProviderEvent = { id: code('evt_', 20), type: c.body.outcome === 'success' ? 'paid' : 'failed', providerOrderId: p.provider_order_id, providerPaymentId: code('pay_sim_', 14), amountPaise: p.amount_paise, currency: 'INR' };
    const raw = Buffer.from(JSON.stringify(event));
    await applyPaymentEvent(provider().readWebhook(raw, sign(raw))); // same checks as a real event
    await audit(db, SYSTEM, 'dev.payment', 'payment', p.id, { outcome: c.body.outcome });
    return { ok: true };
  },
};