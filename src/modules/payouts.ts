// When a dealer should expect their money, and what it is waiting for.
import { rows, type Db } from '../lib/db.ts';
import { addDays, istDay } from '../lib/time.ts';

export type Hold = 'invoice_missing' | 'return_open' | 'no_bank_account' | 'bank_failed' | 'delayed';
export const HOLD_TEXT: Record<Hold, string> = {
  invoice_missing: 'Add your bill for this order.',
  return_open: 'The customer asked for a return or exchange. It is paid after that is closed.',
  no_bank_account: 'Your bank account is not on record. Ask the office to add it.',
  bank_failed: 'The bank transfer failed. The office will try again.',
  delayed: 'This is later than expected. The office can tell you why.',
};
/** These stop the office from marking the payout paid. */
export const BLOCKING: Hold[] = ['invoice_missing', 'return_open'];

/** Banks are closed on Sunday. Other bank holidays are not known here. */
const bankDay = (day: string) => (new Date(`${day}T00:00:00Z`).getUTCDay() === 0 ? addDays(day, 1) : day);

/** Adds expectedOn, holdReason and holdText to payout rows, keyed by settlement id. */
export async function payoutDates(q: Db, list: { id: string; part_id: string; partner_id: string; status: string; created_at: Date }[]) {
  const out = new Map<string, { expectedOn: string | null; holdReason: Hold | null; holdText: string | null }>();
  if (!list.length) return out;
  const facts = new Map((await rows(q, `SELECT s.id, p.settlement_days, p.payout_account_ref,
      EXISTS (SELECT 1 FROM invoices i WHERE i.part_id = s.part_id AND i.kind = 'tyre_invoice') AS invoiced,
      EXISTS (SELECT 1 FROM change_requests c JOIN order_lines l ON l.id = c.line_id WHERE l.part_id = s.part_id AND c.status IN ('requested','approved')) AS returning
    FROM settlements s JOIN partners p ON p.id = s.partner_id WHERE s.id = ANY($1)`, [list.map((s) => s.id)])).map((r) => [r.id, r]));
  const today = istDay();
  for (const s of list) {
    if (s.status === 'settled' || s.status === 'reversed') { out.set(s.id, { expectedOn: null, holdReason: null, holdText: null }); continue; }
    const f = facts.get(s.id)!;
    const expectedOn = bankDay(addDays(istDay(s.created_at), f.settlement_days));
    const holdReason: Hold | null = !f.invoiced ? 'invoice_missing' : f.returning ? 'return_open' : !f.payout_account_ref ? 'no_bank_account'
      : s.status === 'failed' ? 'bank_failed' : expectedOn < today ? 'delayed' : null;
    out.set(s.id, { expectedOn, holdReason, holdText: holdReason ? HOLD_TEXT[holdReason] : null });
  }
  return out;
}
