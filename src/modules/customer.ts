import { AppError } from '../contract/errors.ts';
import { db, one, rows, tx } from '../lib/db.ts';
import { found, me, uuidParam, type Ctx, type Handlers } from '../lib/http.ts';
import { code, uuid } from '../lib/ids.ts';
import { audit } from '../lib/records.ts';
import { settings } from '../lib/settings.ts';
import { sizeKey } from '../lib/size.ts';
import { addMonths, istDay } from '../lib/time.ts';
import { publicUser, revokeSessions } from './auth.ts';
import { fitSizes, productsByIds, productView } from './catalogue.ts';

export const addressView = (a: any) => ({ id: a.id, label: a.label, name: a.name, phone: a.phone, line: a.line, landmark: a.landmark, localityId: a.locality_id, pin: a.pin, lat: a.lat, lng: a.lng });
const vehicleView = (v: any) => ({ id: v.id, variantId: v.variant_id, label: v.label, segment: v.segment, year: v.year, plate: v.plate, odometerKm: v.odometer_km, frontSize: v.front_size, rearSize: v.rear_size });
const addressArgs = (b: any) => [b.label, b.name, b.phone, b.line, b.landmark ?? null, b.localityId ?? null, b.pin, b.lat ?? null, b.lng ?? null];

export async function cartLines(userId: string) {
  return rows<{ product_id: string; qty: number }>(db, 'SELECT product_id, qty FROM cart_items WHERE user_id = $1 ORDER BY updated_at, product_id', [userId]);
}

export function cartWarnings(lines: { product: any; qty: number }[], sizes: string[]) {
  const w: { code: string; message: string }[] = [];
  const tyres = lines.filter((l) => l.product.type === 'tyre');
  if (new Set(tyres.map((l) => l.product.size)).size > 1) w.push({ code: 'mixed_sizes', message: 'These tyres are different sizes. Check that they are meant for the same vehicle.' });
  else if (tyres.length > 1) w.push({ code: 'mixed_tyres', message: 'You are mixing different tyres. Keep the same tyre on both wheels of an axle.' });
  if (sizes.length && tyres.some((l) => l.product.fit === 'no')) w.push({ code: 'not_your_size', message: 'Some tyres are not the listed size for your vehicle.' });
  if (lines.some((l) => l.product.availability === 'needs_confirmation')) w.push({ code: 'needs_confirmation', message: 'One item needs a stock check. You pay only after the service partner confirms.' });
  if (lines.some((l) => l.product.availability === 'out_of_stock')) w.push({ code: 'out_of_stock', message: 'One item is out of stock.' });
  return w;
}

async function cart(c: Ctx) {
  const userId = me(c).id;
  const lines = await cartLines(userId);
  const sizes = await fitSizes(db, userId, undefined, c.query?.vehicleId);
  const products = new Map((await productsByIds(db, lines.map((l) => l.product_id))).map((r) => [r.id, productView(r, sizes)]));
  const full = lines.filter((l) => products.has(l.product_id)).map((l) => ({ product: products.get(l.product_id)!, qty: l.qty }));
  return {
    lines: full,
    count: full.reduce((n, l) => n + l.qty, 0),
    tyresPaise: full.reduce((n, l) => n + (l.product.price?.pricePaise ?? 0) * l.qty, 0),
    warnings: cartWarnings(full, sizes),
  };
}

