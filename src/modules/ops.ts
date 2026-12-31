// Drivers and the workshop: custody of tyres and vehicles, job cards and extra work.
import { AppError } from '../contract/errors.ts';
import { hit } from '../lib/cache.ts';
import { db, one, rows, tx, type Db } from '../lib/db.ts';
import { actor, found, me, uuidParam, type Handlers } from '../lib/http.ts';
import { uuid } from '../lib/ids.ts';
import { audit, notify, orderEvent, raise } from '../lib/records.ts';
import { settings } from '../lib/settings.ts';
import { istDay } from '../lib/time.ts';
import { fileLink, ownFiles } from './files.ts';
import { fulfilPart, lockOrder, recompute, setPart } from './lifecycle.ts';
import { refreshBill, allocate, refundExcess } from './money.ts';

// ---------------------------------------------------------------- driver tasks
async function taskViews(q: Db, list: any[], forDriver: boolean) {
  if (!list.length) return [];
  const proofs = await rows(q, 'SELECT * FROM task_proofs WHERE task_id = ANY($1) ORDER BY id', [list.map((t) => t.id)]);
  const lines = await rows(q, 'SELECT order_id, part_id, brand_name, name, size, type, qty FROM order_lines WHERE order_id = ANY($1) ORDER BY id', [list.map((t) => t.order_id)]);
  const codes = new Map((await rows(q, 'SELECT id, collect_code FROM order_parts WHERE id = ANY($1)', [list.map((t) => t.part_id).filter(Boolean)])).map((p) => [p.id, p.collect_code]));
  return list.map((t) => {
    // The runner's code is shown only to the person who has to say it, and only until they have the goods.
    const code = forDriver && t.status === 'assigned' && codes.get(t.part_id) ? `Give the service partner this code: ${codes.get(t.part_id)}.` : null;
    return {
      id: t.id, type: t.type, status: t.status, orderId: t.order_id, orderNumber: t.number, driverId: t.driver_id, scheduledFor: t.scheduled_for, from: t.from_text, to: t.to_text,
      // What to check at the handover: this part's tyres, or the whole order when a vehicle is moved.
      items: lines.filter((l) => (t.part_id ? l.part_id === t.part_id : l.order_id === t.order_id)).map((l) => ({ name: `${l.brand_name} ${l.name}`, size: l.size, type: l.type, qty: l.qty })),
      contact: t.contact, lat: t.lat, lng: t.lng, notes: [t.notes, code].filter(Boolean).join(' ') || null,
      proofs: proofs.filter((p) => p.task_id === t.id).map((p) => ({ at: p.created_at.toISOString(), status: p.status, odometerKm: p.odometer_km, fuel: p.fuel, notes: p.notes, photoUrls: p.file_ids.map(fileLink) })),
    };
  });
}
const TASK_SQL = 'SELECT t.*, o.number FROM tasks t JOIN orders o ON o.id = t.order_id';
const taskById = async (id: string, forDriver = false) => (await taskViews(db, [found(await one(db, `${TASK_SQL} WHERE t.id = $1`, [id]))], forDriver))[0];

const NEXT: Record<string, string[]> = {
  assigned: ['collected', 'failed'], collected: ['in_transit', 'failed'], in_transit: ['received', 'completed', 'failed'], received: ['completed', 'failed'],
};

async function checkCustomerCode(taskId: string, order: any, otp: string | undefined) {
  if (!otp) throw new AppError('OTP_INVALID', 'Ask the customer for their code.');
  if ((await hit(`task:${taskId}`, 900)).count > 5) throw new AppError('OTP_LOCKED');
  if (otp !== order.handover_otp) throw new AppError('OTP_INVALID', 'That code does not match the order.');
}

