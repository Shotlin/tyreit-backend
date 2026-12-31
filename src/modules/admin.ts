// The master dashboard: partners, catalogue, prices, orders and people. Every change is written to the audit trail.
import { AppError } from '../contract/errors.ts';
import { CONDITIONS, PRODUCT_TYPES, SEGMENTS } from '../contract/enums.ts';
import { hashPassword, newTotpSecret } from '../lib/auth.ts';
import { db, decodeCursor, one, paged, rows, tx, type Db } from '../lib/db.ts';
import { actor, found, isUuid, me, uuidParam, type Ctx, type Handlers } from '../lib/http.ts';
import { token, uuid } from '../lib/ids.ts';
import { audit, notify, orderEvent, partnerEvent } from '../lib/records.ts';
import { DEFAULTS, forgetSettings, settings, type SettingKey } from '../lib/settings.ts';
import { parseSize } from '../lib/size.ts';
import { istDay, plusMinutes } from '../lib/time.ts';
import { revokeSessions } from './auth.ts';
import { fileLink, ownFiles } from './files.ts';
import { planFulfilment } from './fulfilment.ts';
import { cancelParts, lockOrder, recompute, releaseStock } from './lifecycle.ts';
import { allocate, refreshBill } from './money.ts';
import { lineView, dueFor } from './orderview.ts';
import { activeRules, priceFor, reprice, repriceMany, touchStock, type Rule, ruleFilter } from './pricing.ts';

const iso = (d: Date | null) => (d ? d.toISOString() : null);
const page = (c: Ctx) => ({ limit: (c.query.limit ?? 30) as number, after: decodeCursor(c.query.cursor, 1)?.[0] ?? null });
const like = (column: string, n: number) => `($${n}::text IS NULL OR ${column} LIKE '%' || lower($${n}) || '%')`;

// ---------------------------------------------------------------- partners
/** Spec section 3: what must be seen before a partner goes live. */
const PARTNER_CHECKS = ['legalEntity', 'gstin', 'dealershipEvidence', 'paymentKyc', 'pickupLocation'] as const;

async function partnerViews(q: Db, ids: string[]) {
  const list = await rows(q, 'SELECT p.*, l.name AS locality_name FROM partners p JOIN localities l ON l.id = p.locality_id WHERE p.id = ANY($1) ORDER BY p.id', [ids]);
  const users = await rows(q, "SELECT id, partner_id, phone, name, active FROM users WHERE partner_id = ANY($1) AND deleted_at IS NULL ORDER BY id", [ids]);
  const docs = await rows(q, 'SELECT * FROM partner_documents WHERE partner_id = ANY($1) ORDER BY id', [ids]);
  const stats = await rows(q, `SELECT p.partner_id, count(*) FILTER (WHERE p.status IN ('accepted','ready','in_transit','fulfilled','completed'))::int AS accepted,
    count(*) FILTER (WHERE p.status IN ('fulfilled','completed'))::int AS fulfilled,
    round(avg(greatest(extract(epoch FROM p.accepted_at - (p.accept_by - make_interval(mins => s.sla_minutes))), 0) / 60))::int AS accept_minutes,
    round(100.0 * count(*) FILTER (WHERE p.ready_at <= p.ready_by) / nullif(count(*) FILTER (WHERE p.ready_at IS NOT NULL AND p.ready_by IS NOT NULL), 0))::int AS on_time
    FROM order_parts p JOIN partners s ON s.id = p.partner_id WHERE p.partner_id = ANY($1) GROUP BY p.partner_id`, [ids]);
  return list.map((p) => {
    const s = stats.find((x) => x.partner_id === p.id);
    return {
      id: p.id, legalName: p.legal_name, status: p.status, gstin: p.gstin, phone: p.phone, address: p.address, localityId: p.locality_id, locality: p.locality_name, lat: p.lat, lng: p.lng,
      openHours: p.open_hours, whatsapp: p.whatsapp, isOwnShowroom: p.is_own, doesPickup: p.does_pickup, payoutAccountRef: p.payout_account_ref, slaMinutes: p.sla_minutes, slotCapacity: p.slot_capacity,
      createdAt: p.created_at.toISOString(), checks: Object.fromEntries(PARTNER_CHECKS.map((k) => [k, p.checks[k] === true])), settlementDays: p.settlement_days, commissionTerms: p.commission_terms,
      users: users.filter((u) => u.partner_id === p.id).map((u) => ({ id: u.id, phone: u.phone, name: u.name, active: u.active })),
      documents: docs.filter((d) => d.partner_id === p.id).map((d) => ({ fileId: d.file_id, kind: d.kind, url: fileLink(d.file_id) })),
      stats: { accepted: s?.accepted ?? 0, rejected: p.rejected_count, fulfilled: s?.fulfilled ?? 0, avgAcceptMinutes: s?.accept_minutes ?? null, readyOnTimePercent: s?.on_time ?? null },
    };
  });
}
const partnerById = async (id: string) => found((await partnerViews(db, [id]))[0]);

/** "9 AM to 7 PM" or "09:00-19:00" gives the times the slot list uses; anything else keeps the old times. */
export function hoursFrom(text: string): { opens: string; closes: string } | null {
  const found = [...text.matchAll(/(\d{1,2})(?::(\d{2}))?\s*(am|pm)?/gi)].slice(0, 2).map((m) => {
    let h = Number(m[1]);
    const half = m[3]?.toLowerCase();
    if (half === 'pm' && h < 12) h += 12;
    if (half === 'am' && h === 12) h = 0;
    return h <= 23 ? `${String(h).padStart(2, '0')}:${m[2] ?? '00'}` : null;
  });
  const [opens, closes] = found;
  return opens && closes && opens < closes ? { opens, closes } : null;
}

const PARTNER_COLUMNS: Record<string, string> = {
  legalName: 'legal_name', gstin: 'gstin', phone: 'phone', address: 'address', localityId: 'locality_id', lat: 'lat', lng: 'lng', openHours: 'open_hours',
  whatsapp: 'whatsapp', isOwnShowroom: 'is_own', doesPickup: 'does_pickup', payoutAccountRef: 'payout_account_ref', slaMinutes: 'sla_minutes', slotCapacity: 'slot_capacity', settlementDays: 'settlement_days', commissionTerms: 'commission_terms',
};
async function partnerColumns(q: Db, body: Record<string, any>) {
  const cols: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(body)) if (PARTNER_COLUMNS[k] && v !== undefined) cols[PARTNER_COLUMNS[k]!] = v;
  if (body.localityId) {
    const l = await one(q, 'SELECT * FROM localities WHERE id = $1', [body.localityId]);
    if (!l) throw new AppError('VALIDATION', 'Unknown locality.');
    cols.city = l.city;
    cols.lat ??= l.lat;
    cols.lng ??= l.lng;
  }
  if (body.openHours) Object.assign(cols, hoursFrom(body.openHours) ?? {});
  if (body.checks) cols.checks = JSON.stringify(body.checks);
  return cols;
}

