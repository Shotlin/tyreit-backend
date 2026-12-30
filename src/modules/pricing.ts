// The owner sets the price. Partners give a net price; rules turn it into the customer price, and the
// `listings` read model is refreshed in the same transaction so browsing never computes anything.
import { db, one, rows, type Db } from '../lib/db.ts';
import { enqueue } from '../lib/records.ts';
import { settings } from '../lib/settings.ts';

export interface Rule { id: string; scope: 'sku' | 'brand_band' | 'brand' | 'global'; brand_id: string | null; product_id: string | null; min_net_paise: number | null; max_net_paise: number | null; mode: 'percent' | 'fixed'; value: number }
export interface OfferForPrice { product_id: string; brand_id: string; net_paise: number; mrp_paise: number; override_paise: number | null; sell_at_mrp: boolean }

/** Charm pricing: rupees ending in 9, rounded to the nearest. */
export const charm = (paise: number) => (Math.max(1, Math.round((paise / 100 + 1) / 10)) * 10 - 1) * 100;

/** SKU rule, then brand price band, then brand default, then global. Newest wins inside a level. */
export function pickRule(rules: Rule[], o: OfferForPrice): Rule | undefined {
  const fits = (r: Rule) =>
    r.scope === 'sku' ? r.product_id === o.product_id
    : r.scope === 'brand_band' ? r.brand_id === o.brand_id && o.net_paise >= (r.min_net_paise ?? 0) && o.net_paise <= (r.max_net_paise ?? Number.MAX_SAFE_INTEGER)
    : r.scope === 'brand' ? r.brand_id === o.brand_id
    : true;
  for (const scope of ['sku', 'brand_band', 'brand', 'global'] as const) {
    const hit = rules.find((r) => r.scope === scope && fits(r)); // rules arrive newest first
    if (hit) return hit;
  }
  return undefined;
}

export function priceFor(rules: Rule[], o: OfferForPrice, minMargin: number): { price: number | null; ruleId: string | null; blocked: string | null } {
  if (o.override_paise !== null) {
    // An owner override may go below the margin floor (it is audited), never above MRP.
    return o.override_paise > o.mrp_paise ? { price: null, ruleId: null, blocked: 'Override is above MRP' } : { price: o.override_paise, ruleId: null, blocked: null };
  }
  let price: number;
  let ruleId: string | null = null;
  if (o.sell_at_mrp) price = o.mrp_paise;
  else {
    const rule = pickRule(rules, o);
    if (!rule) return { price: null, ruleId: null, blocked: 'No price rule covers this offer' };
    ruleId = rule.id;
    const marked = rule.mode === 'percent' ? o.net_paise + Math.round((o.net_paise * rule.value) / 10_000) : o.net_paise + rule.value;
    price = Math.min(charm(marked), o.mrp_paise); // never above the printed price
  }
  if (price - o.net_paise < minMargin) return { price: null, ruleId, blocked: 'Below the minimum margin' };
  return { price, ruleId, blocked: null };
}

export type PriceFilter = { brandId?: string; partnerId?: string; productIds?: string[] };
/** Up to `inline` products are repriced inside the request that changed them; more go to the worker, `batch` at a time. */
export const REPRICE = { inline: 1000, batch: 500 };

const productsAfter = async (q: Db, f: PriceFilter, after: string | null, limit: number): Promise<string[]> =>
  (await rows(q, `SELECT p.id FROM products p WHERE ($1::uuid IS NULL OR p.id > $1) AND ($2::text IS NULL OR p.brand_id = $2)
    AND ($3::uuid IS NULL OR EXISTS (SELECT 1 FROM offers o WHERE o.product_id = p.id AND o.partner_id = $3))
    AND ($4::uuid[] IS NULL OR p.id = ANY($4)) ORDER BY p.id LIMIT $5`, [after, f.brandId ?? null, f.partnerId ?? null, f.productIds ?? null, limit])).map((r) => r.id);

/**
 * For changes that can touch the whole catalogue. No request, statement or row lock ever waits on all of it.
 * Returns how many offers changed now, or how many were queued for the worker.
 */
export async function repriceMany(q: Db, f: PriceFilter): Promise<number> {
  const ids = await productsAfter(q, f, null, REPRICE.inline + 1);
  if (ids.length <= REPRICE.inline) return ids.length ? reprice(q, { productIds: ids }) : 0;
  await enqueue(q, 'reprice', { filter: f, after: null });
  return (await one(q, `SELECT count(*)::int AS n FROM offers o JOIN products p ON p.id = o.product_id
    WHERE ($1::text IS NULL OR p.brand_id = $1) AND ($2::uuid IS NULL OR o.partner_id = $2) AND ($3::uuid[] IS NULL OR p.id = ANY($3))`, [f.brandId ?? null, f.partnerId ?? null, f.productIds ?? null]))!.n;
}

/** One batch of a queued change. Returns where the next batch starts, or null when done. */
export async function repriceBatch(q: Db, f: PriceFilter, after: string | null): Promise<string | null> {
  const ids = await productsAfter(q, f, after, REPRICE.batch);
  if (ids.length) await reprice(q, { productIds: ids });
  return ids.length === REPRICE.batch ? ids[ids.length - 1]! : null;
}

export const ruleFilter = (r: { scope: string; brand_id: string | null; product_id: string | null }): PriceFilter =>
  r.scope === 'sku' ? { productIds: [r.product_id!] } : r.brand_id ? { brandId: r.brand_id } : {};

export const activeRules = (q: Db) => rows<Rule>(q, "SELECT * FROM price_rules WHERE active AND status = 'approved' AND effective_from <= now() ORDER BY created_at DESC, id DESC");