/** What each step must show before it is accepted, and what it changes on the order. */
async function driverStep(q: Db, task: any, order: any, b: any, who: ReturnType<typeof actor>) {
  const vehicle = task.type === 'vehicle_pickup' || task.type === 'vehicle_return';
  const part = task.part_id ? await one(q, 'SELECT * FROM order_parts WHERE id = $1', [task.part_id]) : null;
  if (b.status === 'failed') {
    if (!b.notes) throw new AppError('REASON_REQUIRED', 'Say why it failed.');
    await raise(q, 'failed_delivery', `${task.type.replace('_', ' ')}: ${b.notes}`, order.id, task.part_id);
    if (part?.status === 'in_transit' && task.type === 'tyre_delivery') await setPart(q, part, 'ready', who, 'We could not deliver today. We will arrange a new time.');
    return;
  }
  if (vehicle && b.status === 'collected') {
    if (b.odometerKm === undefined || !b.fuel || !b.fileIds?.length) throw new AppError('VALIDATION', 'Record the odometer, the fuel level and at least one photo of the vehicle.');
    if (task.type === 'vehicle_pickup') {
      if (!b.customerAuthorised) throw new AppError('VALIDATION', 'The customer must authorise the pickup and the drive.');
      await checkCustomerCode(task.id, order, b.otp);
      await orderEvent(q, order.id, 'vehicle_collected', 'We have collected your vehicle.', who);
    } else {
      const job = await one(q, "SELECT status FROM jobs WHERE order_id = $1 AND status <> 'cancelled'", [order.id]);
      if (job?.status !== 'completed') throw new AppError('INVALID_STATE', 'The workshop has not finished the job.');
      await orderEvent(q, order.id, 'vehicle_returning', 'Your vehicle is on its way back.', who);
    }
  }
  if (vehicle && task.type === 'vehicle_return' && b.status === 'completed') {
    if (b.odometerKm === undefined || !b.fileIds?.length) throw new AppError('VALIDATION', 'Record the odometer and a photo at handover.');
    await checkCustomerCode(task.id, order, b.otp);
    const parts = await rows(q, "SELECT * FROM order_parts WHERE order_id = $1 AND status IN ('ready','in_transit') ORDER BY id", [order.id]);
    for (const p of parts) await fulfilPart(q, p, who);
    await orderEvent(q, order.id, 'vehicle_returned', 'Your vehicle is back with you.', who);
  }
  if (!vehicle && b.status === 'collected' && part?.status !== 'in_transit') throw new AppError('INVALID_STATE', 'The service partner has not handed these tyres over yet. Give them your code first.');
  if (task.type === 'tyre_delivery' && b.status === 'completed') {
    await checkCustomerCode(task.id, order, b.otp);
    await fulfilPart(q, part, who);
  }
  if (task.type === 'tyre_transfer' && b.status === 'completed') await orderEvent(q, order.id, 'arrived', 'Your tyres reached the service partner.', who, { internal: true });
}

// ---------------------------------------------------------------- workshop jobs
async function jobViews(q: Db, list: any[]) {
  const techs = new Map((await rows(q, 'SELECT id, name FROM users WHERE id = ANY($1)', [list.map((j) => j.technician_id).filter(Boolean)])).map((u) => [u.id, u.name]));
  const lines = await rows(q, 'SELECT * FROM job_lines WHERE job_id = ANY($1) ORDER BY id', [list.map((j) => j.id)]);
  // Name and vehicle only: the workshop needs to know the car, not how to reach its owner.
  const whose = new Map((await rows(q, `SELECT j.id, u.name, concat_ws(' · ', v.label, v.front_size, v.plate) AS vehicle FROM jobs j
    LEFT JOIN orders o ON o.id = j.order_id LEFT JOIN visits x ON x.id = j.visit_id
    LEFT JOIN users u ON u.id = coalesce(o.user_id, x.user_id) LEFT JOIN customer_vehicles v ON v.id = coalesce(o.vehicle_id, x.vehicle_id) WHERE j.id = ANY($1)`, [list.map((j) => j.id)])).map((r) => [r.id, r]));
  return list.map((j) => ({
    id: j.id, orderId: j.order_id, visitId: j.visit_id, partnerId: j.partner_id, date: j.date, slot: j.slot, status: j.status,
    lines: lines.filter((l) => l.job_id === j.id).map((l) => ({ id: l.id, name: l.name, qty: l.qty, pricePaise: l.price_paise, approval: l.approval })),
    odometerKm: j.odometer_km, notes: j.notes, refusedFitmentReason: j.refused_reason,
    customerName: whose.get(j.id)?.name ?? j.walk_in?.name ?? null, vehicle: whose.get(j.id)?.vehicle || j.walk_in?.vehicle || null,
    bay: j.bay, technicianId: j.technician_id, technicianName: techs.get(j.technician_id) ?? null, fitmentVerified: j.fitment_verified,
    signedOffAt: j.signed_off_at ? j.signed_off_at.toISOString() : null, walkIn: j.walk_in,
  }));
}
const jobById = async (id: string) => (await jobViews(db, [found(await one(db, 'SELECT * FROM jobs WHERE id = $1', [id]))]))[0];

