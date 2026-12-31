// Vendor app version 2, stage 4: the shop's own numbers, WhatsApp alerts and warranty claims.
// Every query about a shop is limited to that shop.
import { hit } from '../lib/cache.ts';
import { AppError } from '../contract/errors.ts';
import { db, one, rows, tx, type Db } from '../lib/db.ts';
import { actor, found, me, partnerId, uuidParam, type Handlers } from '../lib/http.ts';
import { uuid } from '../lib/ids.ts';
import { audit, partnerEvent } from '../lib/records.ts';
import { addDays, istDay, istInstant } from '../lib/time.ts';
import { sendWhatsapp, whatsappDelivery, type Template } from '../providers/whatsapp.ts';
import { fileLink, ownFiles } from './files.ts';

// ---------------------------------------------------------------- my shop's numbers
const NAMED = "SELECT o.id, o.product_id, o.on_hand - o.reserved AS free, o.status, b.name || ' ' || p.name AS name, p.size_label AS size FROM offers o JOIN products p ON p.id = o.product_id JOIN brands b ON b.id = p.brand_id";
const tyres = (n: number) => `${n} ${n === 1 ? 'tyre' : 'tyres'}`;

export async function insights(partner: string, days: number) {
  const since = addDays(istDay(), -(days - 1));
  const from = istInstant(since, '00:00');
  const [offers, online, counter, asked, refused, answers] = await Promise.all([
    rows(db, `${NAMED} WHERE o.partner_id = $1`, [partner]),
    rows(db, `SELECT l.offer_id, sum(l.qty)::int AS n FROM order_parts p JOIN order_lines l ON l.part_id = p.id
      WHERE p.partner_id = $1 AND p.status IN ('fulfilled','completed') AND p.fulfilled_at >= $2 GROUP BY l.offer_id`, [partner, from]),
    rows(db, "SELECT offer_id, -sum(delta)::int AS n FROM stock_moves WHERE partner_id = $1 AND reason = 'counter_sale' AND created_at >= $2 GROUP BY offer_id", [partner, from]),
    // Customers who asked to be told when a tyre of this shop's brands is back, where this shop has none. Only a count.
    rows(db, `SELECT p.id AS product_id, b.name || ' ' || p.name AS name, p.size_label AS size, count(*)::int AS n
      FROM stock_alerts a JOIN products p ON p.id = a.product_id JOIN brands b ON b.id = p.brand_id
      WHERE a.notified_at IS NULL AND p.brand_id IN (SELECT brand_id FROM brand_assignments WHERE partner_id = $1 AND to_at IS NULL)
        AND NOT EXISTS (SELECT 1 FROM offers o WHERE o.partner_id = $1 AND o.product_id = p.id AND o.on_hand > o.reserved)
      GROUP BY p.id, b.name, p.name, p.size_label ORDER BY n DESC, p.id LIMIT 20`, [partner]),
    rows(db, `SELECT m.product_id, b.name || ' ' || p.name AS name, p.size_label AS size, sum(m.qty)::int AS n
      FROM partner_misses m JOIN products p ON p.id = m.product_id JOIN brands b ON b.id = p.brand_id
      WHERE m.partner_id = $1 AND m.created_at >= $2 GROUP BY m.product_id, b.name, p.name, p.size_label ORDER BY n DESC LIMIT 20`, [partner, from]),
    // A shop's time to answer starts when it was open to hear: the deadline less the time allowed.
    one(db, `SELECT count(*)::int AS orders, s.sla_minutes,
        round((percentile_cont(0.5) WITHIN GROUP (ORDER BY greatest(extract(epoch FROM p.accepted_at - (p.accept_by - make_interval(mins => s.sla_minutes))), 0) / 60))::numeric)::int AS median,
        count(*) FILTER (WHERE p.accepted_at > p.accept_by)::int AS late,
        count(*) FILTER (WHERE p.accepted_at <= p.accept_by AND (p.ready_at IS NULL OR p.ready_by IS NULL OR p.ready_at <= p.ready_by))::int AS on_time
      FROM order_parts p JOIN partners s ON s.id = p.partner_id WHERE p.partner_id = $1 AND p.accepted_at >= $2 AND p.accept_by IS NOT NULL GROUP BY s.sla_minutes`, [partner, from]),
  ]);

  const byId = new Map(offers.map((o) => [o.id, o]));
  const sold = new Map<string, { online: number; counter: number }>();
  for (const r of online) sold.set(r.offer_id, { online: r.n, counter: 0 });
  for (const r of counter) sold.set(r.offer_id, { online: sold.get(r.offer_id)?.online ?? 0, counter: Math.max(r.n, 0) });
  const all = [...sold].filter(([id]) => byId.has(id)).map(([id, s]) => {
    const o = byId.get(id)!;
    return { offerId: id, name: o.name, size: o.size, sold: s.online + s.counter, online: s.online, counter: s.counter, free: Math.max(o.free, 0) };
  }).filter((x) => x.sold > 0).sort((a, b) => b.sold - a.sold || a.name.localeCompare(b.name));

  const runningOut = all.filter((x) => byId.get(x.offerId)!.status === 'active').map((x) => ({
    offerId: x.offerId, name: x.name, size: x.size, free: x.free,
    soldPerWeek: Math.round((x.sold / days) * 70) / 10, daysLeft: Math.floor(x.free / (x.sold / days)),
  })).filter((x) => x.free <= 2 || x.daysLeft <= 10).sort((a, b) => a.daysLeft - b.daysLeft || b.soldPerWeek - a.soldPerWeek).slice(0, 10);

  const missed = new Map<string, { productId: string; name: string; size: string; waiting: number; refused: number }>();
  const miss = (r: any) => missed.get(r.product_id) ?? missed.set(r.product_id, { productId: r.product_id, name: r.name, size: r.size, waiting: 0, refused: 0 }).get(r.product_id)!;
  for (const r of asked) miss(r).waiting = r.n;
  for (const r of refused) miss(r).refused = r.n;

  const orders = answers?.orders ?? 0;
  const onTime = orders ? Math.round((100 * answers!.on_time) / orders) : null;
  const sentences: { code: string; tone: string; text: string; values: Record<string, unknown> }[] = [];
  const say = (code: string, tone: 'good' | 'warn' | 'info', text: string, values: Record<string, unknown>) => sentences.push({ code, tone, text, values });
  const low = runningOut[0];
  if (low) {
    say('running_out', 'warn', low.free === 0 ? `${low.name} ${low.size} is finished. You were selling about ${low.soldPerWeek} a week.` : `${low.name} ${low.size}: only ${low.free} left, about ${low.daysLeft} days of sales.`,
      { name: low.name, size: low.size, free: low.free, daysLeft: low.daysLeft, soldPerWeek: low.soldPerWeek, more: runningOut.length - 1 });
  }
  if (asked[0]) say('asked_but_none', 'warn', `${asked[0].n === 1 ? '1 customer is' : `${asked[0].n} customers are`} waiting for ${asked[0].name} ${asked[0].size}.`, { name: asked[0].name, size: asked[0].size, customers: asked[0].n });
  const couldNot = refused.reduce((n, r) => n + r.n, 0);
  if (couldNot) say('could_not_supply', 'warn', `You could not supply ${tyres(couldNot)} in the last ${days} days.`, { tyres: couldNot, days });
  if (orders) {
    say('answer_time', answers!.median <= answers!.sla_minutes ? 'good' : 'warn', `You usually answer an order in ${answers!.median} ${answers!.median === 1 ? 'minute' : 'minutes'}.`, { minutes: answers!.median, allowed: answers!.sla_minutes });
    say('on_time', onTime! >= 90 ? 'good' : 'warn', `${onTime}% of your orders were on time.`, { percent: onTime, orders, days });
  }
  if (all[0]) say('top_seller', 'info', `Your best seller: ${all[0].name} ${all[0].size}, ${all[0].sold} sold in ${days} days.`, { name: all[0].name, size: all[0].size, sold: all[0].sold, days });
  if (!sentences.length) say('nothing_yet', 'info', 'Nothing to report yet. Your numbers appear as you sell.', {});

  return {
    days, since, sentences, topSellers: all.slice(0, 10), runningOut, missed: [...missed.values()].sort((a, b) => b.waiting + b.refused - a.waiting - a.refused),
    answers: { orders, medianMinutes: answers?.median ?? null, onTimePercent: onTime, late: answers?.late ?? 0 },
  };
}

