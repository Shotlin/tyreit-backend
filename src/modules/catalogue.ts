import { config } from '../config.ts';
import { AppError } from '../contract/errors.ts';
import { SEGMENTS } from '../contract/enums.ts';
import { cacheGet, cacheSet } from '../lib/cache.ts';
import { db, decodeCursor, encodeCursor, one, replica, rows, type Db } from '../lib/db.ts';
import { coordsFromText, km } from '../lib/geo.ts';
import { found, isUuid, uuidParam, type Ctx, type Handlers } from '../lib/http.ts';
import { sha256 } from '../lib/ids.ts';
import { settings } from '../lib/settings.ts';
import { sizeKey } from '../lib/size.ts';
import { istDay } from '../lib/time.ts';
import { locate, partnersNear, publicPartner, routePartner, slotList } from './serviceability.ts';

const AVAILABILITY = ['in_stock', 'needs_confirmation', 'out_of_stock'] as const;

export const PRODUCT_SQL = `p.id, p.sku, p.brand_id, b.name AS brand_name, p.name, p.pattern, p.type, p.condition, p.segment, p.size_label, p.size_key,
  p.width, p.aspect, p.rim, p.construction, p.load_index, p.speed_rating, p.tube_type, p.use, p.warranty_months, p.warranty_terms,
  p.origin, p.description, p.image_key, p.mrp_paise`;

export function priceView(price: number | null, mrp: number) {
  if (price === null || price === undefined) return null;
  return { mrpPaise: mrp, pricePaise: price, discountPaise: mrp - price, discountPercent: Math.floor(((mrp - price) * 100) / mrp) };
}

/** Customer view of a product. Nothing about who supplies it. */
export function productView(r: any, fitSizes: string[] = []) {
  return {
    id: r.id, sku: r.sku, brandId: r.brand_id, brandName: r.brand_name, name: r.name, pattern: r.pattern, type: r.type, condition: r.condition,
    segment: r.segment, size: r.size_label, width: r.width, aspect: r.aspect, rim: r.rim, construction: r.construction, loadIndex: r.load_index,
    speedRating: r.speed_rating, tubeType: r.tube_type, use: r.use, warrantyMonths: r.warranty_months, warrantyTerms: r.warranty_terms,
    origin: r.origin, description: r.description, imageKey: r.image_key,
    price: priceView(r.price_paise ?? null, r.mrp_paise),
    availability: AVAILABILITY[r.stock_rank ?? 2],
    retread: r.condition === 'new' || r.price_paise == null ? null : { retreader: r.retreader, inspectionNote: r.inspection_note, treadDepthMm: r.tread_depth_mm, manufactured: r.manufactured },
    // Exact listed size only. Rim size alone never counts as a fit (spec page 8).
    fit: fitSizes.length ? (fitSizes.includes(r.size_key) ? 'fits' : 'no') : 'unknown',
  };
}

export async function fitSizes(q: Db, userId: string | undefined, variantId?: string, vehicleId?: string): Promise<string[]> {
  if (vehicleId && userId && isUuid(vehicleId)) {
    const v = await one(q, 'SELECT front_size, rear_size FROM customer_vehicles WHERE id = $1 AND user_id = $2 AND deleted_at IS NULL', [vehicleId, userId]);
    return v ? [v.front_size, v.rear_size].filter(Boolean).map((s: string) => sizeKey(s)!) : [];
  }
  if (!variantId) return [];
  const v = await one(q, 'SELECT front_key, rear_key FROM vehicle_variants WHERE id = $1', [variantId]);
  return v ? [v.front_key, v.rear_key] : [];
}

/** Products joined to their listing in this city; unlisted products come back without a price. */
export async function productsByIds(q: Db, ids: string[], city = config.city) {
  const found = await rows(q, `SELECT ${PRODUCT_SQL}, l.price_paise, l.stock_rank, o.retreader, o.inspection_note, o.tread_depth_mm, o.manufactured
    FROM products p JOIN brands b ON b.id = p.brand_id
    LEFT JOIN listings l ON l.city = $2 AND l.product_id = p.id LEFT JOIN offers o ON o.id = l.offer_id
    WHERE p.id = ANY($1) AND p.active`, [ids, city]);
  const byId = new Map(found.map((r) => [r.id, r]));
  return ids.map((id) => byId.get(id)).filter(Boolean);
}