const JOB_NEXT: Record<string, string[]> = {
  scheduled: ['checked_in', 'cancelled'], checked_in: ['in_progress', 'cancelled'], awaiting_approval: ['cancelled'], in_progress: ['completed', 'cancelled'], completed: [], cancelled: [],
};

/** Finishing a job hands over whatever was fitted at the workshop and has not been handed over yet. */
async function finishJob(q: Db, job: any, who: ReturnType<typeof actor>) {
  if (!job.order_id && !job.visit_id) return; // a walk-in has nothing to hand over
  if (job.visit_id) {
    await q.query("UPDATE visits SET status = 'completed' WHERE id = $1 AND status = 'booked'", [job.visit_id]);
    return;
  }
  const order = (await one(q, 'SELECT * FROM orders WHERE id = $1', [job.order_id]))!;
  if (await one(q, "SELECT 1 FROM job_lines WHERE job_id = $1 AND approval = 'pending'", [job.id])) throw new AppError('INVALID_STATE', 'The customer has not answered about the extra work.');
  const parts = await rows(q, `SELECT p.*, EXISTS (SELECT 1 FROM tasks t WHERE t.part_id = p.id AND t.type = 'tyre_transfer' AND t.status = 'completed') AS arrived
    FROM order_parts p WHERE p.order_id = $1 AND p.status NOT IN ('cancelled','fulfilled','completed') ORDER BY p.id`, [order.id]);
  const here = (p: any) => (p.partner_id === job.partner_id ? p.status === 'ready' : p.arrived && p.status === 'in_transit');
  if (parts.some((p) => !here(p))) throw new AppError('INVALID_STATE', 'Not all tyres are ready at the workshop yet.');
  // For pickup and drop the handover happens when the vehicle is returned, with the customer's code.
  if (order.service === 'pickup') await orderEvent(q, order.id, 'work_done', 'The work on your vehicle is done.', who);
  else for (const p of parts) await fulfilPart(q, p, who);
}

/** Moves a job on. The caller has locked the order and the job, and decided who may do what. */
export async function applyJobUpdate(q: Db, job: any, b: any, who: ReturnType<typeof actor>, userId: string): Promise<void> {
  const id = job.id;
  const verified = b.fitmentVerified ?? job.fitment_verified;
  if (b.status && b.status !== job.status) {
    if (!JOB_NEXT[job.status]?.includes(b.status)) throw new AppError('INVALID_STATE', `A job that is ${job.status} cannot become ${b.status}.`);
    // SVC-04: the tyres are checked against the vehicle before the work counts as done.
    if (b.status === 'completed' && job.order_id && !verified) throw new AppError('INVALID_STATE', 'Record that the tyres and fitment were checked against the vehicle.');
    if (b.status === 'completed') await finishJob(q, job, who);
  }
  if (b.signOff && (!verified || (b.status ?? job.status) !== 'completed')) throw new AppError('INVALID_STATE', 'Only a finished job with a fitment check can be signed off.');
  await q.query('UPDATE jobs SET bay = coalesce($2, bay), technician_id = coalesce($3, technician_id), fitment_verified = $4, signed_off_by = CASE WHEN $5 THEN $6::uuid ELSE signed_off_by END, signed_off_at = CASE WHEN $5 THEN now() ELSE signed_off_at END WHERE id = $1',
    [id, b.bay ?? null, b.technicianId ?? null, verified, b.signOff ?? false, userId]);
  await q.query('UPDATE jobs SET status = coalesce($2, status), odometer_km = coalesce($3, odometer_km), notes = coalesce($4, notes), refused_reason = coalesce($5, refused_reason) WHERE id = $1',
    [id, b.status ?? null, b.odometerKm ?? null, b.notes ?? null, b.refusedFitmentReason ?? null]);
  if (b.refusedFitmentReason && job.order_id) {
    await raise(q, 'wrong_tyre', `Fitment refused: ${b.refusedFitmentReason}`, job.order_id);
    await orderEvent(q, job.order_id, 'fitment_refused', `We did not fit the tyres: ${b.refusedFitmentReason}`, who);
  }
  if (job.order_id && b.status === 'cancelled') {
    await refreshBill(q, job.order_id);
    await allocate(q, job.order_id, 'job cancelled');
    await refundExcess(q, job.order_id, 'The extra work was cancelled.', who);
  }
}

