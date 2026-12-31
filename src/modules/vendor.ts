// Vendor app version 2, stage 1: phones and ringing, +/- stock, opening hours, the shop's own job cards and
// one "what changed" call. Every query is limited to the signed-in partner.
import { AppError } from '../contract/errors.ts';
import { hit } from '../lib/cache.ts';
import { asPartner, db, one, rows, tx, type Db } from '../lib/db.ts';
import { actor, found, me, partnerId, uuidParam, type Ctx, type Handlers } from '../lib/http.ts';
import { uuid } from '../lib/ids.ts';
import { audit, orderEvent, partnerEvent, raise } from '../lib/records.ts';
import { settings } from '../lib/settings.ts';
import { istDay, istInstant } from '../lib/time.ts';
import { pushDelivery } from '../providers/push.ts';
import { lockOrder, recompute } from './lifecycle.ts';
import { applyJobUpdate } from './ops.ts';
import { afterStock, partViews, partnerCounts, STOCK_SQL, stockItem, stockView } from './partner.ts';
import { pushTo, ringingFor } from './ringing.ts';
import { holidaysOf, openState, weekOf, type WeekDay } from './shop.ts';

// ---------------------------------------------------------------- jobs at this shop
async function jobViews(partner: string, list: any[]) {
  if (!list.length) return [];
  const ids = list.map((j) => j.id);
  const orderIds = list.map((j) => j.order_id).filter(Boolean);
  const [whose, parts, lines, work, holders] = await Promise.all([
    rows(db, `SELECT j.id, o.number, o.service, u.name, u.phone, o.address, concat_ws(' · ', v.label, v.front_size, v.plate) AS vehicle FROM jobs j
      LEFT JOIN orders o ON o.id = j.order_id LEFT JOIN visits x ON x.id = j.visit_id
      LEFT JOIN users u ON u.id = coalesce(o.user_id, x.user_id) LEFT JOIN customer_vehicles v ON v.id = coalesce(o.vehicle_id, x.vehicle_id) WHERE j.id = ANY($1)`, [ids]),
    rows(db, `SELECT p.id, p.order_id, p.partner_id, p.status,
        EXISTS (SELECT 1 FROM tasks t WHERE t.part_id = p.id AND t.type = 'tyre_transfer' AND t.status = 'completed') AS arrived,
        EXISTS (SELECT 1 FROM invoices i WHERE i.part_id = p.id AND i.kind = 'tyre_invoice') AS invoiced
      FROM order_parts p WHERE p.order_id = ANY($1) AND p.status NOT IN ('cancelled','rejected') ORDER BY p.id`, [orderIds]),
    rows(db, 'SELECT part_id, brand_name, name, size, qty, type FROM order_lines WHERE order_id = ANY($1) ORDER BY id', [orderIds]),
    rows(db, 'SELECT job_id, name, qty, approval FROM job_lines WHERE job_id = ANY($1) ORDER BY id', [ids]),
    rows(db, 'SELECT id, handover_otp FROM orders WHERE id = ANY($1)', [orderIds]),
  ]);
  const today = istDay();
  return list.map((j) => {
    const w = whose.find((x) => x.id === j.id)!;
    const mine = parts.filter((p) => p.order_id === j.order_id);
    const own = mine.filter((p) => p.partner_id === partner);
    const open = j.status !== 'completed' && j.status !== 'cancelled';
    const handed = (p: any) => p.status === 'fulfilled' || p.status === 'completed';
    const state = (p: any) => (handed(p) || j.status === 'completed' ? 'fitted'
      : p.partner_id === partner ? (p.status === 'ready' ? 'ready' : 'to_prepare')
      : p.arrived ? 'arrived' : 'coming');
    const toPrepare = own.find((p) => p.status === 'accepted');
    const unbilled = own.find((p) => p.status === 'ready' && !p.invoiced);
    const coming = mine.some((p) => p.partner_id !== partner && !p.arrived && !handed(p));
    const waitingApproval = work.some((l) => l.job_id === j.id && l.approval === 'pending');
    let next: string | null = null;
    if (open) {
      if (own.some((p) => p.status === 'placed')) next = 'accept_order';
      else if (j.status === 'scheduled') next = toPrepare ? 'mark_ready' : unbilled ? 'add_invoice' : j.date <= today ? 'check_in' : null;
      else if (j.status === 'awaiting_approval' || waitingApproval) next = 'wait_for_approval';
      else if (toPrepare) next = 'mark_ready';
      else if (j.status === 'checked_in') next = coming ? 'wait_for_tyres' : 'start';
      else if (j.order_id && !j.fitment_verified) next = 'check_fitment';
      else next = coming ? 'wait_for_tyres' : unbilled ? 'add_invoice' : 'finish';
    }
    return {
      id: j.id, kind: j.order_id ? 'order' : j.visit_id ? 'visit' : 'walk_in', orderNumber: w.number ?? null, partId: own.find((p) => !handed(p))?.id ?? own[0]?.id ?? null, service: w.service ?? null,
      date: j.date, slot: j.slot, status: j.status,
      customerName: w.name ?? w.address?.name ?? j.walk_in?.name ?? null,
      // The number is for reaching someone who is expected; it goes once the job is over.
      customerPhone: open ? (w.address?.phone ?? w.phone ?? j.walk_in?.phone ?? null) : null,
      vehicle: w.vehicle || j.walk_in?.vehicle || null,
      tyres: mine.flatMap((p) => lines.filter((l) => l.part_id === p.id).map((l) => ({ name: `${l.brand_name} ${l.name}`, size: l.size, qty: l.qty, type: l.type, yours: p.partner_id === partner, state: state(p) }))),
      work: work.filter((l) => l.job_id === j.id).map((l) => ({ name: l.name, qty: l.qty, approval: l.approval })),
      odometerKm: j.odometer_km, notes: j.notes, refusedFitmentReason: j.refused_reason, fitmentVerified: j.fitment_verified,
      next, needsCustomerCode: next === 'finish' && w.service === 'partner' && mine.some((p) => !handed(p)) && !!holders.find((h) => h.id === j.order_id),
    };
  });
}