/** Recompute prices of the matching offers (all when no filter), then their listings. */
export async function reprice(q: Db, filter: { productIds?: string[]; offerIds?: string[]; brandId?: string } = {}): Promise<number> {
  const s = await settings(q);
  const rules = await activeRules(q);
  const offers = await rows(q, `SELECT o.id, o.product_id, p.brand_id, o.net_paise, p.mrp_paise, o.override_paise, o.sell_at_mrp, o.price_paise, o.blocked_reason, o.price_rule_id
    FROM offers o JOIN products p ON p.id = o.product_id
    WHERE ($1::uuid[] IS NULL OR o.product_id = ANY($1)) AND ($2::uuid[] IS NULL OR o.id = ANY($2)) AND ($3::text IS NULL OR p.brand_id = $3)`,
    [filter.productIds ?? null, filter.offerIds ?? null, filter.brandId ?? null]);
  const changed: [string, number | null, string | null, string | null][] = [];
  for (const o of offers) {
    const r = priceFor(rules, o, s.min_margin_paise);
    if (r.price !== o.price_paise || r.blocked !== o.blocked_reason || r.ruleId !== o.price_rule_id) changed.push([o.id, r.price, r.blocked, r.ruleId]);
  }
  if (changed.length) {
    await q.query(`UPDATE offers o SET price_paise = v.price, blocked_reason = v.blocked, price_rule_id = v.rule
      FROM unnest($1::uuid[], $2::bigint[], $3::text[], $4::uuid[]) AS v(id, price, blocked, rule) WHERE o.id = v.id`,
      [changed.map((x) => x[0]), changed.map((x) => x[1]), changed.map((x) => x[2]), changed.map((x) => x[3])]);
  }
  await refreshListings(q, filter.productIds ?? (filter.offerIds || filter.brandId ? [...new Set(offers.map((o) => o.product_id))] : undefined));
  return changed.length;
}

/** One listing per city and product: the offer of that brand's primary partner there. */
export async function refreshListings(q: Db, productIds?: string[]): Promise<void> {
  if (productIds && !productIds.length) return;
  const s = await settings(q);
  const ids = productIds ?? null;
  const conditions = s.conditions_enabled;
  const wanted = `
    SELECT a.city, p.id AS product_id, o.id AS offer_id, o.partner_id, p.brand_id, b.sort_rank AS brand_rank, p.segment, p.type, p.condition, p.size_key,
           o.price_paise,
           CASE WHEN o.on_hand - o.reserved <= 0 THEN 2 WHEN o.stock_updated_at < now() - make_interval(hours => $3) THEN 1 ELSE 0 END AS stock_rank,
           lower(concat_ws(' ', b.name, p.name, p.pattern, p.size_label, p.size_key, p.use, p.sku)) AS search_text
    FROM offers o
    JOIN products p ON p.id = o.product_id AND p.active AND p.condition = ANY($2)
    JOIN brands b ON b.id = p.brand_id AND b.active
    JOIN partners s ON s.id = o.partner_id AND s.status = 'active'
    JOIN brand_assignments a ON a.brand_id = p.brand_id AND a.partner_id = o.partner_id AND a.to_at IS NULL
    WHERE o.status = 'active' AND o.price_paise IS NOT NULL AND ($1::uuid[] IS NULL OR p.id = ANY($1))`;
  const args = [ids, conditions, s.stock_stale_hours];
  await q.query(`DELETE FROM listings l WHERE ($1::uuid[] IS NULL OR l.product_id = ANY($1))
    AND NOT EXISTS (SELECT 1 FROM (${wanted}) w WHERE w.city = l.city AND w.product_id = l.product_id)`, args);
  await q.query(`INSERT INTO listings (city, product_id, offer_id, partner_id, brand_id, brand_rank, segment, type, condition, size_key, price_paise, stock_rank, search_text)
    ${wanted} ON CONFLICT (city, product_id) DO UPDATE SET offer_id = EXCLUDED.offer_id, partner_id = EXCLUDED.partner_id, brand_rank = EXCLUDED.brand_rank,
    segment = EXCLUDED.segment, type = EXCLUDED.type, condition = EXCLUDED.condition, size_key = EXCLUDED.size_key, price_paise = EXCLUDED.price_paise,
    stock_rank = EXCLUDED.stock_rank, search_text = EXCLUDED.search_text
    WHERE (listings.offer_id, listings.price_paise, listings.stock_rank, listings.brand_rank, listings.search_text) IS DISTINCT FROM (EXCLUDED.offer_id, EXCLUDED.price_paise, EXCLUDED.stock_rank, EXCLUDED.brand_rank, EXCLUDED.search_text)`, args);
}

/** Cheap follow-up after stock moves: only the availability flag of the affected listings changes. */
export async function touchStock(q: Db, offerIds: string[]): Promise<void> {
  if (!offerIds.length) return;
  const s = await settings(q);
  await q.query(`UPDATE listings l SET stock_rank = v.rank FROM (
      SELECT id, (CASE WHEN on_hand - reserved <= 0 THEN 2 WHEN stock_updated_at < now() - make_interval(hours => $2) THEN 1 ELSE 0 END)::smallint AS rank FROM offers WHERE id = ANY($1)
    ) v WHERE l.offer_id = v.id AND l.stock_rank <> v.rank`, [offerIds, s.stock_stale_hours]);
}

export const offerCount = async (q: Db = db) => (await one(q, 'SELECT count(*)::int AS n FROM offers'))!.n;