/** Kept when a shop says it does not have what was ordered. */
export async function recordMiss(q: Db, partner: string, orderId: string, productId: string, qty: number) {
  await q.query('INSERT INTO partner_misses (id, partner_id, product_id, qty, order_id) VALUES ($1,$2,$3,$4,$5)', [uuid(), partner, productId, qty, orderId]);
}

// ---------------------------------------------------------------- WhatsApp
export async function whatsappShop(partner: string, number: string, template: Template, params: string[]) {
  const status = await sendWhatsapp(number, template, params);
  await db.query('INSERT INTO partner_messages (id, partner_id, template, to_masked, status) VALUES ($1,$2,$3,$4,$5)', [uuid(), partner, template, `••••${number.slice(-4)}`, status]);
  return status;
}

async function alertSettings(partner: string) {
  const p = (await one(db, 'SELECT whatsapp_alerts, alert_whatsapp, phone FROM partners WHERE id = $1', [partner]))!;
  const last = await one(db, 'SELECT status, created_at FROM partner_messages WHERE partner_id = $1 ORDER BY id DESC LIMIT 1', [partner]);
  return { whatsapp: p.whatsapp_alerts, number: p.alert_whatsapp ?? p.phone, delivery: whatsappDelivery(), lastSentAt: last?.created_at.toISOString() ?? null, lastStatus: last?.status ?? null };
}