/** Everything a partner sells is re-read when the partner is switched on or off. */
async function relist(q: Db, partnerId: string) {
  await repriceMany(q, { partnerId });
}

// ---------------------------------------------------------------- catalogue and offers
export const productView = (p: any) => ({
  id: p.id, sku: p.sku, brandId: p.brand_id, name: p.name, pattern: p.pattern, type: p.type, condition: p.condition, segment: p.segment, size: p.size_label,
  construction: p.construction, loadIndex: p.load_index, speedRating: p.speed_rating, tubeType: p.tube_type, use: p.use, warrantyMonths: p.warranty_months,
  warrantyTerms: p.warranty_terms, origin: p.origin, description: p.description, imageKey: p.image_key, mrpPaise: p.mrp_paise, active: p.active,
});

export const PRODUCT_COLUMNS: Record<string, string> = {
  sku: 'sku', brandId: 'brand_id', name: 'name', pattern: 'pattern', type: 'type', condition: 'condition', segment: 'segment', size: 'size_label', construction: 'construction',
  loadIndex: 'load_index', speedRating: 'speed_rating', tubeType: 'tube_type', use: 'use', warrantyMonths: 'warranty_months', warrantyTerms: 'warranty_terms', origin: 'origin',
  description: 'description', imageKey: 'image_key', mrpPaise: 'mrp_paise', active: 'active',
};
/** Insert or update by SKU. Fields that are not sent keep their old value. */
export async function saveProduct(q: Db, body: Record<string, any>) {
  const size = parseSize(body.size);
  if (!size) throw new AppError('VALIDATION', `"${body.size}" is not a tyre size we can read.`);
  if (!(await one(q, 'SELECT 1 FROM brands WHERE id = $1', [body.brandId]))) throw new AppError('VALIDATION', `Unknown brand: ${body.brandId}`);
  const cols: [string, unknown][] = Object.entries(PRODUCT_COLUMNS).filter(([k]) => body[k] !== undefined).map(([k, column]) => [column, body[k]]);
  cols.push(['size_key', size.key], ['width', size.width], ['aspect', size.aspect], ['rim', size.rim]);
  const names = cols.map(([n]) => `"${n}"`);
  const before = await one(q, 'SELECT * FROM products WHERE sku = $1 FOR UPDATE', [body.sku]);
  const after = before
    ? (await one(q, `UPDATE products SET ${names.map((n, i) => `${n} = $${i + 2}`).join(', ')} WHERE id = $1 RETURNING *`, [before.id, ...cols.map(([, v]) => v)]))!
    : (await one(q, `INSERT INTO products (id, ${names.join(', ')}) VALUES ($1, ${names.map((_, i) => `$${i + 2}`).join(', ')}) RETURNING *`, [uuid(), ...cols.map(([, v]) => v)]))!;
  if (before) await reprice(q, { productIds: [after.id] });
  return { before, after };
}

export function parseCsv(input: string): string[][] {
  const out: string[][] = [];
  let row: string[] = [];
  let cell = '';
  let quoted = false;
  for (let i = 0; i < input.length; i++) {
    const ch = input[i]!;
    if (quoted) {
      if (ch !== '"') cell += ch;
      else if (input[i + 1] === '"') { cell += '"'; i++; } else quoted = false;
    } else if (ch === '"') quoted = true;
    else if (ch === ',') { row.push(cell); cell = ''; } else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && input[i + 1] === '\n') i++;
      row.push(cell); cell = '';
      out.push(row); row = [];
    } else cell += ch;
  }
  if (cell || row.length) { row.push(cell); out.push(row); }
  return out.filter((r) => r.some((x) => x.trim()));
}

/** One CSV row as the same fields POST /admin/products takes, or the reason it cannot be used. */
function productRow(header: string[], values: string[]): { body?: Record<string, any>; error?: string } {
  const body: Record<string, any> = {};
  header.forEach((h, i) => { if (PRODUCT_COLUMNS[h] && values[i]?.trim()) body[h] = values[i]!.trim(); });
  for (const k of ['sku', 'brandId', 'name', 'segment', 'size', 'mrpPaise']) if (!body[k]) return { error: `${k} is missing` };
  for (const k of ['mrpPaise', 'warrantyMonths']) if (body[k] !== undefined) {
    if (!/^\d{1,10}$/.test(body[k])) return { error: `${k} must be a whole number` };
    body[k] = Number(body[k]);
  }
  if (body.mrpPaise < 100) return { error: 'mrpPaise is too small' };
  if (body.active !== undefined) body.active = body.active !== 'false';
  if (!(SEGMENTS as readonly string[]).includes(body.segment)) return { error: `unknown segment ${body.segment}` };
  if (body.type && !(PRODUCT_TYPES as readonly string[]).includes(body.type)) return { error: `unknown type ${body.type}` };
  if (body.condition && !(CONDITIONS as readonly string[]).includes(body.condition)) return { error: `unknown condition ${body.condition}` };
  if (!parseSize(body.size)) return { error: `unreadable size ${body.size}` };
  return { body };
}

export async function offerViews(q: Db, where: string, args: unknown[]) {
  const list = await rows(q, `SELECT o.*, p.sku, p.name, p.size_label, p.mrp_paise, p.brand_id, s.legal_name FROM offers o JOIN products p ON p.id = o.product_id JOIN partners s ON s.id = o.partner_id ${where}`, args);
  return list.map((o) => ({
    id: o.id, productId: o.product_id, sku: o.sku, name: o.name, size: o.size_label, brandId: o.brand_id, partnerId: o.partner_id, partnerName: o.legal_name,
    onHand: o.on_hand, reserved: o.reserved, damaged: o.damaged, netPricePaise: o.net_paise, proposedNetPricePaise: o.proposed_net_paise, mrpPaise: o.mrp_paise,
    pricePaise: o.price_paise, overridePaise: o.override_paise, sellAtMrp: o.sell_at_mrp, marginPaise: o.price_paise === null ? null : o.price_paise - o.net_paise,
    status: o.status, blockedReason: o.blocked_reason, stockUpdatedAt: o.stock_updated_at.toISOString(),
  }));
}

// ---------------------------------------------------------------- price rules
const ruleView = (r: any) => ({ id: r.id, scope: r.scope, brandId: r.brand_id, productId: r.product_id, minNetPaise: r.min_net_paise, maxNetPaise: r.max_net_paise, mode: r.mode, value: r.value, active: r.active, status: r.status, effectiveFrom: r.effective_from.toISOString(), createdAt: r.created_at.toISOString() });
function ruleFrom(b: any): Rule {
  const rule: Rule = { id: uuid(), scope: b.scope, brand_id: b.brandId ?? null, product_id: b.productId ?? null, min_net_paise: b.minNetPaise ?? null, max_net_paise: b.maxNetPaise ?? null, mode: b.mode, value: b.value };
  if (rule.scope === 'sku' && !(rule.product_id && isUuid(rule.product_id))) throw new AppError('VALIDATION', 'A product rule needs productId.');
  if ((rule.scope === 'brand' || rule.scope === 'brand_band') && !rule.brand_id) throw new AppError('VALIDATION', 'A brand rule needs brandId.');
  if (rule.scope === 'brand_band' && (rule.min_net_paise === null || rule.max_net_paise === null || rule.min_net_paise > rule.max_net_paise)) throw new AppError('VALIDATION', 'A price band needs minNetPaise and maxNetPaise.');
  if (rule.scope === 'global') rule.brand_id = rule.product_id = null;
  return rule;
}