/** Browsing answers are cached for a few seconds: the same first page is asked for thousands of times. */
async function cached<T>(key: string, seconds: number, make: () => Promise<T>): Promise<T> {
  const hit = await cacheGet(key);
  if (hit) return JSON.parse(hit) as T;
  const value = await make();
  await cacheSet(key, JSON.stringify(value), seconds);
  return value;
}

async function products(c: Ctx) {
  const x = c.query;
  const limit: number = x.limit ?? 20;
  const sizes = await fitSizes(replica, c.user?.id, x.variantId, x.vehicleId);
  const key = `cat:${sha256(JSON.stringify({ ...x, variantId: undefined, vehicleId: undefined }))}`;
  const data = await cached(key, 5, async () => {
    const where = ['l.city = $1'];
    const args: unknown[] = [config.city];
    const add = (sql: (n: string) => string, value: unknown) => { args.push(value); where.push(sql(`$${args.length}`)); };
    if (x.segment) add((n) => `l.segment = ${n}`, x.segment);
    if (x.type) add((n) => `l.type = ${n}`, x.type);
    if (x.condition) add((n) => `l.condition = ${n}`, x.condition);
    if (x.brandId) add((n) => `l.brand_id = ${n}`, x.brandId);
    if (x.size) add((n) => `l.size_key = ${n}`, sizeKey(x.size) ?? x.size);
    if (x.inStock) where.push('l.stock_rank = 0');
    if (x.q) {
      const size = sizeKey(x.q);
      if (size) add((n) => `l.size_key = ${n}`, size);
      else for (const word of String(x.q).toLowerCase().split(/\s+/).filter(Boolean).slice(0, 6)) add((n) => `l.search_text LIKE ${n}`, `%${word.replace(/[%_\\]/g, '\\$&')}%`);
    }
    // Keyset pagination: each sort has a unique tail (product id), so no row is skipped or repeated.
    const sort = x.sort ?? 'recommended';
    const order = sort === 'recommended' ? ['l.brand_rank', 'l.stock_rank', 'l.price_paise', 'l.product_id'] : ['l.price_paise', 'l.product_id'];
    const dir = sort === 'price_desc' ? 'DESC' : 'ASC';
    const cursor = decodeCursor(x.cursor, order.length);
    if (x.cursor && !cursor) throw new AppError('VALIDATION', 'Unknown cursor.');
    if (cursor) {
      const marks = cursor.map((v) => { args.push(v); return `$${args.length}`; });
      where.push(`(${order.join(', ')}) ${dir === 'ASC' ? '>' : '<'} (${marks.join(', ')})`);
    }
    args.push(limit + 1);
    const list = await rows(replica, `SELECT ${PRODUCT_SQL}, l.price_paise, l.stock_rank, l.brand_rank, o.retreader, o.inspection_note, o.tread_depth_mm, o.manufactured
      FROM (SELECT * FROM listings l WHERE ${where.join(' AND ')} ORDER BY ${order.map((o) => `${o} ${dir}`).join(', ')} LIMIT $${args.length}) l
      JOIN products p ON p.id = l.product_id JOIN brands b ON b.id = p.brand_id JOIN offers o ON o.id = l.offer_id
      ORDER BY ${order.map((o) => `${o} ${dir}`).join(', ')}`, args);
    const more = list.length > limit;
    const items = more ? list.slice(0, limit) : list;
    const last = items[items.length - 1];
    return {
      items,
      nextCursor: more ? encodeCursor(sort === 'recommended' ? [last.brand_rank, last.stock_rank, last.price_paise, last.id] : [last.price_paise, last.id]) : null,
    };
  });
  return { items: data.items.map((r: any) => productView(r, sizes)), nextCursor: data.nextCursor };
}

export const localityView = (l: any) => ({ id: l.id, city: l.city, name: l.name, pin: l.pin, lat: l.lat, lng: l.lng });