export const customerHandlers: Handlers = {
  async profile(c) {
    const u = await one(db, 'SELECT * FROM users WHERE id = $1', [me(c).id]);
    const s = await settings();
    const used = await one(db, "SELECT 1 FROM promo_redemptions WHERE user_id = $1 AND promo = 'first_fitting' AND state <> 'released'", [u.id]);
    return { user: publicUser(u), email: u.email, gstin: u.gstin, consent: { push: u.consent_push, whatsapp: u.consent_whatsapp, sms: u.consent_sms, marketing: u.consent_marketing }, firstFittingFree: s.first_fitting_free && !used };
  },
  async profileUpdate(c) {
    const b = c.body;
    await db.query(`UPDATE users SET name = coalesce($2, name), email = coalesce($3, email), lang = coalesce($4, lang), consent_push = coalesce($5, consent_push),
      consent_whatsapp = coalesce($6, consent_whatsapp), consent_sms = coalesce($7, consent_sms), consent_marketing = coalesce($8, consent_marketing), gstin = coalesce($9, gstin) WHERE id = $1`,
      [me(c).id, b.name ?? null, b.email ?? null, b.lang ?? null, b.push ?? null, b.whatsapp ?? null, b.sms ?? null, b.marketing ?? null, b.gstin ?? null]);
    return { ok: true };
  },
  async accountDelete(c) {
    const userId = me(c).id;
    await tx(async (q) => {
      const open = await one(q, "SELECT 1 FROM orders WHERE user_id = $1 AND status NOT IN ('completed','cancelled','expired','fulfilled')", [userId]);
      if (open) throw new AppError('INVALID_STATE', 'Finish or cancel your open orders first.');
      // Orders and invoices stay as the law requires; everything that identifies the person goes.
      for (const t of ['cart_items', 'wishlist', 'stock_alerts', 'reminders', 'tyre_checks']) await q.query(`DELETE FROM ${t} WHERE user_id = $1`, [userId]);
      await q.query("UPDATE addresses SET name = 'Removed', phone = '', line = 'Removed', landmark = NULL, lat = NULL, lng = NULL, deleted_at = now() WHERE user_id = $1", [userId]);
      await q.query("UPDATE customer_vehicles SET plate = NULL, deleted_at = now() WHERE user_id = $1", [userId]);
      await q.query("UPDATE users SET phone = 'deleted:' || id, name = NULL, email = NULL, gstin = NULL, referral_code = NULL, active = false, deleted_at = now(), consent_push = false, consent_whatsapp = false, consent_sms = false, consent_marketing = false WHERE id = $1", [userId]);
      await revokeSessions(q, 'user_id', userId);
      await audit(q, { id: userId, role: 'customer' }, 'customer.erased', 'user', userId);
    });
    return { ok: true };
  },
  async accountExport(c) {
    const id = me(c).id;
    const get = (sql: string) => rows(db, sql, [id]);
    return {
      data: {
        profile: publicUser(await one(db, 'SELECT * FROM users WHERE id = $1', [id])),
        addresses: (await get('SELECT * FROM addresses WHERE user_id = $1 AND deleted_at IS NULL')).map(addressView),
        vehicles: (await get('SELECT * FROM customer_vehicles WHERE user_id = $1 AND deleted_at IS NULL')).map(vehicleView),
        orders: await get('SELECT number, created_at, status, payment_status, service, date, slot, bill FROM orders WHERE user_id = $1 ORDER BY id'),
        tickets: await get('SELECT number, topic, status, created_at FROM tickets WHERE user_id = $1 AND partner_id IS NULL ORDER BY id'),
        tyreChecks: await get('SELECT created_at, depths, dot FROM tyre_checks WHERE user_id = $1'),
      },
    };
  },

  async addresses(c) {
    return { items: (await rows(db, 'SELECT * FROM addresses WHERE user_id = $1 AND deleted_at IS NULL ORDER BY id', [me(c).id])).map(addressView) };
  },
  async addressAdd(c) {
    const n = (await one(db, 'SELECT count(*)::int AS n FROM addresses WHERE user_id = $1 AND deleted_at IS NULL', [me(c).id]))!.n;
    if (n >= 20) throw new AppError('VALIDATION', 'Remove an address before adding another.');
    return addressView(await one(db, 'INSERT INTO addresses (id, user_id, label, name, phone, line, landmark, locality_id, pin, lat, lng) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) RETURNING *', [uuid(), me(c).id, ...addressArgs(c.body)]));
  },
  async addressUpdate(c) {
    const row = await one(db, 'UPDATE addresses SET label=$3, name=$4, phone=$5, line=$6, landmark=$7, locality_id=$8, pin=$9, lat=$10, lng=$11 WHERE id=$1 AND user_id=$2 AND deleted_at IS NULL RETURNING *', [uuidParam(c), me(c).id, ...addressArgs(c.body)]);
    return addressView(found(row));
  },
  async addressDelete(c) {
    found(await one(db, 'UPDATE addresses SET deleted_at = now() WHERE id = $1 AND user_id = $2 AND deleted_at IS NULL RETURNING id', [uuidParam(c), me(c).id]));
    return { ok: true };
  },

  async garage(c) {
    return { items: (await rows(db, 'SELECT * FROM customer_vehicles WHERE user_id = $1 AND deleted_at IS NULL ORDER BY id', [me(c).id])).map(vehicleView) };
  },
  async garageAdd(c) {
    const b = c.body;
    const s = await settings();
    const now = Number(istDay().slice(0, 4));
    if (b.year > now || b.year < now - s.vehicle_years_back) throw new AppError('VALIDATION', `Year must be between ${now - s.vehicle_years_back} and ${now}.`);
    let segment = b.segment, label = b.label, front = b.size ?? null, rear = b.size ?? null;
    if (b.variantId) {
      const v = found(await one(db, 'SELECT v.*, m.make, m.model, m.segment, m.year_from, m.year_to FROM vehicle_variants v JOIN vehicle_models m ON m.id = v.model_id WHERE v.id = $1', [b.variantId]));
      if (b.year < v.year_from || b.year > v.year_to) throw new AppError('VALIDATION', `This model was sold from ${v.year_from} to ${v.year_to}.`);
      segment = v.segment;
      label ??= `${v.make} ${v.model} ${v.name}`;
      front = v.front_size;
      rear = v.rear_size;
    } else if (!segment || !label) throw new AppError('VALIDATION', 'Give a variantId, or a segment and a label.');
    else if (front && !sizeKey(front)) throw new AppError('VALIDATION', 'That tyre size is not readable.');
    if (((await one(db, 'SELECT count(*)::int AS n FROM customer_vehicles WHERE user_id = $1 AND deleted_at IS NULL', [me(c).id]))!.n) >= 30) throw new AppError('VALIDATION', 'Remove a vehicle before adding another.');
    return vehicleView(await one(db, 'INSERT INTO customer_vehicles (id, user_id, variant_id, label, segment, year, plate, odometer_km, front_size, rear_size) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) RETURNING *',
      [uuid(), me(c).id, b.variantId ?? null, label, segment, b.year, b.plate ?? null, b.odometerKm ?? null, front, rear]));
  },
  async garageUpdate(c) {
    const row = await one(db, 'UPDATE customer_vehicles SET plate = coalesce($3, plate), odometer_km = coalesce($4, odometer_km) WHERE id = $1 AND user_id = $2 AND deleted_at IS NULL RETURNING *', [uuidParam(c), me(c).id, c.body.plate ?? null, c.body.odometerKm ?? null]);
    return vehicleView(found(row));
  },
  async garageDelete(c) {
    found(await one(db, 'UPDATE customer_vehicles SET deleted_at = now() WHERE id = $1 AND user_id = $2 AND deleted_at IS NULL RETURNING id', [uuidParam(c), me(c).id]));
    return { ok: true };
  },

  cart,
  async cartSet(c) {
    const userId = me(c).id;
    const productId = uuidParam(c, 'productId');
    const { qty } = c.body;
    if (!qty) await db.query('DELETE FROM cart_items WHERE user_id = $1 AND product_id = $2', [userId, productId]);
    else {
      const p = found(await one(db, 'SELECT segment FROM products WHERE id = $1 AND active', [productId]));
      const max = (await settings()).max_qty_by_segment[p.segment as 'passenger_car'];
      if (qty > max) throw new AppError('MAX_QUANTITY', `At most ${max} of one item.`);
      if ((await cartLines(userId)).length >= 20 && !(await one(db, 'SELECT 1 FROM cart_items WHERE user_id = $1 AND product_id = $2', [userId, productId]))) throw new AppError('MAX_QUANTITY', 'The cart is full.');
      await db.query('INSERT INTO cart_items (user_id, product_id, qty) VALUES ($1,$2,$3) ON CONFLICT (user_id, product_id) DO UPDATE SET qty = EXCLUDED.qty, updated_at = now()', [userId, productId, qty]);
    }
    return cart(c);
  },
  async cartClear(c) {
    await db.query('DELETE FROM cart_items WHERE user_id = $1', [me(c).id]);
    return { ok: true };
  },

  async wishlist(c) {
    const ids = (await rows(db, 'SELECT product_id FROM wishlist WHERE user_id = $1 ORDER BY created_at DESC LIMIT 100', [me(c).id])).map((r) => r.product_id);
    return { items: (await productsByIds(db, ids)).map((r) => productView(r)) };
  },
  async wishAdd(c) {
    await db.query('INSERT INTO wishlist (user_id, product_id) VALUES ($1,$2) ON CONFLICT DO NOTHING', [me(c).id, uuidParam(c, 'productId')]);
    return { ok: true };
  },
  async wishRemove(c) {
    await db.query('DELETE FROM wishlist WHERE user_id = $1 AND product_id = $2', [me(c).id, uuidParam(c, 'productId')]);
    return { ok: true };
  },
  async stockAlert(c) {
    await db.query('INSERT INTO stock_alerts (user_id, product_id) VALUES ($1,$2) ON CONFLICT (user_id, product_id) DO UPDATE SET notified_at = NULL', [me(c).id, uuidParam(c, 'productId')]);
    return { ok: true };
  },

  async checks(c) {
    const list = await rows(db, 'SELECT * FROM tyre_checks WHERE user_id = $1 ORDER BY id DESC LIMIT 100', [me(c).id]);
    return { items: list.map((x) => ({ id: x.id, vehicleId: x.vehicle_id, at: x.created_at.toISOString(), depthsMm: x.depths.map(Number), dot: x.dot })) };
  },
  async checkAdd(c) {
    const b = c.body;
    const x = await one(db, 'INSERT INTO tyre_checks (id, user_id, vehicle_id, depths, dot) VALUES ($1,$2,$3,$4,$5) RETURNING *', [uuid(), me(c).id, b.vehicleId ?? null, b.depthsMm, b.dot ?? null]);
    return { id: x.id, vehicleId: x.vehicle_id, at: x.created_at.toISOString(), depthsMm: x.depths.map(Number), dot: x.dot };
  },
  async reminders(c) {
    return { items: (await rows(db, 'SELECT code, since FROM reminders WHERE user_id = $1', [me(c).id])).map((r) => ({ code: r.code, since: r.since.toISOString() })) };
  },
  async reminderSet(c) {
    const codeName = String(c.params.code).slice(0, 40);
    if (c.body.on) await db.query('INSERT INTO reminders (user_id, code) VALUES ($1,$2) ON CONFLICT (user_id, code) DO UPDATE SET since = now()', [me(c).id, codeName]);
    else await db.query('DELETE FROM reminders WHERE user_id = $1 AND code = $2', [me(c).id, codeName]);
    return { ok: true };
  },
  async warranties(c) {
    const list = await rows(db, `SELECT o.id AS order_id, o.number, l.product_id, l.name, l.brand_name, l.qty, l.warranty_months, p.fulfilled_at
      FROM orders o JOIN order_parts p ON p.order_id = o.id JOIN order_lines l ON l.part_id = p.id
      WHERE o.user_id = $1 AND p.status IN ('fulfilled','completed') AND l.warranty_months > 0 ORDER BY p.fulfilled_at DESC LIMIT 200`, [me(c).id]);
    return {
      items: list.map((r) => ({ orderId: r.order_id, orderNumber: r.number, productId: r.product_id, name: r.name, brandName: r.brand_name, qty: r.qty, from: istDay(r.fulfilled_at), until: addMonths(istDay(r.fulfilled_at), r.warranty_months) })),
    };
  },
  async referral(c) {
    const u = await one(db, 'UPDATE users SET referral_code = coalesce(referral_code, $2) WHERE id = $1 RETURNING referral_code', [me(c).id, code('TY', 7)]);
    return { code: u.referral_code };
  },
};
