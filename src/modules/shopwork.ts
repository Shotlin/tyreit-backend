// Vendor app stage 3: helpers, walk-in sales, barcodes and "I have only some of them".
import { cacheSet } from '../lib/cache.ts';
import { ACCESS_SECONDS } from '../lib/auth.ts';
import { AppError } from '../contract/errors.ts';
import { db, one, rows, tx, type Db } from '../lib/db.ts';
import { actor, found, me, partnerId, uuidParam, type Ctx, type Handlers } from '../lib/http.ts';
import { uuid } from '../lib/ids.ts';
import { audit, notify, orderEvent, raise } from '../lib/records.ts';
import { istDay } from '../lib/time.ts';
import { setPart } from './lifecycle.ts';
import { refreshBill } from './money.ts';
import { recordMiss } from './growth.ts';
import { act, afterStock, stockItem } from './partner.ts';
import { touchStock } from './pricing.ts';

const MAX_HELPERS = 10;
const UNDO_HOURS = 24;

// ---------------------------------------------------------------- helpers
const HELPER_SQL = `SELECT u.id, u.name, u.phone, u.role, u.created_at, (SELECT max(s.created_at) FROM sessions s WHERE s.user_id = u.id) AS last_sign_in
  FROM users u WHERE u.partner_id = $1 AND u.audience = 'partner' AND u.deleted_at IS NULL`;
const helperView = (u: any, you: string) => ({ id: u.id, name: u.name, phone: u.phone, role: u.role, you: u.id === you, addedAt: u.created_at.toISOString(), lastSignInAt: u.last_sign_in?.toISOString() ?? null });

// ---------------------------------------------------------------- walk-in sales
interface SaleItem { offerId: string; qty: number }

async function move(q: Db, partner: string, user: string, offer: any, key: string, delta: number) {
  await q.query("INSERT INTO stock_moves (id, partner_id, offer_id, user_id, key, delta, damaged_delta, reason, note, on_hand_after) VALUES ($1,$2,$3,$4,$5,$6,0,'counter_sale',NULL,$7)",
    [uuid(), partner, offer.id, user, key, delta, offer.on_hand]);
}

async function saleViews(partner: string, list: any[]) {
  const ids = list.flatMap((s) => s.items.map((i: SaleItem) => i.offerId));
  const offers = new Map((await rows(db, 'SELECT o.id, o.on_hand, o.reserved, p.sku, p.name, p.size_label, b.name AS brand FROM offers o JOIN products p ON p.id = o.product_id JOIN brands b ON b.id = p.brand_id WHERE o.id = ANY($1) AND o.partner_id = $2', [ids, partner])).map((o) => [o.id, o]));
  const names = new Map((await rows(db, 'SELECT id, name FROM users WHERE id = ANY($1)', [list.map((s) => s.user_id)])).map((u) => [u.id, u.name]));
  return list.map((s) => ({
    id: s.id, at: s.created_at.toISOString(), by: names.get(s.user_id) ?? null, note: s.note,
    items: (s.items as SaleItem[]).map((i) => {
      const o = offers.get(i.offerId)!;
      return { offerId: i.offerId, sku: o.sku, name: `${o.brand} ${o.name}`, size: o.size_label, qty: i.qty, onHand: o.on_hand };
    }),
    undone: !!s.undone_at, canUndo: !s.undone_at && Date.now() - s.created_at.getTime() < UNDO_HOURS * 3600_000,
    shortForOrders: (s.items as SaleItem[]).some((i) => offers.get(i.offerId)!.on_hand < offers.get(i.offerId)!.reserved),
  }));
}
const saleView = async (partner: string, id: string) => (await saleViews(partner, await rows(db, 'SELECT * FROM counter_sales WHERE id = $1 AND partner_id = $2', [id, partner])))[0]!;

