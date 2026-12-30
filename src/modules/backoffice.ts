// Day-to-day staff actions added after contract v1: approvals, drivers, workshop bookings, stock corrections,
// acting for a customer or partner, coupons, adjustments and triage.
import { AppError } from '../contract/errors.ts';
import { db, one, rows, tx, type Db } from '../lib/db.ts';
import { km } from '../lib/geo.ts';
import { actor, found, isUuid, me, uuidParam, type Ctx, type Handlers } from '../lib/http.ts';
import { uuid } from '../lib/ids.ts';
import { audit, enqueue, notify, orderEvent, partnerEvent } from '../lib/records.ts';
import { settings } from '../lib/settings.ts';
import { assignmentView, offerViews, orderById, productView, PRODUCT_COLUMNS, readProducts, saveProduct } from './admin.ts';
import { lockOrder } from './lifecycle.ts';
import { post } from './money.ts';
import { modifyConfirm, modifyPreview } from './orders.ts';
import { afterStock, answerStock } from './partner.ts';
import { repriceMany, ruleFilter } from './pricing.ts';
import { bookSlot } from './serviceability.ts';
import { staffTicket } from './support.ts';

const iso = (d: Date | null) => (d ? d.toISOString() : null);
const ACCOUNTS = ['supplier_payable', 'platform_commission', 'delivery_income', 'service_income', 'marketing_expense', 'refund_expense', 'gateway_clearing', 'customer_balance'];

const orderOwner = async (id: string) => found(await one(db, 'SELECT user_id FROM orders WHERE id = $1', [id])).user_id as string;
const offerById = async (id: string) => found((await offerViews(db, 'WHERE o.id = $1', [id]))[0]);
const staffMember = (q: Db, id: string) => one(q, "SELECT 1 FROM users WHERE id = $1 AND audience = 'staff' AND active AND deleted_at IS NULL", [id]);

const driverView = (u: any) => ({
  userId: u.id, name: u.name, phone: u.phone, active: u.active, licenceNumber: u.licence_number, licenceExpires: u.licence_expires, insuranceRef: u.insurance_ref,
  insuranceExpires: u.insurance_expires, vehicleType: u.vehicle_type, vehicleNumber: u.vehicle_number, available: u.available ?? true,
});
const DRIVER_SQL = "SELECT u.id, u.name, u.phone, u.active, d.licence_number, d.licence_expires, d.insurance_ref, d.insurance_expires, d.vehicle_type, d.vehicle_number, d.available FROM users u LEFT JOIN driver_profiles d ON d.user_id = u.id WHERE u.audience = 'staff' AND u.role = 'driver' AND u.deleted_at IS NULL";

const importView = (x: any) => ({ id: x.id, status: x.status, rows: x.rows.length, errors: x.errors, createdAt: x.created_at.toISOString(), decidedAt: iso(x.decided_at), sample: x.rows.slice(0, 10).map((r: any) => ({ sku: r.sku, name: r.name })) });
const importById = async (id: string) => importView(found(await one(db, 'SELECT * FROM product_imports WHERE id = $1', [id])));

/** One staged import moves from `from` to `to`, with the row locked. */
async function decideImport(c: Ctx, from: string, to: string, work: (q: Db, batch: any) => Promise<unknown>) {
  const id = uuidParam(c);
  await tx(async (q) => {
    const batch = found(await one(q, 'SELECT * FROM product_imports WHERE id = $1 FOR UPDATE', [id]));
    if (batch.status !== from) throw new AppError('INVALID_STATE', `This import is ${batch.status}.`);
    await work(q, batch);
    await q.query('UPDATE product_imports SET status = $2, decided_by = $3, decided_at = now() WHERE id = $1', [id, to, me(c).id]);
    await audit(q, actor(c), `import.${to}`, 'product_import', id, { rows: batch.rows.length });
  });
  return importById(id);
}