async function jobView(partner: string, id: string) {
  const [view] = await jobViews(partner, await rows(db, 'SELECT * FROM jobs WHERE id = $1 AND partner_id = $2', [id, partner]));
  return found(view);
}

// ---------------------------------------------------------------- opening hours
async function availability(partner: string, q: Db = db) {
  const p = (await one(q, 'SELECT opens, closes, week, paused_until FROM partners WHERE id = $1', [partner]))!;
  const holidays = await rows(q, "SELECT day, note FROM partner_holidays WHERE partner_id = $1 AND day >= (now() AT TIME ZONE 'Asia/Kolkata')::date ORDER BY day", [partner]);
  const state = openState(p, await holidaysOf(q, partner));
  return {
    openNow: state.openNow, reason: state.reason, nextOpenAt: state.nextOpenAt?.toISOString() ?? null,
    pausedUntil: p.paused_until && p.paused_until > new Date() ? p.paused_until.toISOString() : null,
    week: weekOf(p), holidays: holidays.map((h) => ({ date: h.day, note: h.note })),
  };
}

/** Alerts held back for opening time are looked at again after the hours change. */
const rethinkAlerts = (q: Db, partner: string) => q.query('UPDATE partner_events SET ring_from = NULL, next_ring_at = now() WHERE partner_id = $1 AND ring_open AND rings = 0', [partner]);

/** The line customers see, written from the week: "9 AM to 7 PM, Sun closed". */
export function hoursText(week: WeekDay[]): string {
  const clock = (t: string) => {
    const [h, m] = t.split(':').map(Number) as [number, number];
    return `${h % 12 || 12}${m ? `:${String(m).padStart(2, '0')}` : ''} ${h < 12 ? 'AM' : 'PM'}`;
  };
  const names = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
  const groups: { from: string; to: string; text: string }[] = [];
  for (const day of [1, 2, 3, 4, 5, 6, 0]) {
    const d = week.find((w) => w.day === day)!;
    const text = d.open ? `${clock(d.from)} to ${clock(d.to)}` : 'closed';
    const last = groups.at(-1);
    if (last && last.text === text) last.to = names[day]!;
    else groups.push({ from: names[day]!, to: names[day]!, text });
  }
  if (groups.length === 1) return groups[0]!.text;
  return groups.map((g) => `${g.from === g.to ? g.from : `${g.from}-${g.to}`} ${g.text}`).join(', ');
}

