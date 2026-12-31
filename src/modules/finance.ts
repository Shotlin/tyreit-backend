// Refunds, returns, the ledger, payouts to partners, reconciliation and reports.
import { AppError } from '../contract/errors.ts';
import { db, decodeCursor, one, paged, rows, tx, type Db } from '../lib/db.ts';
import { actor, found, me, uuidParam, type Handlers } from '../lib/http.ts';
import { uuid } from '../lib/ids.ts';
import { audit, enqueue, notify, orderEvent, partnerEvent, raise } from '../lib/records.ts';
import { lockOrder } from './lifecycle.ts';
import { post, refundLimit, requestRefund } from './money.ts';
import { BLOCKING, payoutDates } from './payouts.ts';
import { changeView } from './orders.ts';
import { touchStock } from './pricing.ts';
import { csv } from './partner.ts';

const REFUND_SQL = 'SELECT r.*, o.number FROM refunds r JOIN orders o ON o.id = r.order_id';
const refundView = (r: any) => ({ id: r.id, orderId: r.order_id, orderNumber: r.number, amountPaise: r.amount_paise, reason: r.reason, status: r.status, createdAt: r.created_at.toISOString() });
const refundById = async (id: string) => refundView(found(await one(db, `${REFUND_SQL} WHERE r.id = $1`, [id])));

/** A refund nobody's share was reversed for is the platform's own cost. */
const bookGoodwill = (q: Db, orderId: string, amount: number) => post(q, orderId, 'manual refund', [{ account: 'refund_expense', amount }, { account: 'customer_balance', amount: -amount }]);

// ---------------------------------------------------------------- returns, replacements, exchanges
const lineFor = async (q: Db, changeId: string) => (await one(q, `SELECT c.*, l.partner_id, l.part_id, l.offer_id, l.unit_net_paise, l.unit_price_paise, l.qty, o.number, o.city, o.user_id AS customer_id
  FROM change_requests c JOIN order_lines l ON l.id = c.line_id JOIN orders o ON o.id = c.order_id WHERE c.id = $1`, [changeId]))!;

/** Puts the tyres going to the customer aside as soon as the exchange or replacement is agreed. */
async function holdReplacement(q: Db, c: any) {
  if (c.type === 'return') return;
  const offer = c.type === 'replacement' ? { offer_id: c.offer_id } : found(await one(q, 'SELECT offer_id FROM listings WHERE product_id = $1 AND city = $2', [c.new_product_id, c.city]));
  const got = await q.query('UPDATE offers SET reserved = reserved + $2 WHERE id = $1 AND on_hand - reserved >= $2', [offer.offer_id, c.qty]);
  if (!got.rowCount) throw new AppError('OUT_OF_STOCK', 'The replacement is not in stock right now.');
  await q.query('UPDATE change_requests SET replacement_offer_id = $2 WHERE id = $1', [c.id, offer.offer_id]);
  await touchStock(q, [offer.offer_id]);
}

/** Gives back tyre money and takes the matching share off the partner and the platform. */
async function reverseShares(q: Db, c: any, amount: number, netAmount: number, needsApproval: boolean, reason: string, couponShare = 0) {
  await post(q, c.order_id, 'exchange or return', [
    { account: 'supplier_payable', partnerId: c.partner_id, amount: netAmount },
    { account: 'platform_commission', amount: amount + couponShare - netAmount },
    { account: 'marketing_expense', amount: -couponShare },
    { account: 'customer_balance', amount: -amount },
  ]);
  const settlement = await one(q, 'SELECT * FROM settlements WHERE part_id = $1 FOR UPDATE', [c.part_id]);
  if (settlement?.status === 'pending' || settlement?.status === 'failed') await q.query('UPDATE settlements SET adjustment_paise = adjustment_paise - $2 WHERE id = $1', [settlement.id, netAmount]);
  else if (settlement && netAmount > 0) await raise(q, 'payment_mismatch', `The partner was already paid. Recover ₹${netAmount / 100} for order ${c.number} from the next payout.`, c.order_id, c.part_id);
  await requestRefund(q, c.order_id, amount, reason, { partId: c.part_id, needsApproval });
}