// ---------------------------------------------------------------- settings
/** A new value must have the same shape as the default it replaces. */
export function sameShape(sample: unknown, value: unknown): boolean {
  if (Array.isArray(sample)) return Array.isArray(value) && value.length <= 100 && value.every((v) => !sample.length || sameShape(sample[0], v));
  if (sample === null) return value === null || typeof value === 'string';
  if (typeof sample === 'number') return typeof value === 'number' && Number.isFinite(value) && value >= 0;
  if (typeof sample === 'object') {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
    return Object.entries(sample as object).every(([k, v]) => sameShape(v, (value as any)[k]));
  }
  return typeof value === typeof sample;
}

// ---------------------------------------------------------------- orders
async function orderViews(q: Db, ids: string[]) {
  if (!ids.length) return [];
  const orders = await rows(q, 'SELECT o.*, u.name AS user_name, u.phone AS user_phone FROM orders o JOIN users u ON u.id = o.user_id WHERE o.id = ANY($1) ORDER BY o.id DESC', [ids]);
  const parts = await rows(q, 'SELECT p.*, s.legal_name FROM order_parts p JOIN partners s ON s.id = p.partner_id WHERE p.order_id = ANY($1) ORDER BY p.id', [ids]);
  const lines = await rows(q, 'SELECT * FROM order_lines WHERE order_id = ANY($1) ORDER BY id', [ids]);
  const cars = new Map((await rows(q, 'SELECT id, label, segment, front_size, year, plate FROM customer_vehicles WHERE id = ANY($1)', [orders.map((o) => o.vehicle_id).filter(Boolean)])).map((v) => [v.id, v]));
  const invoices = await rows(q, 'SELECT * FROM invoices WHERE order_id = ANY($1) ORDER BY id', [ids]);
  const due = new Map<string, number>();
  for (const o of orders) due.set(o.id, (await dueFor(q, o)).amount);
  const events = await rows(q, 'SELECT * FROM order_events WHERE order_id = ANY($1) ORDER BY id', [ids]);
  return orders.map((o) => {
    const mine = parts.filter((p) => p.order_id === o.id);
    const live = mine.filter((p) => p.status !== 'cancelled');
    return {
      id: o.id, number: o.number, createdAt: o.created_at.toISOString(), status: o.status, paymentStatus: o.payment_status, service: o.service, date: o.date, slot: o.slot,
      customer: { id: o.user_id, name: o.user_name, phone: o.user_phone }, bill: o.bill,
      netPaise: live.reduce((n, p) => n + p.net_paise, 0), commissionPaise: live.reduce((n, p) => n + p.items_paise - p.net_paise, 0), attention: o.attention,
      parts: mine.map((p) => ({ id: p.id, status: p.status, partnerId: p.partner_id, partnerName: p.legal_name, netPaise: p.net_paise, rejectReason: p.reject_reason, held: p.held, lines: lines.filter((l) => l.part_id === p.id).map((l) => ({ ...lineView(l), unitNetPaise: l.unit_net_paise })) })),
      address: o.address, location: o.lat === null || o.lng === null ? null : { lat: o.lat, lng: o.lng, note: o.location_note },
      vehicle: cars.has(o.vehicle_id) ? { label: cars.get(o.vehicle_id).label, segment: cars.get(o.vehicle_id).segment, size: cars.get(o.vehicle_id).front_size, year: cars.get(o.vehicle_id).year, plate: cars.get(o.vehicle_id).plate } : null,
      invoices: invoices.filter((x) => x.order_id === o.id).map((x) => ({ id: x.id, kind: x.kind, label: x.kind === 'tyre_invoice' ? 'Tyre invoice' : 'Service invoice', amountPaise: x.amount_paise, number: x.number, url: x.file_id ? fileLink(x.file_id) : null })),
      duePaise: due.get(o.id) ?? 0,
      events: events.filter((e) => e.order_id === o.id).map((e) => ({ at: e.created_at.toISOString(), code: e.code, message: e.message, actor: e.actor_role })),
    };
  });
}
export const orderById = async (id: string) => found((await orderViews(db, [id]))[0]);

async function clearExceptions(q: Db, orderId: string, userId: string, resolution: string, partId?: string) {
  await q.query("UPDATE exceptions SET status = 'resolved', resolution = $3, resolved_by = $2, resolved_at = now() WHERE order_id = $1 AND status = 'open' AND ($4::uuid IS NULL OR part_id = $4) AND kind IN ('partner_rejected','stale_stock','missed_sla','no_partner')",
    [orderId, userId, resolution, partId ?? null]);
  await q.query("UPDATE orders SET attention = EXISTS (SELECT 1 FROM exceptions WHERE order_id = $1 AND status = 'open') WHERE id = $1", [orderId]);
}

