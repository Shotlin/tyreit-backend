// Platform-funded discount codes on tyres. The partner's price and payout do not change.
import { AppError } from '../contract/errors.ts';
import { one, type Db } from '../lib/db.ts';

export interface Coupon { code: string; discountPaise: number; itemsPaise: number; brandId: string | null }
type Line = { qty: number; unitPricePaise: number; brandId?: string };

export const eligiblePaise = (lines: Line[], brandId: string | null) => lines.reduce((n, l) => n + (!brandId || l.brandId === brandId ? l.unitPricePaise * l.qty : 0), 0);

/** What is left of an agreed discount when the lines change: it shrinks with them and never grows. */
export const discountFor = (c: Coupon, lines: Line[]) => {
  const now = eligiblePaise(lines, c.brandId);
  return c.itemsPaise ? Math.min(c.discountPaise, Math.floor((c.discountPaise * now) / c.itemsPaise), now) : 0;
};

/** Checks a code for these lines and this customer, and freezes what it is worth. */
export async function applyCoupon(q: Db, userId: string, raw: string, lines: Line[]): Promise<Coupon> {
  const code = raw.trim().toUpperCase();
  const c = await one(q, 'SELECT * FROM coupons WHERE code = $1 AND active AND starts_at <= now() AND (ends_at IS NULL OR ends_at > now())', [code]);
  if (!c) throw new AppError('VALIDATION', 'That code is not valid.');
  if (c.max_redemptions !== null && c.used >= c.max_redemptions) throw new AppError('VALIDATION', 'That code has been used up.');
  const mine = (await one(q, "SELECT count(*)::int AS n FROM coupon_redemptions WHERE user_id = $1 AND code = $2 AND state = 'held'", [userId, code]))!.n;
  if (mine >= c.per_customer) throw new AppError('VALIDATION', 'You have already used that code.');
  const eligible = eligiblePaise(lines, c.brand_id);
  if (!eligible) throw new AppError('VALIDATION', 'That code does not apply to these items.');
  if (eligible < c.min_items_paise) throw new AppError('VALIDATION', `That code needs items worth at least ₹${(c.min_items_paise / 100).toLocaleString('en-IN')}.`);
  let discount = c.kind === 'percent' ? Math.floor((eligible * c.value) / 10_000) : c.value;
  if (c.max_discount_paise !== null) discount = Math.min(discount, c.max_discount_paise);
  return { code, discountPaise: Math.min(discount, eligible), itemsPaise: eligible, brandId: c.brand_id };
}

/** Counts the use when the order is placed. The conditional update stops the last use being taken twice. */
export async function claimCoupon(q: Db, userId: string, orderId: string, c: Coupon) {
  const got = await q.query('UPDATE coupons SET used = used + 1 WHERE code = $1 AND active AND (max_redemptions IS NULL OR used < max_redemptions) AND (ends_at IS NULL OR ends_at > now()) RETURNING per_customer', [c.code]);
  if (!got.rowCount) throw new AppError('QUOTE_EXPIRED', 'That code is no longer available. Ask for a new quote.');
  const mine = (await one(q, "SELECT count(*)::int AS n FROM coupon_redemptions WHERE user_id = $1 AND code = $2 AND state = 'held'", [userId, c.code]))!.n;
  if (mine >= got.rows[0]!.per_customer) throw new AppError('QUOTE_EXPIRED', 'That code is already in use on another order. Ask for a new quote.');
  await q.query('INSERT INTO coupon_redemptions (order_id, code, user_id, discount_paise) VALUES ($1,$2,$3,$4)', [orderId, c.code, userId, c.discountPaise]);
}

export async function releaseCoupon(q: Db, orderId: string) {
  const r = await one(q, "UPDATE coupon_redemptions SET state = 'released' WHERE order_id = $1 AND state = 'held' RETURNING code", [orderId]);
  if (r) await q.query('UPDATE coupons SET used = greatest(used - 1, 0) WHERE code = $1', [r.code]);
}

/** A late payment revives an expired order at its agreed price, discount included. */
export async function retakeCoupon(q: Db, orderId: string) {
  const r = await one(q, "UPDATE coupon_redemptions SET state = 'held' WHERE order_id = $1 AND state = 'released' RETURNING code", [orderId]);
  if (r) await q.query('UPDATE coupons SET used = used + 1 WHERE code = $1', [r.code]);
}