async function completeChange(q: Db, c: any, needsApprovalAbove: number, role: string) {
  const needsApproval = (amount: number) => role !== 'owner' && amount > needsApprovalAbove;
  if (c.type === 'return') {
    const full = c.unit_price_paise * c.qty;
    const amount = -c.difference_paise; // what the customer paid for these, after any discount code
    await reverseShares(q, c, amount, c.unit_net_paise * c.qty, needsApproval(amount), `Return: ${c.reason}`, full - amount);
  } else {
    if (c.difference_paise > 0 && !(await one(q, "SELECT 1 FROM payments WHERE change_request_id = $1 AND status = 'paid'", [c.id]))) throw new AppError('INVALID_STATE', 'The customer has not paid the price difference yet.');
    if (c.difference_paise < 0) {
      const amount = -c.difference_paise;
      const next = await one(q, 'SELECT net_paise FROM offers WHERE id = $1', [c.replacement_offer_id]);
      const net = Math.min(Math.max((c.unit_net_paise - (next?.net_paise ?? c.unit_net_paise)) * c.qty, 0), amount);
      await reverseShares(q, c, amount, net, needsApproval(amount), 'Price difference on size exchange');
    }
    await q.query('UPDATE offers SET on_hand = greatest(on_hand - $2, 0), reserved = greatest(reserved - $2, 0) WHERE id = $1', [c.replacement_offer_id, c.qty]);
    await touchStock(q, [c.replacement_offer_id]);
  }
  // What came back is set aside for inspection, never put straight back on sale.
  await q.query('UPDATE offers SET damaged = damaged + $2 WHERE id = $1', [c.offer_id, c.qty]);
}

async function decideChange(q: Db, id: string, status: 'approved' | 'rejected' | 'completed', note: string | null, userId: string, role: string) {
  const ref = found(await one(q, 'SELECT order_id FROM change_requests WHERE id = $1', [id]));
  await lockOrder(q, ref.order_id);
  const c = await lineFor(q, id);
  const allowed: Record<string, string[]> = { requested: ['approved', 'rejected'], approved: ['completed', 'rejected'] };
  if (!allowed[c.status]?.includes(status)) throw new AppError('INVALID_STATE', `A ${c.status} request cannot become ${status}.`);
  if (status === 'approved') await holdReplacement(q, c);
  if (status === 'completed') await completeChange(q, c, await refundLimit(q), role);
  if (status === 'rejected' && c.status === 'approved') {
    if (await one(q, "SELECT 1 FROM payments WHERE change_request_id = $1 AND status = 'paid'", [c.id])) throw new AppError('INVALID_STATE', 'The difference is already paid. Complete the exchange, then refund if needed.');
    if (c.replacement_offer_id) {
      await q.query('UPDATE offers SET reserved = greatest(reserved - $2, 0) WHERE id = $1', [c.replacement_offer_id, c.qty]);
      await touchStock(q, [c.replacement_offer_id]);
    }
  }
  const row = await one(q, 'UPDATE change_requests SET status = $2, note = coalesce($3, note), decided_by = $4, decided_at = now() WHERE id = $1 RETURNING *', [id, status, note, userId]);
  await partnerEvent(q, c.partner_id, 'change_request', `The ${c.type.replace('_', ' ')} on order ${c.number} is ${status}.`, { partId: c.part_id, orderNumber: c.number, needsAck: status === 'approved' });
  await orderEvent(q, c.order_id, `change_${status}`, `Your ${c.type.replace('_', ' ')} request is ${status}.`);
  await notify(q, c.customer_id, `change_${status}`, `Your request on order ${c.number} is ${status}.`);
  return row;
}