// ---------------------------------------------------------------- sync
const MAX_CHANGES = 300;
const cursorOf = (xid: string) => Buffer.from(xid).toString('base64url');
const xidOf = (cursor: unknown) => {
  const text = typeof cursor === 'string' ? Buffer.from(cursor, 'base64url').toString() : '';
  return /^\d{1,18}$/.test(text) ? BigInt(text) : null;
};

const nothing = { counts: null, orders: [], removedOrderIds: [], stock: [], jobs: [], events: [], availability: null, moneyChanged: false, changeRequestsChanged: false, ringing: [] };
const eventView = (e: any) => ({ id: e.id, at: e.created_at.toISOString(), kind: e.kind, partId: e.part_id, orderNumber: e.order_number, message: e.message, needsAck: e.needs_ack, ackedAt: e.acked_at?.toISOString() ?? null });

const device = (c: Ctx) => ({ partner: partnerId(c), user: me(c).id });

export const vendorHandlers: Handlers = {
  async pStockAdjust(c) {
    const { partner, user } = device(c);
    const offerId = uuidParam(c, 'offerId');
    const { delta, damagedDelta = 0, reason, note } = c.body;
    if (!delta && !damagedDelta) throw new AppError('VALIDATION', 'There is nothing to change.');
    const key = String(c.req.headers['idempotency-key']);
    await tx(async (q) => {
      const offer = found(await one(q, 'SELECT * FROM offers WHERE id = $1 AND partner_id = $2 FOR UPDATE', [offerId, partner]));
      // The record of the change is written with the change, so however late or often it is resent it counts once.
      const prior = await one(q, 'SELECT offer_id, delta, damaged_delta FROM stock_moves WHERE partner_id = $1 AND key = $2', [partner, key]);
      if (prior) {
        if (prior.offer_id !== offerId || prior.delta !== delta || prior.damaged_delta !== damagedDelta) throw new AppError('IDEMPOTENCY_MISMATCH');
        return;
      }
      const onHand = offer.on_hand + delta;
      const damaged = offer.damaged + damagedDelta;
      if (onHand < 0 || damaged < 0) throw new AppError('CONFLICT', `Only ${offer.on_hand} are recorded in stock.`, { onHand: offer.on_hand, damaged: offer.damaged, version: offer.version });
      const after = (await one(q, 'UPDATE offers SET on_hand = $2, damaged = $3, stock_updated_at = now() WHERE id = $1 RETURNING *', [offerId, onHand, damaged]))!;
      await q.query('INSERT INTO stock_moves (id, partner_id, offer_id, user_id, key, delta, damaged_delta, reason, note, on_hand_after) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)',
        [uuid(), partner, offerId, user, key, delta, damagedDelta, reason, note ?? null, onHand]);
      await afterStock(q, after, partner);
      await audit(q, actor(c), 'stock.adjusted', 'offer', offerId, c.body);
    });
    return stockItem(partner, offerId);
  },

  async pDeviceAdd(c) {
    const { partner, user } = device(c);
    const { token, platform, appVersion, model } = c.body;
    await tx(async (q) => {
      await q.query(`INSERT INTO partner_devices (token, user_id, partner_id, session_id, platform, app_version, model) VALUES ($1,$2,$3,$4,$5,$6,$7)
        ON CONFLICT (token) DO UPDATE SET user_id = $2, partner_id = $3, session_id = $4, platform = $5, app_version = $6, model = $7, seen_at = now(), last_error = NULL`,
        [token, user, partner, me(c).sessionId, platform, appVersion ?? null, model ?? null]);
      // A person keeps a few phones at most; the oldest drop off.
      await q.query('DELETE FROM partner_devices WHERE user_id = $1 AND token NOT IN (SELECT token FROM partner_devices WHERE user_id = $1 ORDER BY seen_at DESC LIMIT 5)', [user]);
    });
    return { delivery: pushDelivery() };
  },
  async pDeviceRemove(c) {
    await db.query('DELETE FROM partner_devices WHERE token = $1 AND partner_id = $2', [c.body.token, partnerId(c)]);
    return { ok: true };
  },
  async pDeviceTest(c) {
    const partner = partnerId(c);
    if ((await hit(`pushtest:${partner}`, 600)).count > 10) throw new AppError('RATE_LIMITED');
    const sent = await pushTo(partner, { type: 'test', eventId: uuid(), kind: 'new_order', partId: '', orderNumber: '', title: 'Test alert', body: 'This is how a new order will ring.', answerBy: '' });
    return { delivery: pushDelivery(), sent };
  },
  async pRinging(c) {
    return { items: await ringingFor(partnerId(c)) };
  },

  async pSync(c) {
    const partner = partnerId(c);
    const since = xidOf(c.query.since);
    // The mark is taken before reading, so whatever commits meanwhile is picked up next time.
    const snap = (await one(db, 'SELECT pg_snapshot_xmin(pg_current_snapshot())::text AS low, pg_snapshot_xmax(pg_current_snapshot())::text AS high'))!;
    const phone = await one(db, 'SELECT 1 FROM partner_devices WHERE session_id = $1', [me(c).sessionId]);
    const nextPollSeconds = phone && pushDelivery() === 'live' ? 120 : 20;
    const base = { cursor: cursorOf(snap.low), nextPollSeconds };
    // A mark from before a restore of the database means nothing any more.
    let changes: any[] | null = since === null || since > BigInt(snap.high) ? null
      : await rows(db, 'SELECT kind, ref FROM partner_changes WHERE partner_id = $1 AND xid >= $2::xid8 LIMIT $3', [partner, String(since), MAX_CHANGES + 1]);
    if (changes && changes.length > MAX_CHANGES) changes = null;
    if (changes && !changes.length) return { ...base, ...nothing, changed: false, full: false };

    const counts = await partnerCounts(partner);
    const ringing = await ringingFor(partner);
    if (!changes) return { ...base, ...nothing, changed: true, full: true, counts, ringing, availability: await availability(partner) };

    const refs = (kind: string) => changes.filter((x) => x.kind === kind).map((x) => x.ref as string);
    const staleHours = (await settings()).stock_stale_hours;
    const own = await asPartner(partner, async (q) => ({
      orders: await rows(q, 'SELECT id FROM order_parts WHERE id = ANY($1) ORDER BY id DESC', [refs('order')]),
      stock: await rows(q, `${STOCK_SQL} WHERE o.id = ANY($1) ORDER BY o.id`, [refs('stock')]),
      events: await rows(q, 'SELECT * FROM partner_events WHERE id = ANY($1) ORDER BY id', [refs('event')]),
    }));
    const visible = own.orders.map((x) => x.id);
    return {
      ...base, changed: true, full: false, counts, ringing,
      orders: await partViews(partner, visible),
      removedOrderIds: refs('order').filter((id) => !visible.includes(id)),
      stock: own.stock.map((o) => stockView(o, staleHours)),
      jobs: await jobViews(partner, await rows(db, 'SELECT * FROM jobs WHERE id = ANY($1) AND partner_id = $2 ORDER BY date, slot, id', [refs('job'), partner])),
      events: own.events.filter((e: any) => me(c).role !== 'helper' || e.kind !== 'payout').map(eventView),
      availability: refs('profile').length ? await availability(partner) : null,
      moneyChanged: refs('money').length > 0, changeRequestsChanged: refs('change').length > 0,
    };
  },

  async pAvailability(c) {
    return availability(partnerId(c));
  },
  async pPause(c) {
    const partner = partnerId(c);
    const until: Date | null = c.body.until ? new Date(c.body.until) : null;
    if (until && (Number.isNaN(until.getTime()) || until <= new Date() || until.getTime() > Date.now() + 90 * 86400_000)) {
      throw new AppError('VALIDATION', 'Choose a time in the next 90 days to reopen.');
    }
    await tx(async (q) => {
      await q.query('UPDATE partners SET paused_until = $2 WHERE id = $1', [partner, until]);
      await rethinkAlerts(q, partner);
      await audit(q, actor(c), until ? 'partner.paused' : 'partner.reopened', 'partner', partner, { until });
    });
    return availability(partner);
  },
  async pWeek(c) {
    const partner = partnerId(c);
    const days = (c.body.days as WeekDay[]).map((d) => ({ day: d.day, open: d.open, from: d.from, to: d.to })).sort((a, b) => a.day - b.day);
    if (days.length !== 7 || days.some((d, i) => d.day !== i)) throw new AppError('VALIDATION', 'Give each day of the week once.');
    if (days.some((d) => d.open && d.from >= d.to)) throw new AppError('VALIDATION', 'Closing time must be after opening time.');
    if (!days.some((d) => d.open)) throw new AppError('VALIDATION', 'Keep at least one day open, or pause the shop instead.');
    await tx(async (q) => {
      await q.query('UPDATE partners SET week = $2, open_hours = $3 WHERE id = $1', [partner, JSON.stringify(days), hoursText(days)]);
      await rethinkAlerts(q, partner);
      await audit(q, actor(c), 'partner.hours', 'partner', partner, { days });
    });
    return availability(partner);
  },
  async pHolidays(c) {
    const partner = partnerId(c);
    const today = istDay();
    const list = c.body.holidays as { date: string; note?: string }[];
    if (list.some((h) => Number.isNaN(istInstant(h.date, '12:00').getTime()) || h.date < today)) throw new AppError('VALIDATION', 'Holidays must be today or later.');
    await tx(async (q) => {
      await q.query('DELETE FROM partner_holidays WHERE partner_id = $1 AND day >= $2', [partner, today]);
      for (const h of new Map(list.map((x) => [x.date, x])).values()) await q.query('INSERT INTO partner_holidays (partner_id, day, note) VALUES ($1,$2,$3)', [partner, h.date, h.note ?? null]);
      await rethinkAlerts(q, partner);
      await audit(q, actor(c), 'partner.holidays', 'partner', partner, { holidays: list });
    });
    return availability(partner);
  },

  async pJobs(c) {
    const partner = partnerId(c);
    const { from, to } = c.query;
    const list = from || to
      ? await rows(db, 'SELECT * FROM jobs WHERE partner_id = $1 AND date BETWEEN coalesce($2::date, current_date - 90) AND coalesce($3::date, current_date + 90) ORDER BY date, slot, id LIMIT 200', [partner, from ?? null, to ?? null])
      : await rows(db, "SELECT * FROM jobs WHERE partner_id = $1 AND (status NOT IN ('completed','cancelled') OR date = (now() AT TIME ZONE 'Asia/Kolkata')::date) ORDER BY date, slot, id LIMIT 200", [partner]);
    return { items: await jobViews(partner, list) };
  },
  pJob: (c) => jobView(partnerId(c), uuidParam(c)),
  async pJobUpdate(c) {
    const partner = partnerId(c);
    const id = uuidParam(c);
    const b = c.body;
    if (b.status === 'completed' && (await hit(`jobcode:${id}`, 900)).count > 5) throw new AppError('OTP_LOCKED');
    await tx(async (q) => {
      const ref = found(await one(q, 'SELECT order_id FROM jobs WHERE id = $1 AND partner_id = $2', [id, partner]));
      const order = ref.order_id ? await lockOrder(q, ref.order_id) : null;
      const job = (await one(q, 'SELECT * FROM jobs WHERE id = $1 FOR UPDATE', [id]))!;
      if (b.status === 'completed' && order) {
        const open = await rows(q, "SELECT partner_id, status, EXISTS (SELECT 1 FROM invoices i WHERE i.part_id = p.id AND i.kind = 'tyre_invoice') AS invoiced FROM order_parts p WHERE order_id = $1 AND status NOT IN ('cancelled','rejected','fulfilled','completed')", [order.id]);
        if (open.some((p) => p.partner_id === partner && !p.invoiced)) throw new AppError('INVALID_STATE', 'Add your invoice before the tyres leave.');
        // Handing a car back with new tyres is the handover, so it needs the same code.
        if (order.service === 'partner' && open.length && b.otp !== order.handover_otp) throw new AppError('OTP_INVALID', "That code does not match the customer's order.");
      }
      await applyJobUpdate(q, job, b, actor(c), me(c).id);
      if (ref.order_id) await recompute(q, ref.order_id);
      await audit(q, actor(c), 'job.updated', 'job', id, { ...b, otp: undefined });
    });
    return jobView(partner, id);
  },
};