export const opsHandlers: Handlers = {
  async aTasks(c) {
    const list = await rows(db, `${TASK_SQL} WHERE ($1::text IS NULL OR t.status = $1) AND ($2::text IS NULL OR t.type = $2) ORDER BY t.id DESC LIMIT 500`, [c.query.status ?? null, c.query.type ?? null]);
    return { items: await taskViews(db, list, false) };
  },
  async aTaskAssign(c) {
    const id = uuidParam(c);
    await tx(async (q) => {
      const driver = await one(q, `SELECT d.licence_number, d.licence_expires, d.insurance_ref, d.insurance_expires, d.available FROM users u LEFT JOIN driver_profiles d ON d.user_id = u.id
        WHERE u.id = $1 AND u.audience = 'staff' AND u.role = 'driver' AND u.active AND u.deleted_at IS NULL`, [c.body.driverId]);
      if (!driver) throw new AppError('VALIDATION', 'Choose an active driver.');
      const task = found(await one(q, 'SELECT type FROM tasks WHERE id = $1', [id]));
      const today = istDay();
      if (driver.available === false) throw new AppError('VALIDATION', 'This driver is marked unavailable.');
      if (driver.licence_expires && driver.licence_expires < today) throw new AppError('VALIDATION', 'This driver\'s licence has expired.');
      // LOG-04: a customer's vehicle is only given to a driver with a licence and insurance on record.
      if ((task.type === 'vehicle_pickup' || task.type === 'vehicle_return') &&
        !(driver.licence_number && driver.licence_expires && driver.insurance_ref && driver.insurance_expires && driver.insurance_expires >= today)) {
        throw new AppError('VALIDATION', 'Record this driver\'s licence and insurance before giving them a customer\'s vehicle.');
      }
      found(await one(q, "UPDATE tasks SET driver_id = $2, status = 'assigned' WHERE id = $1 AND status IN ('open','assigned','failed') RETURNING id", [id, c.body.driverId]));
      await notify(q, c.body.driverId, 'task_assigned', 'You have a new task.');
      await audit(q, actor(c), 'task.assigned', 'task', id, { driverId: c.body.driverId });
    });
    return taskById(id);
  },
  async dTasks(c) {
    const list = await rows(db, `${TASK_SQL} WHERE t.driver_id = $1 AND (t.status NOT IN ('completed','failed') OR t.created_at > now() - interval '2 days') ORDER BY t.id LIMIT 100`, [me(c).id]);
    return { items: await taskViews(db, list, true) };
  },
  async dTaskUpdate(c) {
    const id = uuidParam(c);
    const b = c.body;
    const userId = me(c).id;
    await ownFiles(userId, null, b.fileIds);
    await tx(async (q) => {
      const mine = me(c).role === 'driver';
      const ref = found(await one(q, 'SELECT order_id FROM tasks WHERE id = $1 AND ($2::uuid IS NULL OR driver_id = $2)', [id, mine ? userId : null]));
      const order = await lockOrder(q, ref.order_id);
      const task = (await one(q, 'SELECT * FROM tasks WHERE id = $1', [id]))!;
      if (!NEXT[task.status]?.includes(b.status)) throw new AppError('INVALID_STATE', `A task that is ${task.status} cannot become ${b.status}.`);
      await driverStep(q, task, order, b, actor(c));
      await q.query('UPDATE tasks SET status = $2 WHERE id = $1', [id, b.status]);
      await q.query('INSERT INTO task_proofs (id, task_id, status, odometer_km, fuel, notes, file_ids, lat, lng, authorised, by_user) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)',
        [uuid(), id, b.status, b.odometerKm ?? null, b.fuel ?? null, b.notes ?? null, JSON.stringify(b.fileIds ?? []), b.lat ?? null, b.lng ?? null, b.customerAuthorised ?? null, userId]);
      await recompute(q, order.id);
    });
    return taskById(id, me(c).role === 'driver');
  },

  async aJobs(c) {
    // A technician sees the jobs given to them; the office sees all.
    const own = me(c).role === 'technician' ? me(c).id : null;
    const list = await rows(db, 'SELECT * FROM jobs WHERE ($1::date IS NULL OR date = $1) AND ($2::text IS NULL OR status = $2) AND ($3::uuid IS NULL OR technician_id = $3) ORDER BY date DESC, slot, id LIMIT 500', [c.query.date ?? null, c.query.status ?? null, own]);
    return { items: await jobViews(db, list) };
  },
  async aJobUpdate(c) {
    const id = uuidParam(c);
    const b = c.body;
    await tx(async (q) => {
      const ref = found(await one(q, 'SELECT order_id FROM jobs WHERE id = $1', [id]));
      if (ref.order_id) await lockOrder(q, ref.order_id);
      const job = (await one(q, 'SELECT * FROM jobs WHERE id = $1 FOR UPDATE', [id]))!;
      if (me(c).role === 'technician') {
        if (job.technician_id !== me(c).id) throw new AppError('NOT_FOUND');
        if (b.bay !== undefined || b.technicianId !== undefined || b.status === 'cancelled') throw new AppError('FORBIDDEN', 'The office assigns and cancels jobs.');
      }
      if (b.technicianId && !(await one(q, "SELECT 1 FROM users WHERE id = $1 AND role = 'technician' AND active AND deleted_at IS NULL", [b.technicianId]))) throw new AppError('VALIDATION', 'Choose an active technician.');
      await applyJobUpdate(q, job, b, actor(c), me(c).id);
      if (job.order_id) await recompute(q, job.order_id);
      await audit(q, actor(c), 'job.updated', 'job', id, b);
    });
    return jobById(id);
  },
  async aJobLine(c) {
    const id = uuidParam(c);
    const s = await settings();
    const service = found(s.extras.find((x) => x.code === c.body.serviceCode));
    await tx(async (q) => {
      const ref = found(await one(q, 'SELECT order_id FROM jobs WHERE id = $1', [id]));
      if (!ref.order_id) throw new AppError('INVALID_STATE', 'Extra work on a walk-in visit is agreed and billed at the counter.');
      const order = await lockOrder(q, ref.order_id);
      const job = (await one(q, 'SELECT * FROM jobs WHERE id = $1 FOR UPDATE', [id]))!;
      if (['completed', 'cancelled'].includes(job.status)) throw new AppError('INVALID_STATE');
      await q.query("INSERT INTO job_lines (id, job_id, code, name, qty, price_paise, approval) VALUES ($1,$2,$3,$4,$5,$6,'pending')", [uuid(), id, service.code, service.name, c.body.qty, service.pricePaise]);
      if (job.status !== 'scheduled') await q.query("UPDATE jobs SET status = 'awaiting_approval' WHERE id = $1", [id]);
      await refreshBill(q, order.id);
      await orderEvent(q, order.id, 'approval_needed', `Please approve extra work: ${service.name}.`, actor(c));
      await notify(q, order.user_id, 'approval_needed', `Order ${order.number}: please approve ${service.name} in the app.`);
      await audit(q, actor(c), 'job.line_added', 'job', id, { service: service.code, qty: c.body.qty });
    });
    return jobById(id);
  },
};