// ---------------------------------------------------------------- reports
const REPORTS: Record<string, { columns: string[]; sql: string }> = {
  sales: {
    columns: ['date', 'order', 'brand', 'sku', 'size', 'qty', 'price_rupees', 'net_rupees', 'status'],
    sql: `SELECT (o.created_at AT TIME ZONE 'Asia/Kolkata')::date, o.number, l.brand_name, l.sku, l.size, l.qty, l.unit_price_paise / 100.0, l.unit_net_paise / 100.0, o.status
      FROM orders o JOIN order_lines l ON l.order_id = o.id WHERE o.paid_paise > 0 AND o.created_at >= $1::date - 1 AND (o.created_at AT TIME ZONE 'Asia/Kolkata')::date BETWEEN $1 AND $2 ORDER BY o.id LIMIT 50000`,
  },
  partners: {
    columns: ['partner', 'parts', 'fulfilled', 'cancelled', 'rejected_ever', 'net_rupees'],
    sql: `SELECT s.legal_name, count(p.id)::int, count(*) FILTER (WHERE p.status IN ('fulfilled','completed'))::int, count(*) FILTER (WHERE p.status = 'cancelled')::int, s.rejected_count,
      coalesce(sum(p.net_paise) FILTER (WHERE p.status IN ('fulfilled','completed')), 0) / 100.0
      FROM partners s LEFT JOIN order_parts p ON p.partner_id = s.id AND (p.created_at AT TIME ZONE 'Asia/Kolkata')::date BETWEEN $1 AND $2 GROUP BY s.id ORDER BY s.legal_name`,
  },
  finance: {
    columns: ['date', 'account', 'debit_rupees', 'credit_rupees'],
    sql: `SELECT (created_at AT TIME ZONE 'Asia/Kolkata')::date AS d, account, sum(debit_paise) / 100.0, sum(credit_paise) / 100.0 FROM ledger_entries
      WHERE (created_at AT TIME ZONE 'Asia/Kolkata')::date BETWEEN $1 AND $2 GROUP BY d, account ORDER BY d, account`,
  },
  services: {
    columns: ['date', 'job_status', 'service', 'approval', 'count', 'value_rupees'],
    sql: `SELECT j.date, j.status, l.name, l.approval, sum(l.qty)::int, sum(l.price_paise * l.qty) / 100.0 FROM jobs j JOIN job_lines l ON l.job_id = j.id
      WHERE j.date BETWEEN $1 AND $2 GROUP BY j.date, j.status, l.name, l.approval ORDER BY j.date, l.name`,
  },
};

