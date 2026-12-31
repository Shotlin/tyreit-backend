import { AppError } from '../contract/errors.ts';
import { db, decodeCursor, one, paged, rows, tx } from '../lib/db.ts';
import { actor, found, me, uuidParam, type Ctx, type Handlers } from '../lib/http.ts';
import { code, digits, uuid } from '../lib/ids.ts';
import { audit, notify, orderEvent, partnerEvent } from '../lib/records.ts';
import { settings } from '../lib/settings.ts';
import { plusMinutes } from '../lib/time.ts';
import { fileLink } from './files.ts';
import { touchStock } from './pricing.ts';
import { cartLines } from './customer.ts';
import { applyModification, currentLines, holdExtra, insertLine, modificationMinutes, type ModPayload } from './changes.ts';
import { cancelParts, lockOrder } from './lifecycle.ts';
import { refreshBill } from './money.ts';
import { claimCoupon } from './coupons.ts';
import { canModify, orderView } from './orderview.ts';
import { buildSpec, quoteView, type Spec } from './quoting.ts';
import { bookSlot, checkSlot, freeSlot, publicPartner, routePartner } from './serviceability.ts';

/** A customer may not sit on stock with a pile of unpaid orders. */
const MAX_UNPAID = 3;

async function quoteCreate(c: Ctx) {
  const userId = me(c).id;
  const b = c.body;
  const items = b.items ?? (await cartLines(userId)).map((l) => ({ productId: l.product_id, qty: l.qty }));
  if (b.vehicleId) found(await one(db, 'SELECT 1 FROM customer_vehicles WHERE id = $1 AND user_id = $2 AND deleted_at IS NULL', [b.vehicleId, userId]));
  const spec = await buildSpec(db, userId, { ...b, items });
  const id = uuid();
  const expiresAt = plusMinutes(new Date(), (await settings()).quote_minutes);
  await db.query('INSERT INTO quotes (id, user_id, payload, expires_at) VALUES ($1,$2,$3,$4)', [id, userId, JSON.stringify(spec), expiresAt]);
  return quoteView(db, userId, id, spec, expiresAt);
}

