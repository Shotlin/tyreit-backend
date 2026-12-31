// The work an order creates once it is paid: driver tasks, the workshop job card, runner codes.
import { one, rows, type Db } from '../lib/db.ts';
import { digits, uuid } from '../lib/ids.ts';
import { partnerEvent } from '../lib/records.ts';
import { settings } from '../lib/settings.ts';

export async function planFulfilment(q: Db, orderId: string): Promise<void> {
  const o = (await one(q, 'SELECT o.*, u.name AS user_name, u.phone AS user_phone FROM orders o JOIN users u ON u.id = o.user_id WHERE o.id = $1', [orderId]))!;
  const parts = await rows(q, `SELECT p.*, s.address AS partner_address, l.name AS locality_name FROM order_parts p JOIN partners s ON s.id = p.partner_id JOIN localities l ON l.id = s.locality_id
    WHERE p.order_id = $1 AND p.status <> 'cancelled' ORDER BY p.id`, [orderId]);
  const workshop = o.workshop_partner_id ? await one(q, 'SELECT id, address FROM partners WHERE id = $1', [o.workshop_partner_id]) : null;
  const customer = { name: o.address?.name ?? o.user_name ?? 'Customer', phone: o.address?.phone ?? o.user_phone };
  const customerAt = o.address ? `${o.address.line}, ${o.address.pin}` : '';
  const when = `${o.date} ${o.slot}`;
  const task = async (type: string, from: string, to: string, contact: unknown, partId: string | null) => {
    await q.query("DELETE FROM tasks WHERE order_id = $1 AND type = $2 AND from_text = $3 AND to_text = $4 AND status = 'open'", [orderId, type, from, to]);
    // Work a driver has already taken on or finished is never planned twice.
    await q.query(`INSERT INTO tasks (id, type, order_id, scheduled_for, from_text, to_text, contact, lat, lng, part_id) SELECT $1,$2,$3,$4,$5,$6,$7,$8,$9,$10
      WHERE NOT EXISTS (SELECT 1 FROM tasks WHERE order_id = $3 AND type = $2 AND from_text = $5 AND to_text = $6 AND status <> 'failed')`, [uuid(), type, orderId, when, from, to, JSON.stringify(contact), o.lat, o.lng, partId]);
    if (partId) await q.query('UPDATE order_parts SET collect_code = coalesce(collect_code, $2) WHERE id = $1', [partId, digits(4)]);
  };
  for (const p of parts) {
    if (o.service === 'delivery') await task('tyre_delivery', p.partner_address, customerAt, customer, p.id);
    else if (p.partner_id !== o.workshop_partner_id) await task('tyre_transfer', p.partner_address, workshop!.address, customer, p.id);
  }
  if (o.service === 'pickup') {
    await task('vehicle_pickup', customerAt, workshop!.address, customer, null);
    await task('vehicle_return', workshop!.address, customerAt, customer, null);
  }
  if (o.service !== 'delivery' && !(await one(q, "SELECT 1 FROM jobs WHERE order_id = $1 AND status <> 'cancelled'", [orderId]))) {
    const jobId = uuid();
    await q.query('INSERT INTO jobs (id, order_id, partner_id, date, slot) VALUES ($1,$2,$3,$4,$5)', [jobId, orderId, o.workshop_partner_id, o.date, o.slot]);
    // A shop that only fits, and supplies none of the tyres, gets no new-order alert, so it is told here.
    if (!parts.some((p) => p.partner_id === o.workshop_partner_id)) await partnerEvent(q, o.workshop_partner_id, 'booking', `Fitting booked on ${o.date} at ${o.slot}.`, { orderNumber: o.number });
    const lines = await rows(q, "SELECT l.* FROM order_lines l JOIN order_parts p ON p.id = l.part_id WHERE l.order_id = $1 AND p.status <> 'cancelled' AND l.type = 'tyre'", [orderId]);
    const tyres = lines.reduce((n, l) => n + l.qty, 0);
    const add = (code: string, name: string, qty: number, price: number) => q.query('INSERT INTO job_lines (id, job_id, code, name, qty, price_paise) VALUES ($1,$2,$3,$4,$5,$6)', [uuid(), jobId, code, name, qty, price]);
    if (tyres) await add('fitting', o.free_fitting ? 'Fitting labour (free on first order)' : 'Fitting labour', tyres, o.free_fitting ? 0 : Math.round(o.bill.fittingPaise / tyres));
    for (const x of o.extras) await add(x.code, x.name, x.perTyre ? tyres : 1, x.pricePaise);
  }
}

export const readyByFor = async (q: Db, date: string, slot: string, paidAt: Date): Promise<Date> => {
  const s = await settings(q);
  const start = slot === 'asap' ? new Date(paidAt.getTime() + s.same_day_buffer_minutes * 60_000) : new Date(`${date}T${slot.slice(0, 5)}:00+05:30`);
  return start;
};

/** Removes not-yet-started work so it can be planned again after a change. */
export async function dropPlan(q: Db, orderId: string): Promise<void> {
  await q.query("DELETE FROM tasks WHERE order_id = $1 AND status IN ('open','assigned') AND NOT EXISTS (SELECT 1 FROM task_proofs pr WHERE pr.task_id = tasks.id)", [orderId]);
  await q.query("UPDATE jobs SET status = 'cancelled' WHERE order_id = $1 AND status IN ('scheduled','awaiting_approval')", [orderId]);
}