/** Moves one part to another partner. The customer keeps the agreed price; the supplier cost changes. */
async function reassign(c: Ctx, q: Db, orderId: string, partId: string) {
  const b = c.body;
  const order = await lockOrder(q, orderId);
  const part = found(await one(q, 'SELECT * FROM order_parts WHERE id = $1 AND order_id = $2', [partId, orderId]));
  if (!['awaiting_confirmation', 'reserved', 'placed', 'accepted', 'ready', 'rejected'].includes(part.status)) throw new AppError('INVALID_STATE', 'This part can no longer be moved.');
  if (part.partner_id === b.partnerId) throw new AppError('CONFLICT', 'That partner already has this part.');
  const next = found(await one(q, "SELECT * FROM partners WHERE id = $1 AND status = 'active'", [b.partnerId]));
  if (await one(q, "SELECT 1 FROM order_parts WHERE order_id = $1 AND partner_id = $2 AND status <> 'cancelled'", [orderId, next.id])) throw new AppError('CONFLICT', 'That partner already supplies part of this order.');
  if (b.netPricePaise > part.items_paise && me(c).role !== 'owner') throw new AppError('APPROVAL_REQUIRED', 'This costs more than the customer pays. Only the owner may approve it.');

  const paid = order.paid_paise > 0;
  const previous = found(await one(q, 'SELECT status FROM partners WHERE id = $1', [part.partner_id]));
  const moveWorkshop = order.workshop_partner_id === part.partner_id && previous.status !== 'active';
  const s = await settings(q);
  if ((order.service === 'delivery' || s.disclose_seller_details || moveWorkshop) && !b.customerApproval) throw new AppError('REASON_REQUIRED', 'The customer will see a different service partner. Record their approval in customerApproval.');

  const lines = await rows(q, 'SELECT * FROM order_lines WHERE part_id = $1 ORDER BY id', [partId]);
  await releaseStock(q, partId);
  const oldNet = lines.reduce((n, l) => n + l.unit_net_paise * l.qty, 0);
  const offerIds: string[] = [];
  for (const l of lines) {
    const unitNet = Math.round((b.netPricePaise * (l.unit_net_paise / oldNet)));
    let offer = await one(q, 'SELECT * FROM offers WHERE partner_id = $1 AND product_id = $2 FOR UPDATE', [next.id, l.product_id]);
    if (offer) {
      if (offer.status === 'rejected' || offer.on_hand - offer.reserved < l.qty) throw new AppError('OUT_OF_STOCK', 'The backup partner does not show enough stock.', { sku: l.sku });
    } else {
      // A one-off purchase from a supplier who does not list this item: recorded so the real source stays traceable.
      offer = (await one(q, "INSERT INTO offers (id, partner_id, product_id, net_paise, on_hand, status) VALUES ($1,$2,$3,$4,$5,'paused') RETURNING *", [uuid(), next.id, l.product_id, unitNet, l.qty]))!;
    }
    await q.query('UPDATE offers SET reserved = reserved + $2 WHERE id = $1', [offer.id, l.qty]);
    await q.query('UPDATE order_lines SET partner_id = $2, offer_id = $3, unit_net_paise = $4 WHERE id = $1', [l.id, next.id, offer.id, unitNet]);
    offerIds.push(offer.id);
  }
  await touchStock(q, offerIds);
  const status = paid ? 'placed' : 'reserved';
  await q.query('UPDATE order_parts SET partner_id = $2, status = $3, reject_reason = NULL, collect_code = NULL, ready_by = $4, accept_by = $5, held = false, accepted_at = NULL, ready_at = NULL WHERE id = $1',
    [partId, next.id, status, part.ready_by, paid ? plusMinutes(new Date(), next.sla_minutes) : null]);
  if (moveWorkshop) {
    await q.query('UPDATE orders SET workshop_partner_id = $2 WHERE id = $1', [orderId, next.id]);
    await q.query("UPDATE jobs SET partner_id = $2 WHERE order_id = $1 AND status NOT IN ('completed','cancelled')", [orderId, next.id]);
  }
  await q.query("DELETE FROM tasks WHERE order_id = $1 AND (part_id = $2 OR $3) AND status IN ('open','assigned') AND NOT EXISTS (SELECT 1 FROM task_proofs pr WHERE pr.task_id = tasks.id)", [orderId, partId, moveWorkshop]);
  const before = order.status;
  const after = await recompute(q, orderId);
  await refreshBill(q, orderId);
  if (paid) {
    await planFulfilment(q, orderId);
    await allocate(q, orderId, 'reassigned');
    if (part.status !== 'rejected') await partnerEvent(q, part.partner_id, 'order_cancelled', `Order ${order.number} was moved. Do not prepare it.`, { partId, orderNumber: order.number, needsAck: true });
    await partnerEvent(q, next.id, 'new_order', `New paid order ${order.number}. Accept it.`, { partId, orderNumber: order.number });
  } else if (after === 'awaiting_payment' && before !== 'awaiting_payment') {
    await q.query('UPDATE orders SET hold_expires_at = $2 WHERE id = $1', [orderId, plusMinutes(new Date(), s.hold_minutes)]);
    await notify(q, order.user_id, 'stock_confirmed', `Order ${order.number} is in stock. Pay within ${s.hold_minutes} minutes to confirm it.`);
  }
  await clearExceptions(q, orderId, me(c).id, `Moved to ${next.legal_name}: ${b.reason}`, partId);
  await orderEvent(q, orderId, 'reassigned', `Moved from partner ${part.partner_id} to ${next.id}: ${b.reason}`, actor(c), { partId, internal: true });
  await orderEvent(q, orderId, 'arrangement_updated', 'We updated the service arrangement for your order. Your price is unchanged.', actor(c));
  await audit(q, actor(c), 'order.reassigned', 'order', orderId, { partId, from: part.partner_id, to: next.id, netPaise: b.netPricePaise, was: part.net_paise, customerApproval: b.customerApproval ?? null }, b.reason);
}

// ---------------------------------------------------------------- people
const staffView = (u: any) => ({ id: u.id, phone: u.phone, name: u.name, role: u.role, active: u.active, refundLimitPaise: u.refund_limit_paise });
/** Drivers and technicians sign in with a phone code; everyone else needs a password and an authenticator. */
const usesPhoneCode = (role: string) => role === 'driver' || role === 'technician';

/** Rows of a product CSV that can be saved, and why the others cannot. */
export async function readProducts(input: string) {
  const table = parseCsv(input);
  const header = (table[0] ?? []).map((h) => h.trim().replace(/^\uFEFF/, ''));
  if (table.length > 5001) throw new AppError('VALIDATION', 'Import at most 5000 rows at a time.');
  const errors: { row: number; message: string }[] = [];
  const brands = new Set((await rows(db, 'SELECT id FROM brands')).map((r) => r.id));
  const good: Record<string, any>[] = [];
  table.slice(1).forEach((values, i) => {
    const r = productRow(header, values);
    if (r.body && !brands.has(r.body.brandId)) errors.push({ row: i + 2, message: `unknown brand ${r.body.brandId}` });
    else if (r.body) good.push(r.body);
    else errors.push({ row: i + 2, message: r.error! });
  });
  const existing = new Set((await rows(db, 'SELECT sku FROM products WHERE sku = ANY($1)', [good.map((g) => g.sku)])).map((r) => r.sku));
  return { good, errors, created: good.filter((g) => !existing.has(g.sku)).length };
}