const couponView = (x: any) => ({
  code: x.code, kind: x.kind, value: x.value, maxDiscountPaise: x.max_discount_paise, minItemsPaise: x.min_items_paise, brandId: x.brand_id, startsAt: x.starts_at.toISOString(),
  endsAt: iso(x.ends_at), maxRedemptions: x.max_redemptions, perCustomer: x.per_customer, used: x.used, campaign: x.campaign, active: x.active,
});

export const backofficeHandlers: Handlers = {
  // ------------------------------------------------------------ drivers
  async aDrivers() {
    return { items: (await rows(db, `${DRIVER_SQL} ORDER BY u.id LIMIT 500`)).map(driverView) };
  },
  async aDriverSet(c) {
    const id = uuidParam(c);
    const b = c.body;
    await tx(async (q) => {
      found(await one(q, "SELECT 1 FROM users WHERE id = $1 AND role = 'driver' AND deleted_at IS NULL", [id]));
      await q.query(`INSERT INTO driver_profiles (user_id, licence_number, licence_expires, insurance_ref, insurance_expires, vehicle_type, vehicle_number, available)
        VALUES ($1,$2,$3,$4,$5,$6,$7,coalesce($8,true)) ON CONFLICT (user_id) DO UPDATE SET licence_number = coalesce($2, driver_profiles.licence_number),
        licence_expires = coalesce($3, driver_profiles.licence_expires), insurance_ref = coalesce($4, driver_profiles.insurance_ref), insurance_expires = coalesce($5, driver_profiles.insurance_expires),
        vehicle_type = coalesce($6, driver_profiles.vehicle_type), vehicle_number = coalesce($7, driver_profiles.vehicle_number), available = coalesce($8, driver_profiles.available), updated_at = now()`,
        [id, b.licenceNumber ?? null, b.licenceExpires ?? null, b.insuranceRef ?? null, b.insuranceExpires ?? null, b.vehicleType ?? null, b.vehicleNumber ?? null, b.available ?? null]);
      await audit(q, actor(c), 'driver.updated', 'user', id, b);
    });
    return driverView((await one(db, `${DRIVER_SQL} AND u.id = $1`, [id]))!);
  },

  // ------------------------------------------------------------ workshop
  async aJobBook(c) {
    const b = c.body;
    if (!b.orderId && !b.walkIn) throw new AppError('VALIDATION', 'Give an order, or the walk-in customer.');
    const id = uuid();
    await tx(async (q) => {
      const partner = found(await one(q, "SELECT * FROM partners WHERE id = $1 AND status = 'active'", [b.partnerId]));
      if (b.orderId) {
        const order = await lockOrder(q, b.orderId);
        if (['cancelled', 'expired'].includes(order.status)) throw new AppError('INVALID_STATE', 'This order is closed.');
        if (await one(q, "SELECT 1 FROM jobs WHERE order_id = $1 AND status <> 'cancelled'", [b.orderId])) throw new AppError('CONFLICT', 'This order already has a job card.');
      }
      if (b.technicianId && !(await one(q, "SELECT 1 FROM users WHERE id = $1 AND role = 'technician' AND active AND deleted_at IS NULL", [b.technicianId]))) throw new AppError('VALIDATION', 'Choose an active technician.');
      await bookSlot(q, partner.id, b.date, b.slot); // the same capacity customers book against
      await q.query('INSERT INTO jobs (id, order_id, partner_id, date, slot, notes, bay, technician_id, walk_in) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)',
        [id, b.orderId ?? null, partner.id, b.date, b.slot, b.notes ?? null, b.bay ?? null, b.technicianId ?? null, b.walkIn ? JSON.stringify(b.walkIn) : null]);
      await audit(q, actor(c), 'job.booked', 'job', id, { orderId: b.orderId ?? null, partnerId: partner.id, date: b.date, slot: b.slot });
    });
    return { id };
  },

  // ------------------------------------------------------------ catalogue
  async aProductUpdate(c) {
    const id = uuidParam(c);
    const { reason, ...changes } = c.body;
    if (changes.active === false && !reason) throw new AppError('REASON_REQUIRED');
    await tx(async (q) => {
      const before = found(await one(q, 'SELECT * FROM products WHERE id = $1 FOR UPDATE', [id]));
      const merged: Record<string, unknown> = {};
      for (const [field, column] of Object.entries(PRODUCT_COLUMNS)) merged[field] = (changes as any)[field] ?? before[column] ?? undefined;
      merged.sku = before.sku;
      await saveProduct(q, merged);
      await repriceMany(q, { productIds: [id] }); // takes it off sale, or puts it back
      await audit(q, actor(c), 'product.updated', 'product', id, { before: productView(before), after: changes }, reason);
    });
    return productView((await one(db, 'SELECT * FROM products WHERE id = $1', [id]))!);
  },
  async aImports() {
    return { items: (await rows(db, 'SELECT * FROM product_imports ORDER BY id DESC LIMIT 50')).map(importView) };
  },
  async aImportStage(c) {
    const { good, errors } = await readProducts(c.body.csv);
    if (!good.length) throw new AppError('VALIDATION', 'No row in this file can be imported.', { errors: errors.slice(0, 50) });
    const id = uuid();
    await db.query('INSERT INTO product_imports (id, rows, errors, created_by) VALUES ($1,$2,$3,$4)', [id, JSON.stringify(good), JSON.stringify(errors.slice(0, 200)), me(c).id]);
    await audit(db, actor(c), 'import.staged', 'product_import', id, { rows: good.length, rejected: errors.length });
    return importById(id);
  },
  aImportApprove: (c) => decideImport(c, 'staged', 'applied', async (q, batch) => {
    const before: { sku: string; row: unknown }[] = [];
    for (const body of batch.rows) before.push({ sku: body.sku, row: (await saveProduct(q, body)).before ?? null });
    await q.query('UPDATE product_imports SET before = $2 WHERE id = $1', [batch.id, JSON.stringify(before)]);
  }),
  aImportReject: (c) => decideImport(c, 'staged', 'rejected', async () => {}),
  aImportRollback: (c) => decideImport(c, 'applied', 'rolled_back', async (q, batch) => {
    const columns = Object.values(PRODUCT_COLUMNS);
    // Newest first, so a SKU listed twice in one file ends at its oldest state.
    for (const entry of [...batch.before].reverse()) {
      // A product the file created may already be on orders, so it is switched off and kept.
      if (!entry.row) await q.query('UPDATE products SET active = false WHERE sku = $1', [entry.sku]);
      else await q.query(`UPDATE products SET ${columns.map((n, i) => `"${n}" = $${i + 2}`).join(', ')} WHERE sku = $1`, [entry.sku, ...columns.map((n) => entry.row[n])]);
    }
    const ids = await rows(q, 'SELECT id FROM products WHERE sku = ANY($1)', [batch.before.map((e: any) => e.sku)]);
    await repriceMany(q, { productIds: ids.map((r) => r.id) });
  }),

  // ------------------------------------------------------------ stock
  async aOfferStock(c) {
    const id = uuidParam(c);
    const { onHand, damaged, reason } = c.body;
    if (onHand === undefined && damaged === undefined) throw new AppError('VALIDATION', 'Give the new stock or damaged count.');
    await tx(async (q) => {
      const before = found(await one(q, 'SELECT * FROM offers WHERE id = $1 FOR UPDATE', [id]));
      const after = (await one(q, 'UPDATE offers SET on_hand = coalesce($2, on_hand), damaged = coalesce($3, damaged), stock_updated_at = now() WHERE id = $1 RETURNING *', [id, onHand ?? null, damaged ?? null]))!;
      await afterStock(q, after, after.partner_id);
      await partnerEvent(q, after.partner_id, 'stock_check', 'Your stock count was corrected by the platform. Please check it.');
      await audit(q, actor(c), 'stock.adjusted', 'offer', id, { before: { onHand: before.on_hand, damaged: before.damaged }, after: { onHand: after.on_hand, damaged: after.damaged } }, reason);
    });
    return offerById(id);
  },
  async aOfferReconfirm(c) {
    const id = uuidParam(c);
    await tx(async (q) => {
      const o = found(await one(q, 'SELECT o.partner_id, p.name, p.size_label FROM offers o JOIN products p ON p.id = o.product_id WHERE o.id = $1', [id]));
      const message = `Please confirm your stock of ${o.name} ${o.size_label}.${c.body.note ? ` ${c.body.note}` : ''}`;
      await partnerEvent(q, o.partner_id, 'stock_check', message, { needsAck: true });
      for (const u of await rows(q, "SELECT id FROM users WHERE partner_id = $1 AND active AND deleted_at IS NULL", [o.partner_id])) await notify(q, u.id, 'stock_check', message);
      await audit(q, actor(c), 'stock.reconfirm_asked', 'offer', id);
    });
    return { ok: true };
  },

  // ------------------------------------------------------------ orders: acting for a customer or partner
  async aConfirmStock(c) {
    const id = uuidParam(c);
    const partId = uuidParam(c, 'partId');
    const { available, reason } = c.body;
    await tx(async (q) => {
      const order = await lockOrder(q, id);
      const part = found(await one(q, 'SELECT * FROM order_parts WHERE id = $1 AND order_id = $2', [partId, id]));
      await answerStock(q, part, order, available, reason, actor(c));
      await audit(q, actor(c), 'stock.answered_for_partner', 'order_part', partId, { available }, reason);
    });
    return orderById(id);
  },
  async aModifyPreview(c) {
    return modifyPreview(c, await orderOwner(uuidParam(c)));
  },
  async aModifyConfirm(c) {
    const id = uuidParam(c);
    const out: any = await modifyConfirm(c, await orderOwner(id));
    await audit(db, actor(c), 'order.modified_for_customer', 'order', id, { applied: out.applied, duePaise: out.duePaise }, c.body.reason);
    return { applied: out.applied, duePaise: out.duePaise, order: await orderById(id) };
  },
  async aOrderLocation(c) {
    const id = uuidParam(c);
    const { lat, lng, note } = c.body;
    await tx(async (q) => {
      const order = await lockOrder(q, id);
      if (order.service === 'pickup' && order.workshop_partner_id) {
        const shop = (await one(q, 'SELECT lat, lng FROM partners WHERE id = $1', [order.workshop_partner_id]))!;
        const { pickup_radius_km: radius } = await settings(q);
        if (km(lat, lng, shop.lat, shop.lng) > radius) throw new AppError('VALIDATION', `Vehicle pickup covers ${radius} km from the service partner. This spot is further.`);
      }
      await q.query('UPDATE orders SET lat = $2, lng = $3, location_note = coalesce($4, location_note) WHERE id = $1', [id, lat, lng, note ?? null]);
      await q.query("UPDATE tasks SET lat = $2, lng = $3 WHERE order_id = $1 AND status NOT IN ('completed','failed') AND type <> 'tyre_transfer'", [id, lat, lng]);
      await audit(q, actor(c), 'order.location_saved', 'order', id, { from: { lat: order.lat, lng: order.lng }, to: { lat, lng } });
    });
    return orderById(id);
  },
  async aOrderNote(c) {
    const id = uuidParam(c);
    found(await one(db, 'SELECT 1 FROM orders WHERE id = $1', [id]));
    await orderEvent(db, id, 'staff_note', c.body.note, actor(c), { internal: true });
    return orderById(id);
  },
  async aPartRelease(c) {
    const id = uuidParam(c);
    const partId = uuidParam(c, 'partId');
    await tx(async (q) => {
      const order = await lockOrder(q, id);
      const part = found(await one(q, "UPDATE order_parts p SET held = false, accept_by = now() + make_interval(mins => s.sla_minutes) FROM partners s WHERE s.id = p.partner_id AND p.id = $1 AND p.order_id = $2 AND p.held AND p.status = 'placed' RETURNING p.*", [partId, id]));
      await partnerEvent(q, part.partner_id, 'new_order', `New paid order ${order.number}. Accept it.`, { partId, orderNumber: order.number });
      await q.query("UPDATE exceptions SET status = 'resolved', resolution = 'Released to the partner', resolved_by = $2, resolved_at = now() WHERE part_id = $1 AND kind = 'no_partner' AND status = 'open'", [partId, me(c).id]);
      await q.query("UPDATE orders SET attention = EXISTS (SELECT 1 FROM exceptions WHERE order_id = $1 AND status = 'open') WHERE id = $1", [id]);
      await audit(q, actor(c), 'order.released', 'order_part', partId);
    });
    return orderById(id);
  },
  async aAssignmentPause(c) {
    const id = uuidParam(c);
    const { paused, reason } = c.body;
    if (paused && !reason) throw new AppError('REASON_REQUIRED');
    await tx(async (q) => {
      const a = found(await one(q, 'UPDATE brand_assignments SET paused = $2 WHERE id = $1 AND to_at IS NULL RETURNING *', [id, paused]));
      await audit(q, actor(c), paused ? 'routing.paused' : 'routing.resumed', 'brand', a.brand_id, { city: a.city }, reason);
    });
    return assignmentView((await one(db, 'SELECT a.*, p.legal_name FROM brand_assignments a JOIN partners p ON p.id = a.partner_id WHERE a.id = $1', [id]))!);
  },

  // ------------------------------------------------------------ money
  async aRuleDecide(c) {
    const id = uuidParam(c);
    const { approve, reason } = c.body;
    if (!approve && !reason) throw new AppError('REASON_REQUIRED');
    return tx(async (q) => {
      const rule = found(await one(q, 'SELECT * FROM price_rules WHERE id = $1 FOR UPDATE', [id]));
      if (rule.status !== 'proposed' || !rule.active) throw new AppError('INVALID_STATE', 'This rule is not waiting for approval.');
      const now = approve && rule.effective_from <= new Date();
      await q.query('UPDATE price_rules SET status = $2, decided_by = $3, applied = $4 WHERE id = $1', [id, approve ? 'approved' : 'rejected', me(c).id, now]);
      const repriced = now ? await repriceMany(q, ruleFilter(rule)) : 0;
      await audit(q, actor(c), approve ? 'price_rule.approved' : 'price_rule.rejected', 'price_rule', id, {}, reason);
      return { repriced };
    });
  },
  async aRefundRetry(c) {
    const id = uuidParam(c);
    await tx(async (q) => {
      const ref = found(await one(q, 'SELECT order_id FROM refunds WHERE id = $1', [id]));
      await lockOrder(q, ref.order_id);
      const r = await one(q, "UPDATE refunds SET status = 'processing' WHERE id = $1 AND status IN ('processing','failed') RETURNING id", [id]);
      if (!r) throw new AppError('INVALID_STATE', 'Only an unfinished refund can be sent again.');
      await enqueue(q, 'refund', { refundId: id }); // the provider is given the same key, so it cannot pay twice
      await audit(q, actor(c), 'refund.retried', 'refund', id);
    });
    return { ok: true };
  },
  async aAdjustment(c) {
    const { orderId, debitAccount, creditAccount, partnerId, amountPaise, reason } = c.body;
    if (!ACCOUNTS.includes(debitAccount) || !ACCOUNTS.includes(creditAccount) || debitAccount === creditAccount) throw new AppError('VALIDATION', 'Choose two different ledger accounts.', { accounts: ACCOUNTS });
    const supplier = debitAccount === 'supplier_payable' || creditAccount === 'supplier_payable';
    if (supplier && !(partnerId && isUuid(partnerId))) throw new AppError('VALIDATION', 'Name the partner this changes.');
    await tx(async (q) => {
      await lockOrder(q, orderId);
      if (supplier) {
        // What the partner is owed changes too, but only while their payout is still open.
        const change = creditAccount === 'supplier_payable' ? amountPaise : -amountPaise;
        const s = await q.query("UPDATE settlements SET adjustment_paise = adjustment_paise + $3 WHERE order_id = $1 AND partner_id = $2 AND status IN ('pending','failed')", [orderId, partnerId, change]);
        if (!s.rowCount) throw new AppError('INVALID_STATE', 'There is no open payout for that partner on this order. Recover or pay it on a later one.');
      }
      await post(q, orderId, `adjustment: ${reason}`, [
        { account: debitAccount, partnerId: debitAccount === 'supplier_payable' ? partnerId : null, amount: amountPaise },
        { account: creditAccount, partnerId: creditAccount === 'supplier_payable' ? partnerId : null, amount: -amountPaise },
      ]);
      await audit(q, actor(c), 'ledger.adjusted', 'order', orderId, { debitAccount, creditAccount, partnerId: partnerId ?? null, amountPaise }, reason);
    });
    return { ok: true };
  },

  // ------------------------------------------------------------ marketing
  async aCoupons() {
    return { items: (await rows(db, 'SELECT * FROM coupons ORDER BY created_at DESC LIMIT 200')).map(couponView) };
  },
  async aCouponAdd(c) {
    const b = c.body;
    const code = b.code.toUpperCase();
    if (b.kind === 'percent' && b.value > 10_000) throw new AppError('VALIDATION', 'A percentage is given in basis points, at most 10000.');
    await tx(async (q) => {
      if (b.brandId && !(await one(q, 'SELECT 1 FROM brands WHERE id = $1', [b.brandId]))) throw new AppError('VALIDATION', 'Unknown brand.');
      const row = await one(q, `INSERT INTO coupons (code, kind, value, max_discount_paise, min_items_paise, brand_id, starts_at, ends_at, max_redemptions, per_customer, campaign, created_by)
        VALUES ($1,$2,$3,$4,coalesce($5,0),$6,coalesce($7,now()),$8,$9,coalesce($10,1),$11,$12) ON CONFLICT (code) DO NOTHING RETURNING code`,
        [code, b.kind, b.value, b.maxDiscountPaise ?? null, b.minItemsPaise ?? null, b.brandId ?? null, b.startsAt ?? null, b.endsAt ?? null, b.maxRedemptions ?? null, b.perCustomer ?? null, b.campaign ?? null, me(c).id]);
      if (!row) throw new AppError('CONFLICT', 'That code already exists. Codes are never reused.');
      await audit(q, actor(c), 'coupon.added', 'coupon', code, b);
    });
    return couponView((await one(db, 'SELECT * FROM coupons WHERE code = $1', [code]))!);
  },
  async aCouponOff(c) {
    const code = String(c.params.code).toUpperCase();
    found(await one(db, 'UPDATE coupons SET active = false WHERE code = $1 RETURNING code', [code]));
    await audit(db, actor(c), 'coupon.stopped', 'coupon', code);
    return { ok: true };
  },

  // ------------------------------------------------------------ triage
  async aExceptionUpdate(c) {
    const id = uuidParam(c);
    const { assigneeId, severity, dueAt } = c.body;
    await tx(async (q) => {
      if (assigneeId && !(await staffMember(q, assigneeId))) throw new AppError('VALIDATION', 'Choose an active staff member.');
      found(await one(q, "UPDATE exceptions SET assignee_id = coalesce($2, assignee_id), severity = coalesce($3, severity), due_at = coalesce($4, due_at) WHERE id = $1 AND status = 'open' RETURNING id", [id, assigneeId ?? null, severity ?? null, dueAt ?? null]));
      await audit(q, actor(c), 'exception.updated', 'exception', id, c.body);
    });
    return { ok: true };
  },
  async aTicketUpdate(c) {
    const id = uuidParam(c);
    const { priority, assigneeId, escalated } = c.body;
    await tx(async (q) => {
      if (assigneeId && !(await staffMember(q, assigneeId))) throw new AppError('VALIDATION', 'Choose an active staff member.');
      found(await one(q, 'UPDATE tickets SET priority = coalesce($2, priority), assignee_id = coalesce($3, assignee_id), escalated = coalesce($4, escalated) WHERE id = $1 RETURNING id', [id, priority ?? null, assigneeId ?? null, escalated ?? null]));
      await audit(q, actor(c), 'ticket.triaged', 'ticket', id, c.body);
    });
    return staffTicket(id);
  },
};