// ---------------------------------------------------------------- warranty claims
const NEXT: Record<string, string[]> = {
  submitted: ['reviewing', 'sent_to_maker', 'approved', 'rejected'], reviewing: ['sent_to_maker', 'approved', 'rejected'],
  sent_to_maker: ['approved', 'rejected'], approved: ['closed'], rejected: ['reviewing', 'closed'], closed: [],
};
const SAID: Record<string, string> = { reviewing: 'the office is checking it', sent_to_maker: 'sent to the tyre maker', approved: 'approved', rejected: 'not accepted', closed: 'closed' };
const CLAIMS = 'SELECT w.*, o.number AS order_number, s.legal_name FROM warranty_claims w LEFT JOIN orders o ON o.id = w.order_id JOIN partners s ON s.id = w.partner_id';

const claimView = (w: any) => ({
  id: w.id, number: w.number, at: w.created_at.toISOString(), updatedAt: w.updated_at.toISOString(), status: w.status, tyreName: w.tyre_name, size: w.size, weekCode: w.week_code, serial: w.serial,
  damage: w.damage, notes: w.notes, orderNumber: w.order_number, customerName: w.customer_name, customerPhone: w.customer_phone, officeNote: w.office_note,
  photos: (w.file_ids as string[]).map((fileId) => ({ fileId, url: fileLink(fileId) })), history: w.history,
  partnerId: w.partner_id, partnerName: w.legal_name, // the dealer's answers drop these two
});
const claim = async (id: string, partner: string | null) => claimView(found(await one(db, `${CLAIMS} WHERE w.id = $1 AND ($2::uuid IS NULL OR w.partner_id = $2)`, [id, partner])));

/** Photos must be pictures this shop uploaded. */
async function photos(userId: string, partner: string, ids: string[]) {
  const unique = [...new Set(ids)];
  if (!unique.length) throw new AppError('VALIDATION', 'Add at least one photo of the damage.');
  await ownFiles(userId, partner, unique);
  const { n } = (await one(db, "SELECT count(*)::int AS n FROM files WHERE id = ANY($1) AND content_type LIKE 'image/%'", [unique]))!;
  if (n !== unique.length) throw new AppError('VALIDATION', 'Send photos, not documents.');
  return unique;
}

