// The bill, the double-entry ledger, refunds and payouts. All amounts are integer paise.
import { AppError } from '../contract/errors.ts';
import { one, rows, type Db } from '../lib/db.ts';
import { uuid } from '../lib/ids.ts';
import { enqueue, orderEvent, type Actor, SYSTEM } from '../lib/records.ts';
import { settings } from '../lib/settings.ts';
import { discountFor, type Coupon } from './coupons.ts';

export interface BillLine { qty: number; unitPricePaise: number; mrpPaise: number; unitFittingPaise: number; type: string; brandId?: string }
export interface ExtraCharge { code: string; name: string; perTyre: boolean; pricePaise: number }
export interface Bill { itemsPaise: number; mrpPaise: number; discountPaise: number; fittingPaise: number; fittingFree: boolean; extrasPaise: number; serviceFeePaise: number; totalPaise: number; couponPaise?: number }

/** The one place a total is worked out: quotes, cancellations, changes and reassignments all use it. */
export function billFor(lines: BillLine[], extras: ExtraCharge[], serviceFeePaise: number, freeFitting: boolean, coupon?: Coupon | null): Bill {
  const items = lines.reduce((n, l) => n + l.unitPricePaise * l.qty, 0);
  const mrp = lines.reduce((n, l) => n + l.mrpPaise * l.qty, 0);
  const tyres = lines.reduce((n, l) => n + (l.type === 'tyre' ? l.qty : 0), 0);
  const fitting = freeFitting ? 0 : lines.reduce((n, l) => n + l.unitFittingPaise * l.qty, 0);
  const extrasPaise = lines.length ? extras.reduce((n, x) => n + x.pricePaise * (x.perTyre ? tyres : 1), 0) : 0;
  const fee = lines.length ? serviceFeePaise : 0;
  const off = coupon ? discountFor(coupon, lines) : 0;
  return { itemsPaise: items, mrpPaise: mrp, discountPaise: mrp - items, fittingPaise: fitting, fittingFree: freeFitting, extrasPaise, serviceFeePaise: fee, totalPaise: items + fitting + extrasPaise + fee - off, ...(off ? { couponPaise: off } : {}) };
}

/** Lines and parts that still count (cancelled parts drop out of the bill and the allocation). */
export async function liveOrder(q: Db, orderId: string) {
  const order = (await one(q, 'SELECT * FROM orders WHERE id = $1', [orderId]))!;
  const parts = await rows(q, 'SELECT * FROM order_parts WHERE order_id = $1 ORDER BY id', [orderId]);
  const live = parts.filter((p) => p.status !== 'cancelled');
  const lines = (await rows(q, 'SELECT * FROM order_lines WHERE order_id = $1 ORDER BY id', [orderId])).filter((l) => live.some((p) => p.id === l.part_id));
  return { order, parts, live, lines };
}
export const billLines = (lines: any[]): BillLine[] => lines.map((l) => ({ qty: l.qty, unitPricePaise: l.unit_price_paise, mrpPaise: l.mrp_paise, unitFittingPaise: l.unit_fitting_paise, type: l.type, brandId: l.brand_id }));

/** Recomputes the bill from what is still ordered, including approved workshop work. */
export async function refreshBill(q: Db, orderId: string): Promise<Bill> {
  const { order, live, lines } = await liveOrder(q, orderId);
  const fee = order.service === 'delivery' ? live.reduce((n, p) => n + p.fee_paise, 0) : order.pickup_fee_paise;
  const bill = billFor(billLines(lines), order.extras, fee, order.free_fitting, order.coupon);
  const added = (await one(q, "SELECT coalesce(sum(l.price_paise * l.qty), 0)::bigint AS n FROM job_lines l JOIN jobs j ON j.id = l.job_id WHERE j.order_id = $1 AND l.approval = 'approved' AND j.status <> 'cancelled'", [orderId]))!.n;
  if (added && lines.length) { bill.extrasPaise += Number(added); bill.totalPaise += Number(added); }
  const itemsOfParts = new Map<string, number>();
  const netOfParts = new Map<string, number>();
  for (const l of lines) {
    itemsOfParts.set(l.part_id, (itemsOfParts.get(l.part_id) ?? 0) + l.unit_price_paise * l.qty);
    netOfParts.set(l.part_id, (netOfParts.get(l.part_id) ?? 0) + l.unit_net_paise * l.qty);
  }
  for (const p of live) await q.query('UPDATE order_parts SET items_paise = $2, net_paise = $3 WHERE id = $1', [p.id, itemsOfParts.get(p.id) ?? 0, netOfParts.get(p.id) ?? 0]);
  await q.query('UPDATE orders SET bill = $2, total_paise = $3 WHERE id = $1', [orderId, JSON.stringify(bill), bill.totalPaise]);
  return bill;
}