export const adminHandlers: Handlers = {
  async aOverview() {
    const today = istDay(new Date());
    const day = "(created_at AT TIME ZONE 'Asia/Kolkata')::date = $1";
    // The range on created_at lets the index do the work; the exact day is checked after it.
    const recent = `created_at > now() - interval '2 days' AND ${day}`;
    const o = (await one(db, `SELECT count(*)::int AS orders, coalesce(sum(total_paise) FILTER (WHERE paid_paise > 0 AND status <> 'cancelled'), 0)::bigint AS gmv FROM orders WHERE ${recent}`, [today]))!;
    const open = await rows(db, "SELECT status, count(*)::int AS n FROM orders WHERE status IN ('awaiting_confirmation','confirmed','in_progress','ready','out_for_delivery') GROUP BY status");
    const done = (await one(db, "SELECT count(*)::int AS n FROM orders WHERE status IN ('fulfilled','completed') AND id IN (SELECT order_id FROM order_parts WHERE fulfilled_at > now() - interval '2 days' AND (fulfilled_at AT TIME ZONE 'Asia/Kolkata')::date = $1)", [today]))!.n;
    // Money figures are for today too: totals over all history belong in the finance report, not on every refresh.
    const since = "($1::date::timestamp AT TIME ZONE 'Asia/Kolkata')";
    const money = (await one(db, `SELECT coalesce((SELECT sum(credit_paise - debit_paise) FROM ledger_entries WHERE account = 'platform_commission' AND created_at >= ${since}), 0)::bigint AS earned,
      coalesce((SELECT sum(p.items_paise - p.net_paise) FROM settlements s JOIN order_parts p ON p.id = s.part_id WHERE s.status = 'settled' AND s.settled_at >= ${since}), 0)::bigint AS settled,
      coalesce((SELECT sum(amount_paise) FROM refunds WHERE status = 'processed' AND processed_at >= ${since}), 0)::bigint AS refunds,
      (SELECT count(*) FROM jobs WHERE date = $1::date AND status <> 'cancelled')::int AS visits,
      (SELECT count(*) FROM exceptions WHERE status = 'open')::int AS exceptions,
      (SELECT count(*) FROM tickets WHERE status IN ('open','in_progress'))::int AS tickets`, [today]))!;
    const n = (status: string) => open.find((x) => x.status === status)?.n ?? 0;
    return {
      date: today, ordersToday: o.orders, awaitingConfirmation: n('awaiting_confirmation'), unfulfilled: n('confirmed') + n('in_progress') + n('ready') + n('out_for_delivery'), completedToday: done,
      gmvTodayPaise: Number(o.gmv), commissionEarnedPaise: Number(money.earned), commissionSettledPaise: Number(money.settled), refundsPaise: Number(money.refunds),
      serviceVisitsToday: money.visits, openExceptions: money.exceptions, openTickets: money.tickets,
    };
  },

  async aPartners(c) {
    const ids = await rows(db, 'SELECT id FROM partners WHERE ($1::text IS NULL OR status = $1) ORDER BY id LIMIT 500', [c.query.status ?? null]);
    return { items: await partnerViews(db, ids.map((r) => r.id)) };
  },
  aPartner: (c) => partnerById(uuidParam(c)),
  async aPartnerAdd(c) {
    const id = uuid();
    await tx(async (q) => {
      const cols = { id, ...(await partnerColumns(q, c.body)) };
      const names = Object.keys(cols);
      await q.query(`INSERT INTO partners (${names.join(', ')}) VALUES (${names.map((_, i) => `$${i + 1}`).join(', ')})`, Object.values(cols));
      await audit(q, actor(c), 'partner.added', 'partner', id, c.body);
    });
    return partnerById(id);
  },
  async aPartnerUpdate(c) {
    const id = uuidParam(c);
    await tx(async (q) => {
      const before = found(await one(q, 'SELECT * FROM partners WHERE id = $1 FOR UPDATE', [id]));
      const cols = await partnerColumns(q, c.body);
      const names = Object.keys(cols);
      if (!names.length) return;
      // Where money goes is the owner's decision.
      if ('payout_account_ref' in cols && cols.payout_account_ref !== before.payout_account_ref && me(c).role !== 'owner') throw new AppError('FORBIDDEN', 'Only the owner may change the payout account.');
      await q.query(`UPDATE partners SET ${names.map((n, i) => `${n} = $${i + 2}`).join(', ')} WHERE id = $1`, [id, ...Object.values(cols)]);
      await audit(q, actor(c), 'partner.updated', 'partner', id, { before: Object.fromEntries(names.map((n) => [n, before[n]])), after: cols });
    });
    return partnerById(id);
  },
  async aPartnerDoc(c) {
    const id = uuidParam(c);
    found(await one(db, 'SELECT 1 FROM partners WHERE id = $1', [id]));
    await ownFiles(me(c).id, null, [c.body.fileId]);
    await tx(async (q) => {
      await q.query('INSERT INTO partner_documents (id, partner_id, file_id, kind) VALUES ($1,$2,$3,$4)', [uuid(), id, c.body.fileId, c.body.kind]);
      await audit(q, actor(c), 'partner.document', 'partner', id, c.body);
    });
    return partnerById(id);
  },
  async aPartnerStatus(c) {
    const id = uuidParam(c);
    const { status, reason } = c.body;
    await tx(async (q) => {
      const before = found(await one(q, 'SELECT status, checks FROM partners WHERE id = $1 FOR UPDATE', [id]));
      if (status === 'suspended' && !reason) throw new AppError('REASON_REQUIRED');
      if (status === 'active' && ['draft', 'pending_review'].includes(before.status)) {
        const missing = PARTNER_CHECKS.filter((k) => before.checks[k] !== true);
        if (missing.length) throw new AppError('APPROVAL_REQUIRED', 'Tick every verification check before this partner goes live.', { missing });
      }
      await q.query('UPDATE partners SET status = $2 WHERE id = $1', [id, status]);
      await relist(q, id);
      await audit(q, actor(c), 'partner.status', 'partner', id, { from: before.status, to: status }, reason);
    });
    return partnerById(id);
  },
  async aPartnerUser(c) {
    const id = uuidParam(c);
    const { phone, name } = c.body;
    await tx(async (q) => {
      found(await one(q, 'SELECT 1 FROM partners WHERE id = $1', [id]));
      const existing = await one(q, "SELECT * FROM users WHERE phone = $1 AND audience = 'partner' AND deleted_at IS NULL", [phone]);
      if (existing && existing.partner_id !== id) throw new AppError('CONFLICT', 'That phone already belongs to another partner.');
      if (existing) await q.query("UPDATE users SET active = true, role = 'dealer', name = $2 WHERE id = $1", [existing.id, name]);
      else await q.query("INSERT INTO users (id, phone, audience, role, partner_id, name) VALUES ($1,$2,'partner','dealer',$3,$4)", [uuid(), phone, id, name]);
      await audit(q, actor(c), 'partner.user_invited', 'partner', id, { phone, name });
    });
    return partnerById(id);
  },
  async aPartnerUserOff(c) {
    const id = uuidParam(c);
    const userId = uuidParam(c, 'userId');
    await tx(async (q) => {
      found(await one(q, 'UPDATE users SET active = false WHERE id = $1 AND partner_id = $2 RETURNING id', [userId, id]));
      await revokeSessions(q, 'user_id', userId);
      await audit(q, actor(c), 'partner.user_removed', 'partner', id, { userId });
    });
    return { ok: true };
  },

  async aAssignments(c) {
    const list = await rows(db, `SELECT a.*, p.legal_name FROM brand_assignments a JOIN partners p ON p.id = a.partner_id ${c.query.history ? '' : 'WHERE a.to_at IS NULL'} ORDER BY a.city, a.brand_id, a.from_at DESC LIMIT 1000`);
    return { items: list.map(assignmentView) };
  },
  async aAssign(c) {
    const b = c.body;
    const id = await tx(async (q) => {
      found(await one(q, 'SELECT 1 FROM brands WHERE id = $1 FOR UPDATE', [b.brandId]));
      const partner = found(await one(q, "SELECT * FROM partners WHERE id = $1 AND status = 'active'", [b.partnerId]));
      const current = await one(q, 'SELECT * FROM brand_assignments WHERE brand_id = $1 AND city = $2 AND to_at IS NULL', [b.brandId, b.city]);
      if (current?.locked || b.locked) {
        if (me(c).role !== 'owner') throw new AppError('BRAND_LOCKED');
        if (current?.locked && !b.reason) throw new AppError('REASON_REQUIRED');
      }
      if (current) await q.query('UPDATE brand_assignments SET to_at = now() WHERE id = $1', [current.id]);
      const newId = uuid();
      await q.query('INSERT INTO brand_assignments (id, brand_id, city, partner_id, locked, created_by, reason) VALUES ($1,$2,$3,$4,$5,$6,$7)', [newId, b.brandId, b.city, partner.id, b.locked ?? current?.locked ?? false, me(c).id, b.reason ?? null]);
      await repriceMany(q, { brandId: b.brandId });
      await audit(q, actor(c), 'brand.assigned', 'brand', b.brandId, { city: b.city, from: current?.partner_id ?? null, to: partner.id, locked: b.locked ?? current?.locked ?? false }, b.reason);
      return newId;
    });
    return assignmentView((await one(db, 'SELECT a.*, p.legal_name FROM brand_assignments a JOIN partners p ON p.id = a.partner_id WHERE a.id = $1', [id]))!);
  },
  async aBrandAdd(c) {
    const b = c.body;
    return tx(async (q) => {
      const row = (await one(q, `INSERT INTO brands (id, name, tagline, sort_rank, active) VALUES ($1,$2,$3,coalesce($4,100),coalesce($5,true))
        ON CONFLICT (id) DO UPDATE SET name = $2, tagline = coalesce($3, brands.tagline), sort_rank = coalesce($4, brands.sort_rank), active = coalesce($5, brands.active) RETURNING *`,
        [b.id, b.name, b.tagline ?? null, b.sortRank ?? null, b.active ?? null]))!;
      await repriceMany(q, { brandId: b.id });
      await audit(q, actor(c), 'brand.saved', 'brand', b.id, b);
      return { id: row.id, name: row.name, tagline: row.tagline, sortRank: row.sort_rank, active: row.active };
    });
  },

  async aProducts(c) {
    const { limit, after } = page(c);
    const list = await rows(db, `SELECT * FROM products WHERE ($1::uuid IS NULL OR id > $1) AND ($2::text IS NULL OR segment = $2) AND ($3::text IS NULL OR brand_id = $3)
      AND ${like("lower(sku || ' ' || name || ' ' || size_label)", 4)} ORDER BY id LIMIT $5`, [after, c.query.segment ?? null, c.query.brandId ?? null, c.query.q ?? null, limit + 1]);
    const p = paged(list, limit, (x) => [x.id]);
    return { items: p.items.map(productView), nextCursor: p.nextCursor };
  },
  async aProductAdd(c) {
    return tx(async (q) => {
      if (!(await one(q, 'SELECT 1 FROM products WHERE sku = $1', [c.body.sku])) && !c.body.mrpPaise) throw new AppError('VALIDATION', 'A new product needs its MRP.');
      const { before, after } = await saveProduct(q, c.body);
      await audit(q, actor(c), before ? 'product.updated' : 'product.added', 'product', after.id, { before: before ? productView(before) : null, after: c.body });
      return productView(after);
    });
  },
  async aProductImport(c) {
    // Saving straight away skips the approval step, so only the owner may do it. Others stage the file.
    if (!c.body.dryRun && me(c).role !== 'owner') throw new AppError('APPROVAL_REQUIRED', 'Stage the file for the owner to approve.');
    const { good, errors, created } = await readProducts(c.body.csv);
    if (!c.body.dryRun && good.length) {
      await tx(async (q) => {
        for (const body of good) await saveProduct(q, body);
        await audit(q, actor(c), 'product.imported', 'product', null, { rows: good.length, rejected: errors.length });
      });
    }
    return { valid: good.length, created, updated: good.length - created, errors: errors.slice(0, 200) };
  },

  async aOffers(c) {
    const { limit, after } = page(c);
    const list = await offerViews(db, `WHERE ($1::uuid IS NULL OR o.id > $1) AND ($2::uuid IS NULL OR o.partner_id = $2) AND ($3::text IS NULL OR o.status = $3)
      AND ${like("lower(p.sku || ' ' || p.name || ' ' || p.size_label)", 4)} ORDER BY o.id LIMIT $5`, [after, c.query.partnerId ?? null, c.query.status ?? null, c.query.q ?? null, limit + 1]);
    const p = paged(list, limit, (x) => [x.id]);
    return { items: p.items, nextCursor: p.nextCursor };
  },
  async aOfferUpdate(c) {
    const id = uuidParam(c);
    const b = c.body;
    await tx(async (q) => {
      const before = found(await one(q, 'SELECT o.*, p.mrp_paise FROM offers o JOIN products p ON p.id = o.product_id WHERE o.id = $1 FOR UPDATE OF o', [id]));
      if (b.overridePaise != null) {
        if (!b.reason) throw new AppError('REASON_REQUIRED');
        if (b.overridePaise > before.mrp_paise) throw new AppError('VALIDATION', 'The price cannot be above MRP.');
      }
      await q.query(`UPDATE offers SET status = coalesce($2, status), net_paise = coalesce($3, net_paise), sell_at_mrp = coalesce($4, sell_at_mrp),
        override_paise = CASE WHEN $5 THEN $6::bigint ELSE override_paise END, proposed_net_paise = CASE WHEN $3::bigint IS NULL THEN proposed_net_paise ELSE NULL END WHERE id = $1`,
        [id, b.status ?? null, b.netPricePaise ?? null, b.sellAtMrp ?? null, b.overridePaise !== undefined, b.overridePaise ?? null]);
      await reprice(q, { offerIds: [id] });
      await audit(q, actor(c), 'offer.updated', 'offer', id, { before: { status: before.status, netPaise: before.net_paise, overridePaise: before.override_paise, pricePaise: before.price_paise, sellAtMrp: before.sell_at_mrp }, after: b }, b.reason);
    });
    return found((await offerViews(db, 'WHERE o.id = $1', [id]))[0]);
  },

  async aRules() {
    return { items: (await rows(db, 'SELECT * FROM price_rules ORDER BY active DESC, created_at DESC LIMIT 500')).map(ruleView) };
  },
  async aRuleAdd(c) {
    const r = ruleFrom(c.body);
    // Operations can only propose; the rule takes effect when the owner approves, and not before its start date.
    const status = me(c).role === 'owner' ? 'approved' : 'proposed';
    const from = c.body.effectiveFrom ? new Date(c.body.effectiveFrom) : new Date();
    const now = status === 'approved' && from <= new Date();
    return tx(async (q) => {
      const row = (await one(q, 'INSERT INTO price_rules (id, scope, brand_id, product_id, min_net_paise, max_net_paise, mode, value, created_by, status, effective_from, applied) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12) RETURNING *',
        [r.id, r.scope, r.brand_id, r.product_id, r.min_net_paise, r.max_net_paise, r.mode, r.value, me(c).id, status, from, now]))!;
      const repriced = now ? await repriceMany(q, ruleFilter(r)) : 0;
      await audit(q, actor(c), 'price_rule.added', 'price_rule', r.id, c.body);
      return { rule: ruleView(row), repriced };
    });
  },
  async aRuleOff(c) {
    const id = uuidParam(c);
    return tx(async (q) => {
      const row = found(await one(q, 'UPDATE price_rules SET active = false WHERE id = $1 AND active RETURNING *', [id]));
      const repriced = await repriceMany(q, ruleFilter(row));
      await audit(q, actor(c), 'price_rule.retired', 'price_rule', id, ruleView(row));
      return { repriced };
    });
  },
  async aRulePreview(c) {
    const rule = ruleFrom(c.body);
    const rules = [rule, ...(await activeRules(db))];
    const s = await settings();
    const f = ruleFilter(rule) as { productIds?: string[]; brandId?: string };
    const offers = await rows(db, `SELECT o.product_id, p.brand_id, p.sku, o.net_paise, p.mrp_paise, o.override_paise, o.sell_at_mrp, o.price_paise
      FROM offers o JOIN products p ON p.id = o.product_id WHERE ($1::uuid[] IS NULL OR o.product_id = ANY($1)) AND ($2::text IS NULL OR p.brand_id = $2) LIMIT 20000`, [f.productIds ?? null, f.brandId ?? null]);
    const changes = offers.map((o) => ({ sku: o.sku, netPaise: o.net_paise, oldPricePaise: o.price_paise, newPricePaise: priceFor(rules, o, s.min_margin_paise).price })).filter((x) => x.newPricePaise !== x.oldPricePaise);
    return { affected: changes.length, sample: changes.slice(0, 10) };
  },

  async aSettings() {
    const stored = new Map((await rows(db, 'SELECT * FROM settings')).map((r) => [r.key, r]));
    return { items: Object.entries(DEFAULTS).map(([key, value]) => ({ key, value: stored.get(key)?.value ?? value, updatedAt: (stored.get(key)?.updated_at ?? new Date(0)).toISOString() })) };
  },
  async aSettingSet(c) {
    const key = c.params.key as SettingKey;
    if (!Object.hasOwn(DEFAULTS, key)) throw new AppError('NOT_FOUND', 'No such setting.');
    const { value, reason } = c.body;
    const sample = key === 'banners' ? [{ title: '', body: '', link: null }] : DEFAULTS[key];
    if (!sameShape(sample, value)) throw new AppError('VALIDATION', 'That value does not have the shape this setting needs.');
    if (key === 'conditions_enabled' && (value as string[]).some((v) => !(CONDITIONS as readonly string[]).includes(v))) throw new AppError('VALIDATION', 'Unknown condition.');
    await tx(async (q) => {
      const before = await one(q, 'SELECT value FROM settings WHERE key = $1', [key]);
      await q.query('INSERT INTO settings (key, value, updated_by) VALUES ($1,$2,$3) ON CONFLICT (key) DO UPDATE SET value = $2, updated_by = $3, updated_at = now()', [key, JSON.stringify(value), me(c).id]);
      await audit(q, actor(c), 'setting.changed', 'setting', key, { before: before?.value ?? DEFAULTS[key], after: value }, reason);
      forgetSettings();
      if (['min_margin_paise', 'conditions_enabled', 'stock_stale_hours'].includes(key)) await repriceMany(q, {});
    });
    forgetSettings();
    return { ok: true };
  },

  async aLocalities() {
    return { items: await rows(db, 'SELECT id, city, name, pin, lat, lng, active FROM localities ORDER BY city, name LIMIT 5000') };
  },
  async aLocalitySet(c) {
    const b = c.body;
    const id = c.params.id!;
    if (!/^[a-z0-9-]{2,40}$/.test(id)) throw new AppError('VALIDATION', 'Use a short id of small letters, numbers and dashes.');
    await tx(async (q) => {
      await q.query('INSERT INTO localities (id, city, name, pin, lat, lng, active) VALUES ($1,$2,$3,$4,$5,$6,coalesce($7,true)) ON CONFLICT (id) DO UPDATE SET city = $2, name = $3, pin = $4, lat = $5, lng = $6, active = coalesce($7, localities.active)',
        [id, b.city, b.name, b.pin, b.lat, b.lng, b.active ?? null]);
      await audit(q, actor(c), 'locality.saved', 'locality', id, b);
    });
    return { ok: true };
  },

  async aOrders(c) {
    const { limit, after } = page(c);
    const text = c.query.q ? String(c.query.q) : null;
    const ids = await rows(db, `SELECT o.id FROM orders o WHERE ($1::uuid IS NULL OR o.id < $1) AND ($2::text IS NULL OR o.status = $2) AND ($3::boolean IS NULL OR o.attention = $3)
      AND ($4::text IS NULL OR o.number = upper($4) OR o.user_id IN (SELECT id FROM users WHERE phone = $4 AND audience = 'customer' AND deleted_at IS NULL)) ORDER BY o.id DESC LIMIT $5`,
      [after, c.query.status ?? null, c.query.attention ?? null, text, limit + 1]);
    const p = paged(ids, limit, (x) => [x.id]);
    return { items: await orderViews(db, p.items.map((x) => x.id)), nextCursor: p.nextCursor };
  },
  aOrder: (c) => orderById(uuidParam(c)),
  async aReassign(c) {
    const id = uuidParam(c);
    const partId = uuidParam(c, 'partId');
    await tx((q) => reassign(c, q, id, partId));
    return orderById(id);
  },
  async aCancel(c) {
    const id = uuidParam(c);
    await tx(async (q) => {
      const order = await lockOrder(q, id);
      await cancelParts(q, order, c.body.reason, actor(c), c.body.subOrderId);
      await clearExceptions(q, id, me(c).id, `Cancelled: ${c.body.reason}`, c.body.subOrderId);
      await audit(q, actor(c), 'order.cancelled', 'order', id, { subOrderId: c.body.subOrderId ?? null }, c.body.reason);
    });
    return orderById(id);
  },
  async aComplete(c) {
    const id = uuidParam(c);
    await tx(async (q) => {
      const order = await lockOrder(q, id);
      if (order.status !== 'fulfilled') throw new AppError('INVALID_STATE', 'Only a fulfilled order can be closed.');
      await q.query("UPDATE order_parts SET status = 'completed' WHERE order_id = $1 AND status = 'fulfilled'", [id]);
      await recompute(q, id);
      await orderEvent(q, id, 'completed', 'Your order is complete.', actor(c));
      await audit(q, actor(c), 'order.completed', 'order', id);
    });
    return orderById(id);
  },

  async aExceptions(c) {
    const list = await rows(db, `SELECT e.*, o.number FROM exceptions e LEFT JOIN orders o ON o.id = e.order_id WHERE e.status = $1 AND ($2::text IS NULL OR e.kind = $2) ORDER BY array_position(ARRAY['high','medium','low'], e.severity), e.due_at, e.id LIMIT 500`, [c.query.status ?? 'open', c.query.kind ?? null]);
    return { items: list.map((e) => ({ id: e.id, kind: e.kind, orderId: e.order_id, orderNumber: e.number, subOrderId: e.part_id, detail: e.detail, status: e.status, createdAt: e.created_at.toISOString(), resolution: e.resolution, severity: e.severity, assigneeId: e.assignee_id, dueAt: iso(e.due_at) })) };
  },
  async aExceptionResolve(c) {
    const id = uuidParam(c);
    await tx(async (q) => {
      const e = found(await one(q, "UPDATE exceptions SET status = 'resolved', resolution = $2, resolved_by = $3, resolved_at = now() WHERE id = $1 AND status = 'open' RETURNING *", [id, c.body.resolution, me(c).id]));
      if (e.order_id) await q.query("UPDATE orders SET attention = EXISTS (SELECT 1 FROM exceptions WHERE order_id = $1 AND status = 'open') WHERE id = $1", [e.order_id]);
      await audit(q, actor(c), 'exception.resolved', 'exception', id, { kind: e.kind }, c.body.resolution);
    });
    return { ok: true };
  },

  async aCustomers(c) {
    const { limit, after } = page(c);
    // A phone number or the start of a name: each has its own index.
    const text = c.query.q ? String(c.query.q) : null;
    const phone = text && /^\+\d{8,15}$/.test(text) ? text : null;
    const name = text && !phone ? `${text.toLowerCase().replace(/[%_\\]/g, "\\$&")}%` : null;
    const list = await rows(db, `SELECT u.id, u.name, u.phone, u.created_at, u.consent_whatsapp,
      (SELECT count(*)::int FROM orders o WHERE o.user_id = u.id) AS orders,
      coalesce((SELECT sum(paid_paise - refunded_paise) FROM orders o WHERE o.user_id = u.id), 0)::bigint AS spent
      FROM users u WHERE u.audience = 'customer' AND u.deleted_at IS NULL AND ($1::uuid IS NULL OR u.id < $1) ${phone ? 'AND u.phone = $2' : name ? 'AND lower(u.name) LIKE $2' : 'AND $2::text IS NULL'}
      ORDER BY u.id DESC LIMIT $3`, [after, phone ?? name, limit + 1]);
    const p = paged(list, limit, (x) => [x.id]);
    return { items: p.items.map((u) => ({ id: u.id, name: u.name, phone: u.phone, createdAt: u.created_at.toISOString(), orders: u.orders, spentPaise: Number(u.spent), consentWhatsapp: u.consent_whatsapp })), nextCursor: p.nextCursor };
  },

  async aStaffDirectory() {
    return { items: (await rows(db, "SELECT id, name, role, active FROM users WHERE audience = 'staff' AND deleted_at IS NULL ORDER BY name LIMIT 500")).map((u) => ({ id: u.id, name: u.name, role: u.role, active: u.active })) };
  },
  async aStaff() {
    return { items: (await rows(db, "SELECT * FROM users WHERE audience = 'staff' AND deleted_at IS NULL ORDER BY id LIMIT 500")).map(staffView) };
  },
  async aStaffAdd(c) {
    const b = c.body;
    const password = usesPhoneCode(b.role) ? null : token(12);
    const totpSecret = usesPhoneCode(b.role) ? null : newTotpSecret();
    const passwordHash = password ? await hashPassword(password) : null;
    const staff = await tx(async (q) => {
      const row = await one(q, `INSERT INTO users (id, phone, audience, role, name, password_hash, totp_secret) VALUES ($1,$2,'staff',$3,$4,$5,$6) ON CONFLICT (phone, audience) WHERE deleted_at IS NULL DO NOTHING RETURNING *`,
        [uuid(), b.phone, b.role, b.name, passwordHash, totpSecret]);
      if (!row) throw new AppError('CONFLICT', 'That phone already has a staff account.');
      await audit(q, actor(c), 'staff.added', 'user', row.id, { role: b.role, name: b.name });
      return row;
    });
    return { staff: staffView(staff), password, totpSecret };
  },
  async aStaffSet(c) {
    const id = uuidParam(c);
    const { active, role, refundLimitPaise } = c.body;
    if (id === me(c).id && (active === false || role)) throw new AppError('INVALID_STATE', 'You cannot change your own access.');
    await tx(async (q) => {
      const before = found(await one(q, "SELECT role, active, password_hash FROM users WHERE id = $1 AND audience = 'staff' FOR UPDATE", [id]));
      if (role && usesPhoneCode(before.role) !== usesPhoneCode(role)) throw new AppError('INVALID_STATE', 'Phone-code and password roles cannot be swapped. Add the person again.');
      await q.query('UPDATE users SET active = coalesce($2, active), role = coalesce($3, role), refund_limit_paise = CASE WHEN $4 THEN $5::bigint ELSE refund_limit_paise END WHERE id = $1',
        [id, active ?? null, role ?? null, refundLimitPaise !== undefined, refundLimitPaise ?? null]);
      // A new role or a switched-off account signs in again, so old tokens cannot keep old rights.
      if (active === false || (role && role !== before.role)) await revokeSessions(q, 'user_id', id);
      await audit(q, actor(c), 'staff.updated', 'user', id, { before: { role: before.role, active: before.active }, after: c.body });
    });
    return { ok: true };
  },
  async aAudit(c) {
    const { limit, after } = page(c);
    const list = await rows(db, 'SELECT * FROM audit_events WHERE ($1::uuid IS NULL OR id < $1) AND ($2::text IS NULL OR entity = $2) AND ($3::text IS NULL OR entity_id = $3) ORDER BY id DESC LIMIT $4',
      [after, c.query.entity ?? null, c.query.entityId ?? null, limit + 1]);
    const p = paged(list, limit, (x) => [x.id]);
    return { items: p.items.map((a) => ({ id: a.id, at: a.created_at.toISOString(), actorId: a.actor_id, actorRole: a.actor_role, action: a.action, entity: a.entity, entityId: a.entity_id, reason: a.reason, detail: a.detail })), nextCursor: p.nextCursor };
  },
};

export function assignmentView(a: any) {
  return { id: a.id, brandId: a.brand_id, city: a.city, partnerId: a.partner_id, partnerName: a.legal_name, locked: a.locked, paused: a.paused, from: a.from_at.toISOString(), to: iso(a.to_at) };
}