export const catalogueHandlers: Handlers = {
  async config() {
    const s = await settings();
    const year = Number(istDay().slice(0, 4));
    return {
      currency: 'INR', supportPhone: s.support_phone, whatsappNumber: s.whatsapp_number, pickupFeePaise: s.pickup_fee_paise, pickupRadiusKm: s.pickup_radius_km,
      deliveryMinPerTyrePaise: s.delivery_min_per_tyre_paise, holdMinutes: s.hold_minutes, quoteMinutes: s.quote_minutes,
      maxQtyPerItem: Math.max(...Object.values(s.max_qty_by_segment)), maxQtyBySegment: s.max_qty_by_segment, deliverySlabs: s.delivery_slabs,
      sameDayBufferMinutes: s.same_day_buffer_minutes, segments: [...SEGMENTS], conditions: s.conditions_enabled,
      vehicleYearMin: year - s.vehicle_years_back, vehicleYearMax: year, returnPolicy: s.return_policy, exchangePolicy: s.exchange_policy,
      extras: s.extras, banners: s.banners, grievanceContact: s.grievance_contact,
      vendorApp: { minVersion: s.vendor_app.min_version, latestVersion: s.vendor_app.latest_version, updateUrl: s.vendor_app.update_url || null },
    };
  },
  async brands() {
    return { items: (await rows(replica, 'SELECT * FROM brands WHERE active ORDER BY sort_rank, name')).map(brandView) };
  },
  products,
  async product(c) {
    const id = uuidParam(c);
    const [row] = await productsByIds(replica, [id]);
    return productView(found(row), await fitSizes(replica, c.user?.id, c.query.variantId, c.query.vehicleId));
  },
  async compare(c) {
    const ids = String(c.query.ids).split(',').filter(isUuid).slice(0, 4);
    const sizes = await fitSizes(replica, c.user?.id, c.query.variantId);
    return { items: (await productsByIds(replica, ids)).map((r) => productView(r, sizes)) };
  },
  async vehicles(c) {
    const { segment, q } = c.query;
    const list = await rows(replica, `SELECT m.*, json_agg(json_build_object('id', v.id, 'name', v.name, 'frontSize', v.front_size, 'rearSize', v.rear_size) ORDER BY v.id) AS variants
      FROM vehicle_models m JOIN vehicle_variants v ON v.model_id = m.id
      WHERE ($1::text IS NULL OR m.segment = $1) AND ($2::text IS NULL OR lower(m.make || ' ' || m.model) LIKE '%' || lower($2) || '%')
      GROUP BY m.id ORDER BY m.segment, m.make, m.model LIMIT 500`, [segment ?? null, q ?? null]);
    return { items: list.map((m) => ({ id: m.id, segment: m.segment, make: m.make, model: m.model, yearFrom: m.year_from, yearTo: m.year_to, imageKey: m.image_key, variants: m.variants })) };
  },
  async localities(c) {
    const { q, lat, lng } = c.query;
    let list = await rows(replica, `SELECT * FROM localities WHERE active AND ($1::text IS NULL OR lower(name || ' ' || pin || ' ' || city) LIKE '%' || lower($1) || '%') ORDER BY city, name LIMIT 500`, [q ?? null]);
    if (lat !== undefined && lng !== undefined) list = list.sort((a, b) => km(lat, lng, a.lat, a.lng) - km(lat, lng, b.lat, b.lng));
    return { items: list.map(localityView) };
  },
  async locationResolve(c) {
    const from = c.body.lat !== undefined && c.body.lng !== undefined ? { lat: c.body.lat, lng: c.body.lng } : coordsFromText(c.body.text ?? '');
    if (!from) throw new AppError('VALIDATION', 'No coordinates found. Share the location as a map link.');
    const s = await settings();
    const near = await locate(replica, from);
    const partners = await partnersNear(replica, from.lat, from.lng, 100);
    const pickup = partners.find((p) => p.does_pickup);
    return {
      lat: from.lat, lng: from.lng, locality: near ? localityView(near) : null,
      deliveryAvailable: !!partners.length && partners[0]!.km <= s.delivery_slabs.at(-1)!.uptoKm,
      pickupAvailable: !!pickup && pickup.km <= s.pickup_radius_km,
      nearestPartnerKm: partners.length ? Math.round(partners[0]!.km * 10) / 10 : null,
    };
  },
  async servicePartners(c) {
    const s = await settings();
    const { lat, lng } = c.query;
    let list = await rows(replica, "SELECT p.*, l.name AS locality_name FROM partners p JOIN localities l ON l.id = p.locality_id WHERE p.status = 'active' ORDER BY p.id LIMIT 500");
    if (lat !== undefined && lng !== undefined) list = list.sort((a, b) => km(lat, lng, a.lat, a.lng) - km(lat, lng, b.lat, b.lng));
    return { items: list.map((p) => publicPartner(p, s)) };
  },
  async slots(c) {
    const { service, date } = c.query;
    const place = await routePartner(db, c.user?.id, service, c.query);
    return { items: await slotList(db, place, service, date) };
  },
};

export const brandView = (b: any) => ({ id: b.id, name: b.name, tagline: b.tagline, sortRank: b.sort_rank, active: b.active });