async function orderCreate(c: Ctx) {
  const userId = me(c).id;
  const { quoteId, acceptPolicies, helper, locationNote } = c.body;
  if (!acceptPolicies) throw new AppError('VALIDATION', 'Please accept the policies to continue.');
  const s = await settings();
  const orderId = await tx(async (q) => {
    // Lock the customer row: two taps (or two phones) cannot both pass the limits below.
    await q.query('SELECT 1 FROM users WHERE id = $1 FOR UPDATE', [userId]);
    const quote = found(await one(q, 'SELECT * FROM quotes WHERE id = $1 AND user_id = $2 FOR UPDATE', [quoteId, userId]));
    if (quote.order_id) return quote.order_id as string;
    if (quote.expires_at < new Date()) throw new AppError('QUOTE_EXPIRED');
    const spec = quote.payload as Spec;
    const open = (await one(q, "SELECT count(*)::int AS n FROM orders WHERE user_id = $1 AND status IN ('awaiting_payment','awaiting_confirmation')", [userId]))!.n;
    if (open >= MAX_UNPAID) throw new AppError('INVALID_STATE', 'Pay for or cancel your open orders first.');
    const partners = new Map((await rows(q, 'SELECT * FROM partners WHERE id = ANY($1)', [[...new Set([...spec.lines.map((l) => l.partnerId), spec.workshopPartnerId].filter(Boolean))]])).map((p) => [p.id, p]));
    if ([...partners.values()].some((p) => p.status !== 'active')) throw new AppError('QUOTE_EXPIRED');
    await checkSlot(q, partners.get(spec.workshopPartnerId ?? spec.lines[0]!.partnerId), spec.service, spec.date, spec.slot);

    // Each hold is one conditional update, so the last tyre can only be taken once. Fixed order avoids deadlocks.
    const short: { productId: string }[] = [];
    for (const l of [...spec.lines].sort((a, b) => (a.offerId < b.offerId ? -1 : 1))) {
      const got = await q.query("UPDATE offers SET reserved = reserved + $2 WHERE id = $1 AND status = 'active' AND on_hand - reserved >= $2", [l.offerId, l.qty]);
      if (!got.rowCount) short.push({ productId: l.productId });
    }
    if (short.length) throw new AppError('OUT_OF_STOCK', undefined, { items: short });
    if (spec.service !== 'delivery') await bookSlot(q, spec.workshopPartnerId!, spec.date, spec.slot);

    const id = uuid();
    const number = code('TI', 8);
    const pending = spec.needsConfirmation;
    const holdUntil = plusMinutes(new Date(), pending ? s.confirmation_minutes : s.hold_minutes);
    await q.query(`INSERT INTO orders (id, number, user_id, city, status, service, date, slot, hold_expires_at, address, lat, lng, vehicle_id, extras, helper, location_note, bill, total_paise, handover_otp, workshop_partner_id, free_fitting, pickup_fee_paise, coupon)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23)`,
      [id, number, userId, spec.city, pending ? 'awaiting_confirmation' : 'awaiting_payment', spec.service, spec.date, spec.slot, holdUntil, spec.address ? JSON.stringify(spec.address) : null,
        spec.place?.lat ?? null, spec.place?.lng ?? null, spec.vehicleId, JSON.stringify(spec.extras), helper ? JSON.stringify(helper) : null, locationNote ?? null,
        JSON.stringify(spec.bill), spec.bill.totalPaise, digits(4), spec.workshopPartnerId, spec.freeFitting, spec.pickupFeePaise, spec.coupon ? JSON.stringify(spec.coupon) : null]);
    if (spec.coupon) await claimCoupon(q, userId, id, spec.coupon);
    if (spec.freeFitting) {
      const claimed = await q.query("INSERT INTO promo_redemptions (id, user_id, promo, order_id, state) VALUES ($1,$2,'first_fitting',$3,'held') ON CONFLICT (user_id, promo) WHERE state <> 'released' DO NOTHING", [uuid(), userId, id]);
      if (!claimed.rowCount) throw new AppError('QUOTE_EXPIRED', 'The free fitting offer is already in use. Ask for a new quote.');
    }
    for (const partnerId of [...new Set(spec.lines.map((l) => l.partnerId))]) {
      const mine = spec.lines.filter((l) => l.partnerId === partnerId);
      const partId = uuid();
      const waits = mine.some((l) => l.needsConfirmation);
      await q.query('INSERT INTO order_parts (id, order_id, partner_id, status, net_paise, items_paise, fee_paise) VALUES ($1,$2,$3,$4,$5,$6,$7)',
        [partId, id, partnerId, waits ? 'awaiting_confirmation' : 'reserved', mine.reduce((n, l) => n + l.unitNetPaise * l.qty, 0), mine.reduce((n, l) => n + l.unitPricePaise * l.qty, 0), spec.fees[partnerId] ?? 0]);
      for (const l of mine) await insertLine(q, id, partId, l);
      if (waits) await partnerEvent(q, partnerId, 'stock_check', `Please confirm stock for order ${number}.`, { partId, orderNumber: number, needsAck: true });
    }
    await q.query('UPDATE quotes SET order_id = $2 WHERE id = $1', [quoteId, id]);
    await touchStock(q, spec.lines.map((l) => l.offerId));
    await orderEvent(q, id, 'placed', pending ? 'Order received. The service partner is checking stock.' : 'Your tyres are held. Pay to confirm the order.', actor(c));
    return id;
  });
  return orderView(db, orderId, userId);
}

const summary = (o: any) => ({ id: o.id, number: o.number, createdAt: o.created_at.toISOString(), status: o.status, paymentStatus: o.payment_status, service: o.service, date: o.date, slot: o.slot, totalPaise: o.total_paise, itemCount: o.items, title: o.title });