export const growthHandlers: Handlers = {
  pInsights: (c) => insights(partnerId(c), c.query.days ?? 30),

  pAlerts: (c) => alertSettings(partnerId(c)),
  async pAlertsSet(c) {
    const partner = partnerId(c);
    await db.query('UPDATE partners SET whatsapp_alerts = $2, alert_whatsapp = coalesce($3, alert_whatsapp) WHERE id = $1', [partner, c.body.whatsapp, c.body.number ?? null]);
    await audit(db, actor(c), 'partner.alerts', 'partner', partner, { whatsapp: c.body.whatsapp, numberChanged: !!c.body.number });
    return alertSettings(partner);
  },
  async pAlertsTest(c) {
    const partner = partnerId(c);
    const now = await alertSettings(partner);
    if (!now.whatsapp) throw new AppError('INVALID_STATE', 'Turn WhatsApp alerts on first.');
    const { count, ttl } = await hit(`watest:${partner}`, 3600);
    if (count > 5) throw new AppError('RATE_LIMITED', 'Too many test messages. Try later.', { retryAfterSeconds: ttl });
    return { delivery: now.delivery, status: await whatsappShop(partner, now.number, 'tyreit_test', []) };
  },

  async pWarrantyClaims(c) {
    const list = await rows(db, `${CLAIMS} WHERE w.partner_id = $1 AND ($2::text IS NULL OR w.status = $2) ORDER BY w.id DESC LIMIT 200`, [partnerId(c), c.query.status ?? null]);
    return { items: list.map(claimView) };
  },
  pWarrantyClaim: (c) => claim(uuidParam(c), partnerId(c)),
  async pWarrantyAdd(c) {
    const partner = partnerId(c);
    const user = me(c).id;
    const b = c.body;
    const files = await photos(user, partner, b.fileIds);
    const id = uuid();
    await tx(async (q) => {
      let orderId: string | null = null;
      if (b.orderNumber) {
        const o = await one(q, 'SELECT o.id FROM orders o JOIN order_parts p ON p.order_id = o.id WHERE o.number = upper($1) AND p.partner_id = $2 LIMIT 1', [b.orderNumber.trim(), partner]);
        if (!o) throw new AppError('VALIDATION', 'That order number is not one of yours.');
        orderId = o.id;
      }
      const { n } = (await one(q, "SELECT nextval('warranty_number') AS n"))!;
      const number = `WC-${String(n).padStart(6, '0')}`;
      await q.query(`INSERT INTO warranty_claims (id, number, partner_id, user_id, order_id, tyre_name, size, week_code, serial, damage, notes, customer_name, customer_phone, file_ids, history)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15)`,
        [id, number, partner, user, orderId, b.tyreName, b.size ?? null, b.weekCode ?? null, b.serial ?? null, b.damage, b.notes ?? null, b.customerName ?? null, b.customerPhone ?? null,
          JSON.stringify(files), JSON.stringify([{ at: new Date().toISOString(), status: 'submitted', note: null }])]);
      await audit(q, actor(c), 'warranty.submitted', 'warranty_claim', id, { number });
    });
    return claim(id, partner);
  },
  async pWarrantyPhotos(c) {
    const partner = partnerId(c);
    const id = uuidParam(c);
    const files = await photos(me(c).id, partner, c.body.fileIds);
    await tx(async (q) => {
      const w = found(await one(q, 'SELECT status, file_ids FROM warranty_claims WHERE id = $1 AND partner_id = $2 FOR UPDATE', [id, partner]));
      if (w.status === 'closed') throw new AppError('INVALID_STATE', 'This claim is closed.');
      const all = [...new Set([...w.file_ids, ...files])];
      if (all.length > 12) throw new AppError('VALIDATION', 'A claim can carry 12 photos.');
      await q.query('UPDATE warranty_claims SET file_ids = $2, updated_at = now() WHERE id = $1', [id, JSON.stringify(all)]);
    });
    return claim(id, partner);
  },

  async aWarrantyClaims(c) {
    const list = await rows(db, `${CLAIMS} WHERE ($1::text IS NULL OR w.status = $1) ORDER BY w.id DESC LIMIT 500`, [c.query.status ?? null]);
    return { items: list.map(claimView) };
  },
  async aWarrantyUpdate(c) {
    const id = uuidParam(c);
    const { status, note } = c.body;
    await tx(async (q) => {
      const w = found(await one(q, 'SELECT partner_id, number, status FROM warranty_claims WHERE id = $1 FOR UPDATE', [id]));
      if (!NEXT[w.status]!.includes(status)) throw new AppError('INVALID_STATE', `A ${w.status} claim cannot become ${status}.`);
      if (status === 'rejected' && !note) throw new AppError('REASON_REQUIRED', 'Say why the claim is not accepted.');
      await q.query('UPDATE warranty_claims SET status = $2, office_note = coalesce($3, office_note), history = history || $4::jsonb, updated_at = now() WHERE id = $1',
        [id, status, note ?? null, JSON.stringify([{ at: new Date().toISOString(), status, note: note ?? null }])]);
      await partnerEvent(q, w.partner_id, 'warranty', `Warranty claim ${w.number}: ${SAID[status]}.`);
      await audit(q, actor(c), `warranty.${status}`, 'warranty_claim', id, { number: w.number }, note);
    });
    return claim(id, null);
  },
};