export const financeHandlers: Handlers = {
  async aRefunds(c) {
    return { items: (await rows(db, `${REFUND_SQL} WHERE ($1::text IS NULL OR r.status = $1) ORDER BY r.id DESC LIMIT 500`, [c.query.status ?? null])).map(refundView) };
  },
  async aRefundAdd(c) {
    const b = c.body;
    const id = await tx(async (q) => {
      await lockOrder(q, b.orderId);
      const own = (await one(q, 'SELECT refund_limit_paise AS n FROM users WHERE id = $1', [me(c).id]))!.n;
      const needsApproval = me(c).role !== 'owner' && b.amountPaise > (own ?? (await refundLimit(q)));
      const refundId = (await requestRefund(q, b.orderId, b.amountPaise, b.reason, { actor: actor(c), needsApproval, manual: true }))!;
      if (!needsApproval) await bookGoodwill(q, b.orderId, b.amountPaise);
      await audit(q, actor(c), 'refund.requested', 'order', b.orderId, { amountPaise: b.amountPaise, needsApproval }, b.reason);
      return refundId;
    });
    return refundById(id);
  },
  async aRefundDecide(c) {
    const id = uuidParam(c);
    const { approve, reason } = c.body;
    await tx(async (q) => {
      const ref = found(await one(q, 'SELECT order_id FROM refunds WHERE id = $1', [id]));
      await lockOrder(q, ref.order_id);
      const r = await one(q, "UPDATE refunds SET status = $2, approved_by = $3 WHERE id = $1 AND status = 'awaiting_approval' RETURNING *", [id, approve ? 'processing' : 'rejected', me(c).id]);
      if (!r) throw new AppError('INVALID_STATE', 'This refund is not waiting for approval.');
      if (approve) {
        if (r.manual) await bookGoodwill(q, r.order_id, r.amount_paise);
        await enqueue(q, 'refund', { refundId: id });
      } else {
        if (!reason) throw new AppError('REASON_REQUIRED');
        await q.query(`UPDATE orders SET payment_status = CASE WHEN EXISTS (SELECT 1 FROM refunds WHERE order_id = $1 AND status IN ('processing','awaiting_approval')) THEN 'refund_pending'
          WHEN refunded_paise > 0 THEN 'part_refunded' ELSE 'paid' END WHERE id = $1`, [r.order_id]);
      }
      await audit(q, actor(c), approve ? 'refund.approved' : 'refund.rejected', 'refund', id, { amountPaise: r.amount_paise }, reason);
    });
    return refundById(id);
  },

  async aChanges(c) {
    return { items: (await rows(db, 'SELECT * FROM change_requests WHERE ($1::text IS NULL OR status = $1) ORDER BY id DESC LIMIT 500', [c.query.status ?? null])).map(changeView) };
  },
  async aChangeDecide(c) {
    const id = uuidParam(c);
    return tx(async (q) => {
      const row = await decideChange(q, id, c.body.status, c.body.note ?? null, me(c).id, me(c).role);
      await audit(q, actor(c), `change.${c.body.status}`, 'change_request', id, { orderId: row.order_id }, c.body.note);
      return changeView(row);
    });
  },

  async aLedger(c) {
    const limit = c.query.limit ?? 50;
    const after = decodeCursor(c.query.cursor, 1)?.[0] ?? null;
    const list = await rows(db, 'SELECT * FROM ledger_entries WHERE ($1::uuid IS NULL OR id < $1) AND ($2::uuid IS NULL OR order_id = $2) AND ($3::text IS NULL OR account = $3) ORDER BY id DESC LIMIT $4',
      [after, c.query.orderId ?? null, c.query.account ?? null, limit + 1]);
    const p = paged(list, limit, (x) => [x.id]);
    return { items: p.items.map((x) => ({ id: x.id, journalId: x.journal_id, at: x.created_at.toISOString(), account: x.account, partnerId: x.partner_id, debitPaise: x.debit_paise, creditPaise: x.credit_paise, orderId: x.order_id, memo: x.memo })), nextCursor: p.nextCursor };
  },
  async aSettlements(c) {
    const list = await rows(db, `SELECT s.*, p.legal_name, o.number FROM settlements s JOIN partners p ON p.id = s.partner_id JOIN orders o ON o.id = s.order_id
      WHERE ($1::text IS NULL OR s.status = $1) ORDER BY s.id DESC LIMIT 500`, [c.query.status ?? null]);
    const when = await payoutDates(db, list as any);
    return { items: list.map((s) => ({ ...when.get(s.id)!, id: s.id, partnerId: s.partner_id, partnerName: s.legal_name, orderNumber: s.number, amountPaise: s.net_paise + s.adjustment_paise, status: s.status, createdAt: s.created_at.toISOString(), reference: s.reference })) };
  },
  async aSettle(c) {
    const id = uuidParam(c);
    const { status, reference } = c.body;
    await tx(async (q) => {
      const s = found(await one(q, 'SELECT s.*, p.payout_account_ref, o.number FROM settlements s JOIN partners p ON p.id = s.partner_id JOIN orders o ON o.id = s.order_id WHERE s.id = $1 FOR UPDATE OF s', [id]));
      if (s.status === 'settled' || s.status === 'reversed') throw new AppError('INVALID_STATE', 'A finished payout is never edited. Post an adjustment instead.');
      if (!s.payout_account_ref) throw new AppError('INVALID_STATE', 'The partner has no payout account on record.');
      const hold = (await payoutDates(q, [s])).get(s.id)!;
      if (status !== 'failed' && hold.holdReason && BLOCKING.includes(hold.holdReason)) throw new AppError('INVALID_STATE', `This payout is on hold. ${hold.holdText}`);
      if (status === 'settled' && !reference) throw new AppError('VALIDATION', 'Record the bank or provider reference.');
      await q.query("UPDATE settlements SET status = $2, reference = coalesce($3, reference), settled_at = CASE WHEN $2 = 'settled' THEN now() ELSE settled_at END WHERE id = $1", [id, status, reference ?? null]);
      if (status === 'settled') {
        const amount = s.net_paise + s.adjustment_paise;
        await post(q, s.order_id, `payout ${reference}`, [{ account: 'supplier_payable', partnerId: s.partner_id, amount }, { account: 'gateway_clearing', amount: -amount }]);
        await partnerEvent(q, s.partner_id, 'payout', `₹${(amount / 100).toLocaleString('en-IN')} paid for order ${s.number}.`, { partId: s.part_id, orderNumber: s.number });
      }
      await audit(q, actor(c), `settlement.${status}`, 'settlement', id, { reference: reference ?? null });
    });
    return { ok: true };
  },

  async aReconcile(c) {
    // The recent window only: older days were checked when they were recent, and the tables grow without limit.
    const since = "now() - interval '35 days'";
    const checked = (await one(db, `SELECT count(*)::int AS n FROM payments WHERE created_at > ${since} AND status = 'paid'`))!.n;
    const checks: [string, string][] = [
      ['unbooked_payment', `SELECT o.id AS ref, o.id AS order_id, 'Paid payments ' || p.total || ' paise, ledger shows ' || coalesce(l.total, 0) AS detail
        FROM orders o JOIN (SELECT order_id, sum(amount_paise) AS total FROM payments WHERE status = 'paid' AND created_at > ${since} GROUP BY order_id) p ON p.order_id = o.id
        LEFT JOIN (SELECT order_id, sum(debit_paise) AS total FROM ledger_entries WHERE memo = 'payment received' AND account = 'gateway_clearing' AND created_at > ${since} GROUP BY order_id) l ON l.order_id = o.id
        WHERE p.total IS DISTINCT FROM l.total OR o.paid_paise <> p.total`],
      ['unbalanced_journal', `SELECT journal_id AS ref, (array_agg(order_id))[1] AS order_id, 'Debits and credits differ' AS detail FROM ledger_entries WHERE created_at > ${since} GROUP BY journal_id HAVING sum(debit_paise) <> sum(credit_paise)`],
      ['refund_total', `SELECT o.id AS ref, o.id AS order_id, 'Order says ' || o.refunded_paise || ' refunded, refunds add to ' || coalesce(sum(r.amount_paise), 0) AS detail FROM orders o
        LEFT JOIN refunds r ON r.order_id = o.id AND r.status = 'processed' WHERE o.created_at > ${since} GROUP BY o.id HAVING o.refunded_paise <> coalesce(sum(r.amount_paise), 0)`],
      ['stuck_refund', `SELECT id AS ref, order_id, 'Refund not finished after an hour' AS detail FROM refunds WHERE status IN ('processing','failed') AND created_at BETWEEN ${since} AND now() - interval '1 hour'`],
      ['pending_payment', `SELECT p.id AS ref, p.order_id, 'No answer from the provider for a payment started over 30 minutes ago' AS detail FROM payments p JOIN orders o ON o.id = p.order_id
        WHERE p.status = 'created' AND o.status = 'awaiting_payment' AND p.created_at BETWEEN ${since} AND now() - interval '30 minutes'`],
      ['unbooked_payout', `SELECT s.id AS ref, s.order_id, 'Marked paid with no ledger entry' AS detail FROM settlements s WHERE s.status = 'settled' AND s.settled_at > ${since}
        AND s.net_paise + s.adjustment_paise <> 0 AND NOT EXISTS (SELECT 1 FROM ledger_entries l WHERE l.order_id = s.order_id AND l.memo LIKE 'payout%' AND l.partner_id = s.partner_id)`],
    ];
    const issues: { kind: string; ref: string; detail: string }[] = [];
    for (const [kind, sql] of checks) {
      for (const r of await rows(db, `${sql} LIMIT 100`)) {
        issues.push({ kind, ref: r.ref, detail: r.detail });
        await raise(db, kind === 'pending_payment' ? 'payment_pending' : 'payment_mismatch', `${kind}: ${r.detail}`, r.order_id);
      }
    }
    await audit(db, actor(c), 'finance.reconciled', 'finance', null, { checkedPayments: checked, issues: issues.length });
    return { checkedPayments: checked, issues };
  },

  async aReport(c) {
    const report = found(Object.hasOwn(REPORTS, c.params.name!) ? REPORTS[c.params.name!] : null);
    const { from, to } = c.query;
    const list = (await db.query({ text: report.sql, values: [from, to], rowMode: 'array' } as any)).rows as unknown[][];
    await audit(db, actor(c), 'report.exported', 'report', c.params.name!, { from, to, rows: list.length });
    c.reply.type('text/csv; charset=utf-8').header('content-disposition', `attachment; filename="${c.params.name}-${from}-${to}.csv"`);
    return c.reply.send(csv([report.columns, ...list.map((r) => r.map((v) => (v instanceof Date ? v.toISOString() : (v as string | number | null))))]));
  },
};
