import { db, one, rows, tx } from '../lib/db.ts';
import { actor, found, me, uuidParam, type Handlers } from '../lib/http.ts';
import { uuid } from '../lib/ids.ts';
import { audit, notify } from '../lib/records.ts';
import { ownFiles } from './files.ts';

/** Staff notes are read by staff only: they are never selected for a customer or a partner. */
async function ticketViews(list: any[], staff = false) {
  const messages = await rows(db, 'SELECT * FROM ticket_messages WHERE ticket_id = ANY($1) AND (NOT internal OR $2) ORDER BY id', [list.map((t) => t.id), staff]);
  return list.map((t) => ({
    id: t.id, number: t.number, topic: t.topic, status: t.status, orderId: t.order_id, createdAt: t.created_at.toISOString(), escalated: t.escalated,
    ...(staff ? { priority: t.priority, assigneeId: t.assignee_id } : {}),
    messages: messages.filter((m) => m.ticket_id === t.id).map((m) => ({ at: m.created_at.toISOString(), from: m.from_support ? 'support' : 'you', body: m.body, ...(staff ? { internal: m.internal } : {}) })),
  }));
}
export const staffTicket = async (id: string) => (await ticketViews([found(await one(db, 'SELECT * FROM tickets WHERE id = $1', [id]))], true))[0];
const ticketById = async (id: string) => (await ticketViews([found(await one(db, 'SELECT * FROM tickets WHERE id = $1', [id]))]))[0];

/** A partner's tickets belong to the business, a customer's to the person. */
const mine = (userId: string, partner: string | null) => (partner ? { sql: 'partner_id = $1', arg: partner } : { sql: 'partner_id IS NULL AND user_id = $1', arg: userId });

export async function openTicket(userId: string, partner: string | null, topic: string, orderId: string | null, message: string, fileIds: string[]) {
  await ownFiles(userId, partner, fileIds);
  const id = uuid();
  await tx(async (q) => {
    if (orderId) {
      found(await one(q, partner ? 'SELECT 1 FROM order_parts WHERE order_id = $1 AND partner_id = $2' : 'SELECT 1 FROM orders WHERE id = $1 AND user_id = $2', [orderId, partner ?? userId]));
    }
    await q.query('INSERT INTO tickets (id, user_id, partner_id, topic, order_id) VALUES ($1,$2,$3,$4,$5)', [id, userId, partner, topic, orderId]);
    await q.query('INSERT INTO ticket_messages (id, ticket_id, author_id, from_support, body, file_ids) VALUES ($1,$2,$3,false,$4,$5)', [uuid(), id, userId, message, JSON.stringify(fileIds)]);
  });
  return ticketById(id);
}

export const supportHandlers: Handlers = {
  async tickets(c) {
    const who = mine(me(c).id, me(c).partnerId);
    return { items: await ticketViews(await rows(db, `SELECT * FROM tickets WHERE ${who.sql} ORDER BY id DESC LIMIT 100`, [who.arg])) };
  },
  async ticketAdd(c) {
    return openTicket(me(c).id, me(c).partnerId, c.body.topic, c.body.orderId ?? null, c.body.message, c.body.fileIds ?? []);
  },
  async ticket(c) {
    const who = mine(me(c).id, me(c).partnerId);
    return (await ticketViews([found(await one(db, `SELECT * FROM tickets WHERE ${who.sql} AND id = $2`, [who.arg, uuidParam(c)]))]))[0];
  },
  async ticketReply(c) {
    const who = mine(me(c).id, me(c).partnerId);
    const t = found(await one(db, `UPDATE tickets SET status = CASE WHEN status IN ('resolved','closed','waiting_customer') THEN 'open' ELSE status END WHERE ${who.sql} AND id = $2 RETURNING id`, [who.arg, uuidParam(c)]));
    await db.query('INSERT INTO ticket_messages (id, ticket_id, author_id, from_support, body) VALUES ($1,$2,$3,false,$4)', [uuid(), t.id, me(c).id, c.body.message]);
    return ticketById(t.id);
  },

  async aTickets(c) {
    return { items: await ticketViews(await rows(db, 'SELECT * FROM tickets WHERE ($1::text IS NULL OR status = $1) ORDER BY escalated DESC, id DESC LIMIT 200', [c.query.status ?? null]), true) };
  },
  async aTicketReply(c) {
    const id = uuidParam(c);
    await tx(async (q) => {
      const t = found(await one(q, 'UPDATE tickets SET status = coalesce($2, status) WHERE id = $1 RETURNING *', [id, c.body.status ?? null]));
      if (c.body.message) {
        await q.query('INSERT INTO ticket_messages (id, ticket_id, author_id, from_support, body, internal) VALUES ($1,$2,$3,true,$4,$5)', [uuid(), id, me(c).id, c.body.message, c.body.internal ?? false]);
        if (!c.body.internal) await notify(q, t.user_id, 'ticket_reply', `Support replied to ${t.number}.`);
      }
      await audit(q, actor(c), 'ticket.updated', 'ticket', id, { status: c.body.status, replied: !!c.body.message });
    });
    return staffTicket(id);
  },
};
