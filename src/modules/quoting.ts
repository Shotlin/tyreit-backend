// Server-side pricing of a basket. Nothing the client says about money is ever used.
import { config } from '../config.ts';
import type { ServiceType } from '../contract/enums.ts';
import { AppError } from '../contract/errors.ts';
import { one, rows, type Db } from '../lib/db.ts';
import { km } from '../lib/geo.ts';
import { settings, type Settings } from '../lib/settings.ts';
import { billFor, type Bill, type ExtraCharge } from './money.ts';
import { applyCoupon, type Coupon } from './coupons.ts';
import { checkSlot, openOn, partnersNear, placeFrom, publicPartner, type Place } from './serviceability.ts';

export interface SpecLine {
  productId: string; offerId: string; partnerId: string; sku: string; name: string; brandId: string; brandName: string; size: string;
  segment: string; type: string; qty: number; unitPricePaise: number; mrpPaise: number; unitNetPaise: number; unitFittingPaise: number;
  priceRuleId: string | null; warrantyMonths: number; needsConfirmation: boolean;
}
export interface Spec {
  service: ServiceType; date: string; slot: string; city: string; place: Place | null; address: any; vehicleId: string | null;
  workshopPartnerId: string | null; extras: ExtraCharge[]; lines: SpecLine[]; fees: Record<string, number>; pickupFeePaise: number;
  freeFitting: boolean; bill: Bill; needsConfirmation: boolean; coupon: Coupon | null;
}
export interface SpecInput {
  couponCode?: string;
  items: { productId: string; qty: number }[]; service: ServiceType; date: string; slot: string; extras?: string[]; vehicleId?: string | null;
  addressId?: string; localityId?: string; lat?: number; lng?: number;
}
/** For a change to an existing order: items already bought keep their price, and their stock is already held. */
export interface Existing {
  coupon: Coupon | null; lines: any[]; freeFitting: boolean; orderId: string; keepSlot: boolean }

export function deliveryPerTyre(s: Settings, distanceKm: number): number | null {
  const slab = s.delivery_slabs.find((x) => distanceKm <= x.uptoKm);
  return slab ? Math.max(slab.perTyrePaise, s.delivery_min_per_tyre_paise) : null;
}

async function resolveLines(q: Db, items: SpecInput['items'], existing: Existing | undefined, s: Settings): Promise<SpecLine[]> {
  const wanted = new Map<string, number>();
  for (const i of items) wanted.set(i.productId, (wanted.get(i.productId) ?? 0) + i.qty);
  if (!wanted.size) throw new AppError('VALIDATION', 'There is nothing to order.');
  const found = await rows(q, `SELECT p.id, p.sku, p.name, p.brand_id, b.name AS brand_name, p.size_label, p.segment, p.type, p.condition, p.mrp_paise, p.warranty_months,
      o.id AS offer_id, o.partner_id, o.net_paise, o.price_paise, o.price_rule_id, o.on_hand - o.reserved AS available,
      o.stock_updated_at < now() - make_interval(hours => $3) AS stale
    FROM products p JOIN brands b ON b.id = p.brand_id
    JOIN listings l ON l.product_id = p.id AND l.city = $2
    JOIN offers o ON o.id = l.offer_id
    WHERE p.id = ANY($1) AND p.active AND o.status = 'active'`, [[...wanted.keys()], config.city, s.stock_stale_hours]);
  const byId = new Map(found.map((r) => [r.id, r]));
  const held = new Map<string, number>();
  for (const l of existing?.lines ?? []) held.set(l.offer_id, (held.get(l.offer_id) ?? 0) + l.qty);
  const out: SpecLine[] = [];
  const short: { productId: string; available: number }[] = [];
  for (const [productId, qty] of wanted) {
    const old = existing?.lines.find((l) => l.product_id === productId);
    if (old && qty <= old.qty) {
      out.push({ productId, offerId: old.offer_id, partnerId: old.partner_id, sku: old.sku, name: old.name, brandId: old.brand_id, brandName: old.brand_name, size: old.size, segment: old.segment, type: old.type, qty, unitPricePaise: old.unit_price_paise, mrpPaise: old.mrp_paise, unitNetPaise: old.unit_net_paise, unitFittingPaise: old.unit_fitting_paise, priceRuleId: old.price_rule_id, warrantyMonths: old.warranty_months, needsConfirmation: false });
      continue;
    }
    const r = byId.get(productId);
    if (!r) { short.push({ productId, available: 0 }); continue; }
    if (!s.conditions_enabled.includes(r.condition)) throw new AppError('CONDITION_DISABLED');
    const max = s.max_qty_by_segment[r.segment as 'passenger_car'];
    if (qty > max) throw new AppError('MAX_QUANTITY', `At most ${max} of one item.`, { productId });
    const available = r.available + (held.get(r.offer_id) ?? 0);
    if (available < qty) { short.push({ productId, available: Math.max(0, available) }); continue; }
    out.push({
      productId, offerId: r.offer_id, partnerId: r.partner_id, sku: r.sku, name: r.name, brandId: r.brand_id, brandName: r.brand_name, size: r.size_label, segment: r.segment, type: r.type, qty,
      unitPricePaise: old ? old.unit_price_paise : r.price_paise, mrpPaise: old ? old.mrp_paise : r.mrp_paise, unitNetPaise: old ? old.unit_net_paise : r.net_paise,
      unitFittingPaise: r.type === 'tyre' ? s.fitting_per_tyre_paise[r.segment as 'passenger_car'] : 0, priceRuleId: old ? old.price_rule_id : r.price_rule_id,
      warrantyMonths: r.warranty_months, needsConfirmation: r.stale && !old,
    });
  }
  if (short.length) throw new AppError('OUT_OF_STOCK', undefined, { items: short });
  return out;
}