// ---------------------------------------------------------------- ledger
export interface Posting { account: string; partnerId?: string | null; /** positive = debit */ amount: number }

export async function post(q: Db, orderId: string | null, memo: string, postings: Posting[]): Promise<void> {
  const real = postings.filter((p) => p.amount !== 0);
  if (!real.length) return;
  if (real.reduce((n, p) => n + p.amount, 0) !== 0) throw new Error(`Unbalanced journal: ${memo}`);
  const journal = uuid();
  await q.query(`INSERT INTO ledger_entries (id, journal_id, account, partner_id, debit_paise, credit_paise, order_id, memo)
    SELECT id, $1, account, partner, debit, credit, $2, $3 FROM unnest($4::uuid[], $5::text[], $6::uuid[], $7::bigint[], $8::bigint[]) AS t(id, account, partner, debit, credit)`,
    [journal, orderId, memo, real.map(() => uuid()), real.map((p) => p.account), real.map((p) => p.partnerId ?? null), real.map((p) => Math.max(p.amount, 0)), real.map((p) => Math.max(-p.amount, 0))]);
}

/**
 * Moves money from "customer balance" to whoever it now belongs to. It posts only the difference between
 * what the order says today and what was booked before, so it is safe after any change.
 */
export async function allocate(q: Db, orderId: string, memo: string): Promise<void> {
  const { order, live, lines } = await liveOrder(q, orderId);
  if (!order.paid_paise) return;
  const want = new Map<string, number>(); // "account|partner" -> credit balance
  const add = (account: string, partner: string | null, amount: number) => want.set(`${account}|${partner ?? ''}`, (want.get(`${account}|${partner ?? ''}`) ?? 0) + amount);
  for (const p of live) {
    add('supplier_payable', p.partner_id, p.net_paise);
    add('platform_commission', null, p.items_paise - p.net_paise);
  }
  if (lines.length) {
    add('delivery_income', null, order.bill.serviceFeePaise);
    add('service_income', null, order.bill.fittingPaise + order.bill.extrasPaise);
    add('marketing_expense', null, -(order.bill.couponPaise ?? 0)); // the platform pays for its own discounts
  }
  const have = await rows(q, `SELECT account, partner_id, sum(credit_paise - debit_paise)::bigint AS balance FROM ledger_entries
    WHERE order_id = $1 AND account IN ('supplier_payable','platform_commission','delivery_income','service_income','marketing_expense') AND memo NOT LIKE 'payout%' AND memo NOT LIKE 'exchange%' AND memo NOT LIKE 'adjustment%' GROUP BY account, partner_id`, [orderId]);
  for (const h of have) add(h.account, h.partner_id, -Number(h.balance));
  const postings: Posting[] = [];
  for (const [key, delta] of want) {
    const [account, partner] = key.split('|');
    if (delta) postings.push({ account: account!, partnerId: partner || null, amount: -delta });
  }
  postings.push({ account: 'customer_balance', amount: -postings.reduce((n, p) => n + p.amount, 0) });
  await post(q, orderId, memo, postings);
}

// ---------------------------------------------------------------- refunds
export async function refundableFor(q: Db, orderId: string): Promise<number> {
  const o = (await one(q, 'SELECT paid_paise FROM orders WHERE id = $1', [orderId]))!;
  const r = (await one(q, "SELECT coalesce(sum(amount_paise), 0)::bigint AS n FROM refunds WHERE order_id = $1 AND status NOT IN ('failed','rejected')", [orderId]))!;
  return o.paid_paise - Number(r.n);
}