export async function modifyPreview(c: Ctx, userId = me(c).id) {
  const id = uuidParam(c);
  const b = c.body;
  const o = found(await one(db, 'SELECT * FROM orders WHERE id = $1 AND user_id = $2', [id, userId]));
  const parts = await rows(db, 'SELECT status FROM order_parts WHERE order_id = $1', [id]);
  if (!canModify(o.status, parts)) throw new AppError('INVALID_STATE', 'This order can no longer be changed.');
  if (o.status === 'awaiting_confirmation' && (b.items || b.service || b.extras)) throw new AppError('INVALID_STATE', 'While stock is being checked only the address and time can change.');
  if (await one(db, "SELECT 1 FROM modifications WHERE order_id = $1 AND status = 'awaiting_payment' AND expires_at > now()", [id])) throw new AppError('INVALID_STATE', 'Pay for or wait out the earlier change first.');
  const lines = await currentLines(db, id);
  const keepSlot = !b.date && !b.slot && !b.service;
  const spec = await buildSpec(db, userId, {
    items: b.items ?? lines.map((l) => ({ productId: l.product_id, qty: l.qty })),
    service: b.service ?? o.service, date: b.date ?? o.date, slot: b.slot ?? o.slot,
    addressId: b.addressId ?? o.address?.id, extras: b.extras ?? o.extras.map((x: any) => x.code), vehicleId: o.vehicle_id,
  }, { lines, freeFitting: o.free_fitting, coupon: o.coupon, orderId: id, keepSlot });
  const modificationId = uuid();
  const expiresAt = plusMinutes(new Date(), (await settings()).quote_minutes);
  const difference = spec.bill.totalPaise - o.total_paise;
  const sizes = (list: { size: string }[]) => [...new Set(list.map((l) => l.size))].sort().join();
  const sizeChanged = sizes(lines) !== sizes(spec.lines);
  await db.query('INSERT INTO modifications (id, order_id, payload, old_total_paise, new_total_paise, expires_at) VALUES ($1,$2,$3,$4,$5,$6)', [modificationId, id, JSON.stringify({ spec, held: {} }), o.total_paise, spec.bill.totalPaise, expiresAt]);
  const rupees = (p: number) => `₹${(Math.abs(p) / 100).toLocaleString('en-IN')}`;
  const message = difference > 0 ? `You pay ${rupees(difference)} more.` : difference < 0 ? (o.paid_paise ? `We refund ${rupees(difference)}.` : `The total drops by ${rupees(difference)}.`) : 'No change to the price.';
  return { modificationId, oldTotalPaise: o.total_paise, newTotalPaise: spec.bill.totalPaise, differencePaise: difference, sizeChanged, message, expiresAt: expiresAt.toISOString() };
}

export async function modifyConfirm(c: Ctx, userId = me(c).id) {
  const id = uuidParam(c);
  const modId = uuidParam(c, 'modificationId');
  const out = await tx(async (q) => {
    const order = await lockOrder(q, id);
    if (order.user_id !== userId) throw new AppError('NOT_FOUND');
    const mod = found(await one(q, 'SELECT * FROM modifications WHERE id = $1 AND order_id = $2', [modId, id]));
    if (mod.status !== 'preview') throw new AppError('INVALID_STATE', 'This change was already used.');
    if (mod.expires_at < new Date()) throw new AppError('QUOTE_EXPIRED');
    const parts = await rows(q, 'SELECT status FROM order_parts WHERE order_id = $1', [id]);
    if (!canModify(order.status, parts)) throw new AppError('INVALID_STATE', 'This order can no longer be changed.');
    if (order.total_paise !== mod.old_total_paise) throw new AppError('CONFLICT', 'The order changed since this preview. Preview again.');
    const payload = mod.payload as ModPayload;
    payload.held = await holdExtra(q, id, payload.spec);
    const difference = mod.new_total_paise - mod.old_total_paise;
    if (order.paid_paise > 0 && difference > 0) {
      const until = plusMinutes(new Date(), await modificationMinutes(q));
      await q.query("UPDATE modifications SET status = 'awaiting_payment', payload = $2, expires_at = $3 WHERE id = $1", [modId, JSON.stringify(payload), until]);
      return { applied: false, duePaise: difference };
    }
    await applyModification(q, order, modId, payload, actor(c));
    return { applied: true, duePaise: order.paid_paise ? 0 : mod.new_total_paise };
  });
  return { ...out, order: await orderView(db, id, userId) };
}