export async function buildSpec(q: Db, userId: string, input: SpecInput, existing?: Existing): Promise<Spec> {
  const s = await settings(q);
  const lines = await resolveLines(q, input.items, existing, s);
  const place = await placeFrom(q, userId, input);
  let address: any = null;
  if (input.service !== 'partner') {
    if (!input.addressId) throw new AppError('VALIDATION', 'An address is needed for pickup and delivery.');
    const a = await one(q, 'SELECT * FROM addresses WHERE id = $1 AND user_id = $2 AND deleted_at IS NULL', [input.addressId, userId]);
    if (!a) throw new AppError('NOT_FOUND', 'No such address.');
    address = { id: a.id, label: a.label, name: a.name, phone: a.phone, line: a.line, landmark: a.landmark, localityId: a.locality_id, pin: a.pin, lat: place!.lat, lng: place!.lng };
  }
  // The partner supplying the most value is where the fitting happens; other parts are carried there.
  const valueByPartner = new Map<string, number>();
  for (const l of lines) valueByPartner.set(l.partnerId, (valueByPartner.get(l.partnerId) ?? 0) + l.qty * l.unitPricePaise);
  const main = [...valueByPartner].sort((a, b) => b[1] - a[1])[0]![0];
  const fees: Record<string, number> = {};
  let workshopPartnerId: string | null = main;
  let pickupFeePaise = 0;
  if (input.service === 'pickup') {
    const near = await partnersNear(q, place!.lat, place!.lng, s.pickup_radius_km);
    const able = near.filter((p) => p.does_pickup);
    const open = [];
    for (const p of able) if (await openOn(q, p, input.date)) open.push(p);
    const workshop = open.find((p) => p.id === main) ?? open[0] ?? able.find((p) => p.id === main) ?? able[0];
    if (!workshop) throw new AppError('PICKUP_OUT_OF_RANGE', undefined, { radiusKm: s.pickup_radius_km });
    workshopPartnerId = workshop.id;
    pickupFeePaise = s.pickup_fee_paise;
  }
  if (input.service === 'delivery') {
    workshopPartnerId = null;
    for (const partnerId of valueByPartner.keys()) {
      const p = (await one(q, 'SELECT lat, lng FROM partners WHERE id = $1', [partnerId]))!;
      const perTyre = deliveryPerTyre(s, km(p.lat, p.lng, place!.lat, place!.lng));
      if (perTyre === null) throw new AppError('NOT_SERVICEABLE', 'That address is beyond our delivery distance.');
      fees[partnerId] = perTyre * lines.filter((l) => l.partnerId === partnerId).reduce((n, l) => n + l.qty, 0);
    }
  }
  const extras: ExtraCharge[] = input.service === 'delivery' ? [] : [...new Set(input.extras ?? [])].map((codeName) => {
    const x = s.extras.find((e) => e.code === codeName);
    if (!x) throw new AppError('VALIDATION', `Unknown service: ${codeName}`);
    return { code: x.code, name: x.name, perTyre: x.perTyre, pricePaise: x.pricePaise };
  });
  const slotPartner = await one(q, 'SELECT * FROM partners WHERE id = $1', [workshopPartnerId ?? main]);
  if (!existing?.keepSlot) {
    await checkSlot(q, slotPartner, input.service, input.date, input.slot);
    // Every supplier has to be able to hand their tyres over that day.
    for (const partnerId of valueByPartner.keys()) {
      if (partnerId === slotPartner!.id) continue;
      if (!(await openOn(q, (await one(q, 'SELECT * FROM partners WHERE id = $1', [partnerId]))!, input.date))) throw new AppError('SLOT_UNAVAILABLE', 'One of your items cannot leave on that day. Choose a later day.');
    }
  }
  // Free fitting: first order only, and only when fitted at the service partner (spec SVC-05).
  let freeFitting = false;
  if (input.service === 'partner' && s.first_fitting_free) {
    if (existing) freeFitting = existing.freeFitting;
    else freeFitting = !(await one(q, "SELECT 1 FROM promo_redemptions WHERE user_id = $1 AND promo = 'first_fitting' AND state <> 'released'", [userId]));
  }
  const fitted = lines.map((l) => ({ ...l, unitFittingPaise: input.service === 'delivery' ? 0 : l.unitFittingPaise || (l.type === 'tyre' ? s.fitting_per_tyre_paise[l.segment as 'passenger_car'] : 0) }));
  const fee = input.service === 'delivery' ? Object.values(fees).reduce((n, v) => n + v, 0) : pickupFeePaise;
  // A change keeps the discount already agreed; only a new quote can take a code.
  const coupon = existing ? existing.coupon : input.couponCode ? await applyCoupon(q, userId, input.couponCode, fitted) : null;
  return {
    service: input.service, date: input.date, slot: input.slot, city: config.city, place, address, vehicleId: input.vehicleId ?? null, workshopPartnerId, extras,
    lines: fitted, fees, pickupFeePaise, freeFitting, coupon, bill: billFor(fitted, extras, fee, freeFitting, coupon), needsConfirmation: fitted.some((l) => l.needsConfirmation),
  };
}

