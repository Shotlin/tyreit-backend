// Background work: the outbox (messages, refunds, exceptions) and the timers. Every job takes its own rows
// with SKIP LOCKED or a lease, so any number of workers can run side by side.
import { config } from './config.ts';
import { db, one, rows, tx, type Db } from './lib/db.ts';
import { uuid } from './lib/ids.ts';
import { enqueue, raise } from './lib/records.ts';
import { settings } from './lib/settings.ts';
import { expireModifications } from './modules/changes.ts';
import { expireHolds } from './modules/lifecycle.ts';
import { completeRefund } from './modules/money.ts';
import { ringPhones } from './modules/ringing.ts';
import { repriceBatch, repriceMany, ruleFilter, touchStock } from './modules/pricing.ts';
import { provider } from './providers/payment.ts';
import { sendMessage } from './providers/sms.ts';
import { whatsappShop } from './modules/growth.ts';

const MAX_ATTEMPTS = 10;
// Jobs mostly wait on a provider, so several run at once; otherwise one slow message holds up the rest past their lease.
const AT_ONCE = config.demo ? 2 : 10; // the test server keeps a very small pool
const done = (q: Db, id: number) => q.query('UPDATE outbox SET done_at = now(), last_error = NULL WHERE id = $1', [id]);

const TOPICS: Record<string, (id: number, payload: any) => Promise<void>> = {
  async notify(id, { userId, template, body }) {
    const u = await one(db, 'SELECT consent_push, consent_whatsapp, consent_sms, deleted_at FROM users WHERE id = $1', [userId]);
    const channels = u && !u.deleted_at ? ([['push', u.consent_push], ['whatsapp', u.consent_whatsapp], ['sms', u.consent_sms]] as const).filter(([, on]) => on).map(([c]) => c) : [];
    const sent: [string, string][] = [];
    for (const channel of channels) sent.push([channel, await sendMessage(channel, userId, body)]);
    await tx(async (q) => {
      for (const [channel, status] of sent) await q.query('INSERT INTO notifications (id, user_id, channel, template, body, status) VALUES ($1,$2,$3,$4,$5,$6)', [uuid(), userId, channel, template, body, status]);
      await done(q, id);
    });
  },
  /** A WhatsApp to a shop that asked for them, while the order still waits for its answer. */
  async partner_alert(id, { partnerId, partId, template }) {
    const w = await one(db, `SELECT s.whatsapp_alerts, coalesce(s.alert_whatsapp, s.phone) AS number, p.status, p.accept_by, o.number AS order_number
      FROM order_parts p JOIN orders o ON o.id = p.order_id JOIN partners s ON s.id = p.partner_id WHERE p.id = $1 AND p.partner_id = $2`, [partId, partnerId]);
    if (w?.whatsapp_alerts && w.status === 'placed') {
      const by = w.accept_by?.toLocaleString('en-IN', { timeZone: 'Asia/Kolkata', day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit' }) ?? 'soon';
      await whatsappShop(partnerId, w.number, template, template === 'tyreit_new_order' ? [w.order_number, by] : [w.order_number]);
    }
    await done(db, id);
  },
  async refund(id, { refundId }) {
    const r = await one(db, "SELECT r.*, p.provider_payment_id FROM refunds r LEFT JOIN payments p ON p.id = r.payment_id WHERE r.id = $1 AND r.status = 'processing'", [refundId]);
    if (!r) return void (await done(db, id));
    // The refund id is the provider's idempotency key, so a retry after a crash cannot pay twice.
    const { providerRef } = await provider().refund({ providerPaymentId: r.provider_payment_id, amountPaise: r.amount_paise, key: r.id });
    await tx(async (q) => {
      await q.query('SELECT 1 FROM orders WHERE id = $1 FOR UPDATE', [r.order_id]);
      await completeRefund(q, r.id, providerRef);
      await done(q, id);
    });
  },
  async exception(id, { kind, orderId, detail }) {
    await tx(async (q) => {
      await raise(q, kind, detail, orderId);
      await done(q, id);
    });
  },
  async reprice(id, { filter, after }) {
    await tx(async (q) => {
      const next = await repriceBatch(q, filter, after);
      if (next) await enqueue(q, 'reprice', { filter, after: next });
      await done(q, id);
    });
  },
  async stock_alert(id, { productId }) {
    await tx(async (q) => {
      const listing = await one(q, 'SELECT l.stock_rank, p.name, p.size_label FROM listings l JOIN products p ON p.id = l.product_id WHERE l.product_id = $1 AND l.stock_rank < 2 LIMIT 1', [productId]);
      if (listing) {
        const waiting = await rows(q, 'UPDATE stock_alerts SET notified_at = now() WHERE product_id = $1 AND notified_at IS NULL AND user_id IN (SELECT user_id FROM stock_alerts WHERE product_id = $1 AND notified_at IS NULL LIMIT 500) RETURNING user_id', [productId]);
        for (const w of waiting) await q.query('INSERT INTO outbox (topic, payload) VALUES ($1,$2)', ['notify', JSON.stringify({ userId: w.user_id, template: 'back_in_stock', body: `${listing.name} ${listing.size_label} is back in stock.` })]);
        if (waiting.length === 500) await q.query('INSERT INTO outbox (topic, payload) VALUES ($1,$2)', ['stock_alert', JSON.stringify({ productId })]);
      }
      await done(q, id);
    });
  },
};

/** Takes a batch on a 60 second lease and carries it out. Returns how many were taken. */
export async function drainOutbox(batch = 50): Promise<number> {
  const jobs = await rows(db, `UPDATE outbox SET attempts = attempts + 1, available_at = now() + interval '60 seconds'
    WHERE id IN (SELECT id FROM outbox WHERE done_at IS NULL AND available_at <= now() AND attempts < ${MAX_ATTEMPTS} ORDER BY available_at, id FOR UPDATE SKIP LOCKED LIMIT $1)
    RETURNING id, topic, payload, attempts`, [batch]);
  const queue = jobs.sort((a, b) => a.id - b.id);
  const taken = queue.length;
  await Promise.all(Array.from({ length: Math.min(AT_ONCE, taken) }, async () => {
    for (let job; (job = queue.shift()); ) await perform(job);
  }));
  return taken;
}

async function perform(job: { id: number; topic: string; payload: unknown; attempts: number }) {
  try {
    const run = TOPICS[job.topic];
    if (!run) throw new Error(`Unknown topic ${job.topic}`);
    await run(job.id, job.payload);
  } catch (e: any) {
    await db.query(`UPDATE outbox SET last_error = $2, available_at = now() + make_interval(secs => $3) WHERE id = $1`, [job.id, String(e?.message ?? e).slice(0, 500), Math.min(2 ** job.attempts * 5, 3600)]);
    if (job.attempts >= MAX_ATTEMPTS) await raise(db, job.topic === 'refund' ? 'cancellation_refund' : 'payment_pending', `Background job ${job.id} (${job.topic}) failed ${MAX_ATTEMPTS} times: ${e?.message}`);
  }
}

/** Raises each problem once: an exception of the same kind for the same thing is never opened twice. */
async function sweep(sql: string, kind: Parameters<typeof raise>[1], detail: string) {
  for (const r of await rows(db, `${sql} LIMIT 200`)) await raise(db, kind, detail, r.order_id, r.part_id ?? null);
}

/** Approved price rules whose start date has arrived. */
async function startRules() {
  await tx(async (q) => {
    const due = await rows(q, "UPDATE price_rules SET applied = true WHERE id IN (SELECT id FROM price_rules WHERE NOT applied AND active AND status = 'approved' AND effective_from <= now() FOR UPDATE SKIP LOCKED) RETURNING *");
    for (const rule of due) await repriceMany(q, ruleFilter(rule));
  });
}

/** Frequent timers: unpaid holds, unpaid changes, missed response times. */
export async function runTimers(): Promise<void> {
  await expireHolds(tx);
  await expireModifications(tx);
  await startRules();
  await sweep(`SELECT p.order_id, p.id AS part_id FROM order_parts p WHERE p.status = 'placed' AND NOT p.held AND p.accept_by < now()
    AND NOT EXISTS (SELECT 1 FROM exceptions e WHERE e.kind = 'missed_sla' AND e.part_id = p.id)`, 'missed_sla', 'The partner has not accepted the order in time.');
  await sweep(`SELECT o.id AS order_id FROM orders o JOIN jobs j ON j.order_id = o.id WHERE j.status = 'scheduled' AND j.date < (now() AT TIME ZONE 'Asia/Kolkata')::date
    AND NOT EXISTS (SELECT 1 FROM exceptions e WHERE e.kind = 'missed_appointment' AND e.order_id = o.id)`, 'missed_appointment', 'The appointment day passed without a check-in.');
}

/** Slow housekeeping: next months' partitions, stale stock, and rows that have served their purpose. */
export async function runHousekeeping(): Promise<void> {
  await db.query('SELECT ensure_partitions(3)');
  const s = await settings();
  const stale = await rows(db, 'SELECT o.id FROM listings l JOIN offers o ON o.id = l.offer_id WHERE l.stock_rank = 0 AND o.stock_updated_at < now() - make_interval(hours => $1) LIMIT 5000', [s.stock_stale_hours]);
  await touchStock(db, stale.map((r) => r.id));
  // In slices: one huge DELETE would hit the statement timeout and then never succeed.
  for (const [table, old] of [
    ['idempotency_keys', "created_at < now() - interval '2 days'"],
    ['otp_requests', "expires_at < now() - interval '1 day'"],
    ['sessions', "expires_at < now() - interval '30 days'"],
    ['quotes', "order_id IS NULL AND expires_at < now() - interval '7 days'"],
    ['outbox', "done_at < now() - interval '7 days'"],
    ['shared_counters', 'until < now()'],
  ]) {
    for (let n = 0; n < 200; n++) {
      const gone = await db.query(`DELETE FROM ${table} WHERE ctid IN (SELECT ctid FROM ${table} WHERE ${old} LIMIT 5000)`);
      if ((gone.rowCount ?? 0) < 5000) break;
    }
  }
}

/** True once per interval across every instance. */
async function due(name: string, seconds: number): Promise<boolean> {
  const r = await db.query(`INSERT INTO job_clock AS c (name, ran_at) VALUES ($1, now()) ON CONFLICT (name) DO UPDATE SET ran_at = now()
    WHERE c.ran_at <= now() - make_interval(secs => $2) RETURNING name`, [name, seconds]);
  return !!r.rowCount;
}

/** Where there is no always-on worker: one short pass of whatever has come due, run after a request. */
export async function tick(log: { error: (o: unknown, msg: string) => void }): Promise<void> {
  try {
    await drainOutbox(20);
    if (await due('ring', 3)) await ringPhones();
    if (await due('timers', 10)) await runTimers();
    if (await due('housekeeping', 3600)) await runHousekeeping();
  } catch (err) {
    log.error({ err }, 'background pass failed');
  }
}

/** Runs until `stop` is called. Errors are logged and the loop carries on. */
export function startWorker(log: { error: (o: unknown, msg: string) => void }) {
  let running = true;
  let nextTimers = 0;
  let nextHousekeeping = 0;
  let nextRing = 0;
  const loop = (async () => {
    while (running) {
      let busy = false;
      try {
        busy = (await drainOutbox()) > 0;
        if (Date.now() >= nextRing) { nextRing = Date.now() + 2000; await ringPhones(); }
        if (Date.now() >= nextTimers) { nextTimers = Date.now() + 5000; await runTimers(); }
        if (Date.now() >= nextHousekeeping) { nextHousekeeping = Date.now() + 3600_000; await runHousekeeping(); }
      } catch (err) {
        log.error({ err }, 'worker pass failed');
      }
      if (!busy && running) await new Promise((r) => setTimeout(r, 1000));
    }
  })();
  return async () => { running = false; await loop; };
}