export const changeView = (x: any) => ({ id: x.id, orderId: x.order_id, type: x.type, status: x.status, reason: x.reason, priceDifferencePaise: x.difference_paise, createdAt: x.created_at.toISOString(), note: x.note });
const visitView = (v: any, partner: any) => ({ id: v.id, date: v.date, slot: v.slot, services: v.services, status: v.status, vehicleId: v.vehicle_id, partner, estimatePaise: v.estimate_paise });

export const orderHandlers: Handlers = {
  quoteCreate,
  orderCreate,
  async orders(c) {
    const limit = c.query.limit ?? 20;
    const cursor = decodeCursor(c.query.cursor, 1);
    const list = await rows(db, `SELECT o.*, coalesce((SELECT sum(qty)::int FROM order_lines WHERE order_id = o.id), 0) AS items,
        coalesce((SELECT brand_name || ' ' || name FROM order_lines WHERE order_id = o.id ORDER BY id LIMIT 1), 'Order') AS title
      FROM orders o WHERE o.user_id = $1 AND ($2::uuid IS NULL OR o.id < $2) ORDER BY o.id DESC LIMIT $3`, [me(c).id, cursor?.[0] ?? null, limit + 1]);
    const p = paged(list, limit, (o) => [o.id]);
    return { items: p.items.map(summary), nextCursor: p.nextCursor };
  },
  order: (c) => orderView(db, uuidParam(c), me(c).id),

  async orderCancel(c) {
    const userId = me(c).id;
    const id = uuidParam(c);
    await tx(async (q) => {
      const order = await lockOrder(q, id);
      if (order.user_id !== userId) throw new AppError('NOT_FOUND');
      await cancelParts(q, order, c.body.reason || 'Cancelled by you', actor(c), c.body.subOrderId);
    });
    return orderView(db, id, userId);
  },

  modifyPreview,
  modifyConfirm,

  async changeRequest(c) {
    const userId = me(c).id;
    const id = uuidParam(c);
    const b = c.body;
    return tx(async (q) => {
      const order = await lockOrder(q, id);
      if (order.user_id !== userId) throw new AppError('NOT_FOUND');
      const line = found(await one(q, 'SELECT l.*, p.status AS part_status, p.partner_id FROM order_lines l JOIN order_parts p ON p.id = l.part_id WHERE l.id = $1 AND l.order_id = $2', [b.lineId, id]));
      if (!['fulfilled', 'completed'].includes(line.part_status)) throw new AppError('INVALID_STATE', 'Returns and exchanges start after handover. Until then, modify or cancel the order.');
      if (await one(q, "SELECT 1 FROM change_requests WHERE line_id = $1 AND status IN ('requested','approved')", [line.id])) throw new AppError('CONFLICT', 'There is already a request for this item.');
      let difference = 0;
      if (b.type === 'return') {
        // With a discount code, the customer gets back what they paid for this line, not its full price.
        let share = 0;
        const brandId = order.coupon?.brandId ?? null;
        if (order.bill.couponPaise && (!brandId || brandId === line.brand_id)) {
          const eligible = (await one(q, `SELECT sum(l.unit_price_paise * l.qty)::bigint AS n FROM order_lines l JOIN order_parts p ON p.id = l.part_id
            WHERE l.order_id = $1 AND p.status <> 'cancelled' AND ($2::text IS NULL OR l.brand_id = $2)`, [id, brandId]))!.n;
          share = Math.ceil((order.bill.couponPaise * line.unit_price_paise * line.qty) / Number(eligible)); // up, so all returns together never exceed what was paid
        }
        difference = share - line.unit_price_paise * line.qty;
      }
      if (b.type === 'size_exchange') {
        const next = found(await one(q, 'SELECT l.price_paise FROM listings l WHERE l.product_id = $1 AND l.city = $2', [b.newProductId ?? null, order.city]));
        difference = (next.price_paise - line.unit_price_paise) * line.qty;
      }
      for (const fileId of b.fileIds ?? []) found(await one(q, 'SELECT 1 FROM files WHERE id = $1 AND owner_id = $2', [fileId, userId]));
      const row = await one(q, 'INSERT INTO change_requests (id, order_id, line_id, user_id, type, reason, new_product_id, difference_paise, file_ids) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING *',
        [uuid(), id, line.id, userId, b.type, b.reason, b.newProductId ?? null, difference, JSON.stringify(b.fileIds ?? [])]);
      await partnerEvent(q, line.partner_id, 'change_request', `The customer asked for a ${b.type.replace('_', ' ')} on order ${order.number}.`, { partId: line.part_id, orderNumber: order.number, needsAck: true });
      await orderEvent(q, id, 'change_requested', 'We received your request and will get back to you.', actor(c));
      return changeView(row);
    });
  },
  async changeRequests(c) {
    const id = uuidParam(c);
    found(await one(db, 'SELECT 1 FROM orders WHERE id = $1 AND user_id = $2', [id, me(c).id]));
    return { items: (await rows(db, 'SELECT * FROM change_requests WHERE order_id = $1 ORDER BY id', [id])).map(changeView) };
  },

  async approval(c) {
    const userId = me(c).id;
    const id = uuidParam(c);
    const lineId = uuidParam(c, 'lineId');
    await tx(async (q) => {
      const order = await lockOrder(q, id);
      if (order.user_id !== userId) throw new AppError('NOT_FOUND');
      const line = found(await one(q, "UPDATE job_lines l SET approval = $3 FROM jobs j WHERE l.id = $1 AND l.job_id = j.id AND j.order_id = $2 AND j.status <> 'cancelled' AND l.approval = 'pending' RETURNING l.*, j.id AS job_id", [lineId, id, c.body.approve ? 'approved' : 'declined']));
      await q.query("UPDATE jobs SET status = 'in_progress' WHERE id = $1 AND status = 'awaiting_approval' AND NOT EXISTS (SELECT 1 FROM job_lines WHERE job_id = $1 AND approval = 'pending')", [line.job_id]);
      await orderEvent(q, id, 'work_' + (c.body.approve ? 'approved' : 'declined'), `${line.name} ${c.body.approve ? 'approved' : 'declined'} by you.`, actor(c));
      // Approved work joins the bill and becomes payable (dueFor).
      await refreshBill(q, id);
      await audit(q, actor(c), 'job.approval', 'order', id, { line: line.code, approved: c.body.approve });
    });
    return { ok: true };
  },

  async invoices(c) {
    const id = uuidParam(c);
    found(await one(db, 'SELECT 1 FROM orders WHERE id = $1 AND user_id = $2', [id, me(c).id]));
    const list = await rows(db, 'SELECT * FROM invoices WHERE order_id = $1 ORDER BY id', [id]);
    return { items: list.map((x) => ({ id: x.id, kind: x.kind, label: x.kind === 'tyre_invoice' ? 'Tyre invoice' : 'Service invoice', amountPaise: x.amount_paise, number: x.number, url: x.file_id ? fileLink(x.file_id) : null })) };
  },
  async review(c) {
    const id = uuidParam(c);
    const o = found(await one(db, 'SELECT status FROM orders WHERE id = $1 AND user_id = $2', [id, me(c).id]));
    if (o.status !== 'completed' && o.status !== 'fulfilled') throw new AppError('INVALID_STATE', 'You can rate an order once it is complete.');
    await db.query('INSERT INTO reviews (order_id, user_id, rating, comment) VALUES ($1,$2,$3,$4) ON CONFLICT (order_id) DO UPDATE SET rating = EXCLUDED.rating, comment = EXCLUDED.comment', [id, me(c).id, c.body.rating, c.body.comment ?? null]);
    return { ok: true };
  },

  async visits(c) {
    const s = await settings();
    const list = await rows(db, 'SELECT v.*, p.address, p.phone, p.whatsapp, p.lat, p.lng, p.open_hours, p.legal_name, p.gstin, l.name AS locality_name FROM visits v JOIN partners p ON p.id = v.partner_id JOIN localities l ON l.id = p.locality_id WHERE v.user_id = $1 ORDER BY v.id DESC LIMIT 100', [me(c).id]);
    return { items: list.map((v) => visitView(v, publicPartner({ ...v, id: v.partner_id }, s))) };
  },
  async visitAdd(c) {
    const userId = me(c).id;
    const b = c.body;
    const s = await settings();
    const chosen = [...new Set(b.services as string[])].map((codeName) => found(s.extras.find((x) => x.code === codeName)));
    if (!chosen.length) throw new AppError('VALIDATION', 'Choose a service.');
    if (b.vehicleId) found(await one(db, 'SELECT 1 FROM customer_vehicles WHERE id = $1 AND user_id = $2', [b.vehicleId, userId]));
    const partner = await routePartner(db, userId, 'partner', b);
    const estimate = chosen.reduce((n, x) => n + x.pricePaise * (x.perTyre ? 4 : 1), 0);
    const visit = await tx(async (q) => {
      if (((await one(q, "SELECT count(*)::int AS n FROM visits WHERE user_id = $1 AND status = 'booked'", [userId]))!.n) >= 3) throw new AppError('INVALID_STATE', 'You already have three bookings.');
      await checkSlot(q, partner, 'partner', b.date, b.slot);
      await bookSlot(q, partner.id, b.date, b.slot);
      const id = uuid();
      const row = await one(q, 'INSERT INTO visits (id, user_id, partner_id, date, slot, services, vehicle_id, estimate_paise) VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING *', [id, userId, partner.id, b.date, b.slot, JSON.stringify(chosen.map((x) => x.code)), b.vehicleId ?? null, estimate]);
      const jobId = uuid();
      await q.query('INSERT INTO jobs (id, visit_id, partner_id, date, slot) VALUES ($1,$2,$3,$4,$5)', [jobId, id, partner.id, b.date, b.slot]);
      for (const x of chosen) await q.query('INSERT INTO job_lines (id, job_id, code, name, qty, price_paise) VALUES ($1,$2,$3,$4,$5,$6)', [uuid(), jobId, x.code, x.name, x.perTyre ? 4 : 1, x.pricePaise]);
      await notify(q, userId, 'visit_booked', `Your service is booked for ${b.date} at ${b.slot}.`);
      await partnerEvent(q, partner.id, 'booking', `Service booked on ${b.date} at ${b.slot}.`);
      return row;
    });
    const p = await one(db, 'SELECT p.*, l.name AS locality_name FROM partners p JOIN localities l ON l.id = p.locality_id WHERE p.id = $1', [partner.id]);
    return visitView(visit, publicPartner(p, s));
  },
  async visitCancel(c) {
    const id = uuidParam(c);
    await tx(async (q) => {
      const v = found(await one(q, "UPDATE visits SET status = 'cancelled' WHERE id = $1 AND user_id = $2 AND status = 'booked' RETURNING *", [id, me(c).id]));
      await freeSlot(q, v.partner_id, v.date, v.slot);
      await q.query("UPDATE jobs SET status = 'cancelled' WHERE visit_id = $1", [id]);
      await partnerEvent(q, v.partner_id, 'booking', `The service booked on ${v.date} at ${v.slot} was cancelled.`);
    });
    return { ok: true };
  },
};