/** The sale's items in one order, so the same sale always compares equal and locks are taken in one order. */
function merged(items: SaleItem[]): SaleItem[] {
  const total = new Map<string, number>();
  for (const i of items) total.set(i.offerId.toLowerCase(), (total.get(i.offerId.toLowerCase()) ?? 0) + i.qty);
  return [...total].sort(([a], [b]) => a.localeCompare(b)).map(([offerId, qty]) => ({ offerId, qty }));
}
const signature = (items: SaleItem[]) => items.map((i) => `${i.offerId}:${i.qty}`).join();

// ---------------------------------------------------------------- barcodes
function barcode(c: Ctx): string {
  const code = c.params.code ?? '';
  if (!/^[0-9A-Za-z._-]{4,64}$/.test(code)) throw new AppError('VALIDATION', 'That does not look like a barcode.');
  return code;
}

export const shopworkHandlers: Handlers = {
  async pHelpers(c) {
    const list = await rows(db, `${HELPER_SQL} ORDER BY u.role, u.created_at`, [partnerId(c)]);
    return { items: list.map((u) => helperView(u, me(c).id)) };
  },
  async pHelperAdd(c) {
    const partner = partnerId(c);
    const { name, phone } = c.body;
    const id = uuid();
    await tx(async (q) => {
      await q.query('SELECT 1 FROM partners WHERE id = $1 FOR UPDATE', [partner]);
      const taken = await one(q, "SELECT partner_id FROM users WHERE phone = $1 AND audience = 'partner' AND deleted_at IS NULL", [phone]);
      if (taken) throw new AppError('CONFLICT', taken.partner_id === partner ? 'This number can already sign in to your shop.' : 'This number already signs in to another shop.');
      const { n } = (await one(q, "SELECT count(*)::int AS n FROM users WHERE partner_id = $1 AND role = 'helper' AND deleted_at IS NULL", [partner]))!;
      if (n >= MAX_HELPERS) throw new AppError('INVALID_STATE', `A shop can have ${MAX_HELPERS} helpers. Remove one first.`);
      await q.query("INSERT INTO users (id, phone, audience, role, partner_id, name) VALUES ($1,$2,'partner','helper',$3,$4)", [id, phone, partner, name]);
      await audit(q, actor(c), 'partner.helper_added', 'partner', partner, { userId: id, name });
    });
    return helperView((await one(db, `${HELPER_SQL} AND u.id = $2`, [partner, id]))!, me(c).id);
  },
  async pHelperRemove(c) {
    const partner = partnerId(c);
    const id = uuidParam(c);
    const sessions = await tx(async (q) => {
      found(await one(q, "UPDATE users SET active = false, deleted_at = now() WHERE id = $1 AND partner_id = $2 AND role = 'helper' AND deleted_at IS NULL RETURNING id", [id, partner]));
      await q.query('DELETE FROM partner_devices WHERE user_id = $1', [id]);
      await audit(q, actor(c), 'partner.helper_removed', 'partner', partner, { userId: id });
      return rows(q, 'UPDATE sessions SET revoked_at = now() WHERE user_id = $1 AND revoked_at IS NULL RETURNING id', [id]);
    });
    await Promise.all(sessions.map((s) => cacheSet(`revoked:${s.id}`, '1', ACCESS_SECONDS)));
    return { ok: true };
  },

  async pCounterSale(c) {
    const partner = partnerId(c);
    const user = me(c).id;
    const key = String(c.req.headers['idempotency-key']);
    const items = merged(c.body.items);
    if (!items.length) throw new AppError('VALIDATION', 'Choose what was sold.');
    const id = await tx(async (q) => {
      const sale = await one(q, 'INSERT INTO counter_sales (id, partner_id, user_id, key, items, note) VALUES ($1,$2,$3,$4,$5,$6) ON CONFLICT (partner_id, key) DO NOTHING RETURNING id',
        [uuid(), partner, user, key, JSON.stringify(items), c.body.note || null]);
      if (!sale) {
        // Sent again after the two days that ordinary repeats are remembered.
        const before = (await one(q, 'SELECT id, items FROM counter_sales WHERE partner_id = $1 AND key = $2', [partner, key]))!;
        if (signature(before.items) !== signature(items)) throw new AppError('IDEMPOTENCY_MISMATCH');
        return before.id as string;
      }
      const have = new Map((await rows(q, 'SELECT id, on_hand FROM offers WHERE id = ANY($1) AND partner_id = $2 ORDER BY id FOR UPDATE', [items.map((i) => i.offerId), partner])).map((o) => [o.id, o.on_hand]));
      if (have.size !== items.length) throw new AppError('NOT_FOUND');
      const short = items.filter((i) => have.get(i.offerId)! < i.qty).map((i) => ({ offerId: i.offerId, onHand: have.get(i.offerId)! }));
      if (short.length) throw new AppError('CONFLICT', 'Your stock shows fewer than that. Correct the count first.', { items: short });
      for (const i of items) {
        const offer = (await one(q, 'UPDATE offers SET on_hand = on_hand - $2, stock_updated_at = now() WHERE id = $1 RETURNING *', [i.offerId, i.qty]))!;
        await move(q, partner, user, offer, `sale:${sale.id}:${i.offerId}`, -i.qty);
        await afterStock(q, offer, partner);
      }
      await audit(q, actor(c), 'stock.counter_sale', 'partner', partner, { saleId: sale.id, items });
      return sale.id as string;
    });
    return saleView(partner, id);
  },
  async pCounterSales(c) {
    const partner = partnerId(c);
    const list = await rows(db, "SELECT * FROM counter_sales WHERE partner_id = $1 AND (created_at AT TIME ZONE 'Asia/Kolkata')::date = $2 ORDER BY created_at DESC LIMIT 200", [partner, c.query.day ?? istDay()]);
    return { items: await saleViews(partner, list) };
  },
  async pCounterSaleUndo(c) {
    const partner = partnerId(c);
    const user = me(c).id;
    const id = uuidParam(c);
    await tx(async (q) => {
      const sale = found(await one(q, 'SELECT * FROM counter_sales WHERE id = $1 AND partner_id = $2 FOR UPDATE', [id, partner]));
      if (sale.undone_at) return;
      if (Date.now() - sale.created_at.getTime() > UNDO_HOURS * 3600_000) throw new AppError('INVALID_STATE', 'This sale is too old to undo. Correct the stock count instead.');
      for (const i of merged(sale.items)) {
        const offer = (await one(q, 'UPDATE offers SET on_hand = on_hand + $2, stock_updated_at = now() WHERE id = $1 RETURNING *', [i.offerId, i.qty]))!;
        await move(q, partner, user, offer, `undo:${id}:${i.offerId}`, i.qty);
        await afterStock(q, offer, partner);
      }
      await q.query('UPDATE counter_sales SET undone_at = now(), undone_by = $2 WHERE id = $1', [id, user]);
      await audit(q, actor(c), 'stock.counter_sale_undone', 'partner', partner, { saleId: id });
    });
    return saleView(partner, id);
  },

  async pBarcode(c) {
    const partner = partnerId(c);
    const row = found(await one(db, 'SELECT o.id FROM partner_barcodes b JOIN offers o ON o.product_id = b.product_id AND o.partner_id = b.partner_id WHERE b.partner_id = $1 AND b.code = $2', [partner, barcode(c)]));
    return stockItem(partner, row.id);
  },
  async pBarcodeSet(c) {
    const partner = partnerId(c);
    const code = barcode(c);
    const offer = found(await one(db, 'SELECT id, product_id FROM offers WHERE id = $1 AND partner_id = $2', [c.body.offerId, partner]));
    const { n } = (await one(db, 'SELECT count(*)::int AS n FROM partner_barcodes WHERE partner_id = $1', [partner]))!;
    if (n >= 5000) throw new AppError('INVALID_STATE', 'Too many barcodes are stored for this shop.');
    await db.query('INSERT INTO partner_barcodes (partner_id, code, product_id) VALUES ($1,$2,$3) ON CONFLICT (partner_id, code) DO UPDATE SET product_id = $3', [partner, code, offer.product_id]);
    return stockItem(partner, offer.id);
  },

  /**
   * The dealer keeps what they have. The rest becomes a rejected part of the same order, so the office moves or
   * cancels it with the tools it already has; a cancelled part is refunded, so nothing is paid for and not supplied.
   */
  pAcceptPartial: (c) => act(c, async (q, part, order) => {
    if (part.status !== 'placed' && part.status !== 'accepted') throw new AppError('INVALID_STATE', 'Only a new or accepted paid order can be split.');
    if (await one(q, "SELECT 1 FROM invoices WHERE part_id = $1 AND kind = 'tyre_invoice'", [part.id])) throw new AppError('INVALID_STATE', 'The bill is already attached. Call the office.');
    const lines = await rows(q, 'SELECT * FROM order_lines WHERE part_id = $1 ORDER BY id', [part.id]);
    const given = new Map<string, number>((c.body.lines as { lineId: string; have: number }[]).map((l) => [l.lineId, l.have]));
    if (given.size !== lines.length || c.body.lines.length !== lines.length || lines.some((l) => !given.has(l.id) || given.get(l.id)! > l.qty)) {
      throw new AppError('VALIDATION', 'Say for every item how many you have, no more than ordered.');
    }
    const total = lines.reduce((n, l) => n + l.qty, 0);
    const have = lines.reduce((n, l) => n + given.get(l.id)!, 0);
    if (have === 0) throw new AppError('VALIDATION', 'You have none of them: reject the order instead.');
    if (have === total) throw new AppError('VALIDATION', 'You have all of them: accept the order.');

    const rest = uuid();
    const why = c.body.reason || `Could supply ${have} of ${total}`;
    await q.query("INSERT INTO order_parts (id, order_id, partner_id, status, net_paise, items_paise, fee_paise, reject_reason, ready_by) VALUES ($1,$2,$3,'rejected',0,0,0,$4,$5)", [rest, order.id, part.partner_id, why, part.ready_by]);
    for (const l of lines) {
      const keep = given.get(l.id)!;
      const missing = l.qty - keep;
      if (!missing) continue;
      await recordMiss(q, part.partner_id, order.id, l.product_id, missing);
      if (!keep) await q.query('UPDATE order_lines SET part_id = $2 WHERE id = $1', [l.id, rest]);
      else {
        await q.query('UPDATE order_lines SET qty = $2 WHERE id = $1', [l.id, keep]);
        await q.query(`INSERT INTO order_lines (id, order_id, part_id, partner_id, product_id, offer_id, sku, name, brand_id, brand_name, size, segment, type, unit_fitting_paise, qty, unit_price_paise, mrp_paise, unit_net_paise, price_rule_id, warranty_months)
          SELECT $1, order_id, $2, partner_id, product_id, offer_id, sku, name, brand_id, brand_name, size, segment, type, unit_fitting_paise, $3, unit_price_paise, mrp_paise, unit_net_paise, price_rule_id, warranty_months FROM order_lines WHERE id = $4`,
          [uuid(), rest, missing, l.id]);
      }
      // The shelf holds less than the count said. What is missing stays promised until the office moves or cancels it.
      await q.query('UPDATE offers SET on_hand = greatest(least(on_hand, reserved - $2), 0), stock_updated_at = now() WHERE id = $1', [l.offer_id, missing]);
    }
    await touchStock(q, lines.map((l) => l.offer_id));
    await refreshBill(q, order.id);
    if (part.status === 'placed') await setPart(q, part, 'accepted', actor(c), `The service partner confirmed ${have} of your ${total} items.`);
    await q.query('UPDATE partners SET rejected_count = rejected_count + 1 WHERE id = $1', [part.partner_id]);
    await raise(q, 'partner_rejected', `${why}: ${total - have} still to be arranged.`, order.id, rest);
    await orderEvent(q, order.id, 'sourcing', `We are arranging the other ${total - have} for you.`, actor(c), { partId: rest });
    await notify(q, order.user_id, 'partly_confirmed', `Order ${order.number}: ${have} of ${total} items are confirmed. We are arranging the other ${total - have}; you can also cancel those for a refund.`);
    await audit(q, actor(c), 'part.partly_accepted', 'order_part', part.id, { have, of: total, restPartId: rest }, why);
  }),
};