export async function requestRefund(q: Db, orderId: string, amountPaise: number, reason: string, opts: { partId?: string; actor?: Actor; needsApproval?: boolean; manual?: boolean } = {}) {
  if (amountPaise <= 0) return null;
  const available = await refundableFor(q, orderId);
  if (amountPaise > available) throw new AppError('VALIDATION', 'That is more than is left to refund.', { availablePaise: available });
  const payment = await one(q, "SELECT id FROM payments WHERE order_id = $1 AND status = 'paid' ORDER BY paid_at DESC LIMIT 1", [orderId]);
  const id = uuid();
  const status = opts.needsApproval ? 'awaiting_approval' : 'processing';
  await q.query('INSERT INTO refunds (id, order_id, payment_id, part_id, amount_paise, reason, status, requested_by, manual) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)', [
    id, orderId, payment?.id ?? null, opts.partId ?? null, amountPaise, reason, status, opts.actor?.id ?? null, opts.manual ?? false,
  ]);
  await q.query("UPDATE orders SET payment_status = 'refund_pending' WHERE id = $1", [orderId]);
  if (status === 'processing') await enqueue(q, 'refund', { refundId: id });
  return id;
}

/** After cancelling or changing an order: give back whatever was paid beyond the new total. */
/** Workshop work the customer approved and has not yet paid for. */
export async function extrasOwed(q: Db, orderId: string): Promise<number> {
  const r = (await one(q, `SELECT (SELECT coalesce(sum(l.price_paise * l.qty), 0) FROM job_lines l JOIN jobs j ON j.id = l.job_id WHERE j.order_id = $1 AND l.approval = 'approved' AND j.status <> 'cancelled')::bigint AS approved,
    (SELECT coalesce(sum(amount_paise), 0) FROM payments WHERE order_id = $1 AND extras AND status = 'paid')::bigint AS paid`, [orderId]))!;
  return Math.max(Number(r.approved) - Number(r.paid), 0);
}

export async function refundExcess(q: Db, orderId: string, reason: string, actor: Actor = SYSTEM) {
  const o = (await one(q, 'SELECT total_paise FROM orders WHERE id = $1', [orderId]))!;
  const live = (await one(q, "SELECT count(*)::int AS n FROM order_parts WHERE order_id = $1 AND status <> 'cancelled'", [orderId]))!.n;
  // Extras not paid yet are asked for separately, so they are never held back from a refund as well.
  const keep = live ? o.total_paise - (await extrasOwed(q, orderId)) : 0;
  const excess = (await refundableFor(q, orderId)) - keep;
  if (excess > 0) {
    await requestRefund(q, orderId, excess, reason, { actor });
    await orderEvent(q, orderId, 'refund_started', `Refund of ₹${(excess / 100).toLocaleString('en-IN')} started.`, actor);
  }
}

export async function completeRefund(q: Db, refundId: string, providerRef: string) {
  const r = await one(q, "UPDATE refunds SET status = 'processed', provider_ref = $2, processed_at = now() WHERE id = $1 AND status = 'processing' RETURNING *", [refundId, providerRef]);
  if (!r) return;
  await post(q, r.order_id, 'refund paid', [{ account: 'customer_balance', amount: r.amount_paise }, { account: 'gateway_clearing', amount: -r.amount_paise }]);
  const o = await one(q, 'UPDATE orders SET refunded_paise = refunded_paise + $2 WHERE id = $1 RETURNING paid_paise, refunded_paise', [r.order_id, r.amount_paise]);
  const waiting = await one(q, "SELECT 1 FROM refunds WHERE order_id = $1 AND status IN ('processing','awaiting_approval')", [r.order_id]);
  if (!waiting) await q.query('UPDATE orders SET payment_status = $2 WHERE id = $1', [r.order_id, o.refunded_paise >= o.paid_paise ? 'refunded' : 'part_refunded']);
  await orderEvent(q, r.order_id, 'refund_processed', 'The refund has been sent to your payment method.');
}

/** A payout is owed to the partner only once their part has reached the customer. */
export async function createSettlement(q: Db, part: { id: string; order_id: string; partner_id: string; net_paise: number }) {
  await q.query('INSERT INTO settlements (id, part_id, order_id, partner_id, net_paise) VALUES ($1,$2,$3,$4,$5) ON CONFLICT (part_id) DO NOTHING', [uuid(), part.id, part.order_id, part.partner_id, part.net_paise]);
}

export const refundLimit = async (q: Db) => (await settings(q)).refund_approval_limit_paise;