export async function specWarnings(q: Db, userId: string, spec: Spec) {
  const w: { code: string; message: string }[] = [];
  const tyres = spec.lines.filter((l) => l.type === 'tyre');
  if (new Set(tyres.map((l) => l.size)).size > 1) w.push({ code: 'mixed_sizes', message: 'These tyres are different sizes. Check that they are meant for the same vehicle.' });
  else if (tyres.length > 1) w.push({ code: 'mixed_tyres', message: 'You are mixing different tyres. Keep the same tyre on both wheels of an axle.' });
  if (spec.vehicleId) {
    const v = await one(q, 'SELECT front_size, rear_size, label FROM customer_vehicles WHERE id = $1 AND user_id = $2', [spec.vehicleId, userId]);
    if (v?.front_size && tyres.some((l) => l.size !== v.front_size && l.size !== v.rear_size)) w.push({ code: 'not_your_size', message: `Some tyres are not the listed size for your ${v.label}.` });
  }
  if (spec.needsConfirmation) w.push({ code: 'needs_confirmation', message: 'The service partner must confirm stock first. You pay only after that.' });
  return w;
}

export async function quoteView(q: Db, userId: string, id: string, spec: Spec, expiresAt: Date) {
  const s = await settings(q);
  const ids = spec.workshopPartnerId ? [spec.workshopPartnerId] : [...new Set(spec.lines.map((l) => l.partnerId))];
  const partners = await rows(q, 'SELECT p.*, l.name AS locality_name FROM partners p JOIN localities l ON l.id = p.locality_id WHERE p.id = ANY($1)', [ids]);
  return {
    id, service: spec.service, date: spec.date, slot: spec.slot, extras: spec.extras.map((x) => x.code), couponCode: spec.coupon?.code ?? null, bill: spec.bill, needsStockConfirmation: spec.needsConfirmation,
    lines: spec.lines.map((l) => ({ productId: l.productId, name: `${l.brandName} ${l.name}`, size: l.size, qty: l.qty, mrpPaise: l.mrpPaise, unitPricePaise: l.unitPricePaise, totalPaise: l.unitPricePaise * l.qty, availability: l.needsConfirmation ? 'needs_confirmation' : 'in_stock' })),
    warnings: await specWarnings(q, userId, spec), partners: partners.map((p) => publicPartner(p, s)), expiresAt: expiresAt.toISOString(),
  };
}
