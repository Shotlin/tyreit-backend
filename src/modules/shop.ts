// When a shop is open: weekly hours, holidays and a temporary close. Slots, answer times and ringing all read this.
import { one, rows, type Db } from '../lib/db.ts';
import { addDays, istDay, istInstant, plusMinutes } from '../lib/time.ts';

export interface WeekDay { day: number; open: boolean; from: string; to: string }
export interface Shop { opens: string; closes: string; week: WeekDay[] | null; paused_until: Date | null }
export type OpenReason = 'open' | 'paused' | 'holiday' | 'closed_day' | 'outside_hours';

const weekday = (day: string) => new Date(`${day}T00:00:00Z`).getUTCDay();

export const weekOf = (p: Shop): WeekDay[] =>
  p.week ?? Array.from({ length: 7 }, (_, day) => ({ day, open: true, from: p.opens.slice(0, 5), to: p.closes.slice(0, 5) }));

/** Opening hours on that date, or null when the weekday is closed. Holidays are checked separately. */
export function hoursOn(p: Shop, day: string): { from: string; to: string } | null {
  const d = weekOf(p).find((w) => w.day === weekday(day));
  return d?.open ? { from: d.from, to: d.to } : null;
}

export async function holidaysOf(q: Db, partnerId: string): Promise<Set<string>> {
  const list = await rows(q, "SELECT day FROM partner_holidays WHERE partner_id = $1 AND day >= (now() AT TIME ZONE 'Asia/Kolkata')::date - 1", [partnerId]);
  return new Set(list.map((r) => String(r.day).slice(0, 10)));
}

/** The first moment at or after `at` when the shop is open. */
export function nextOpen(p: Shop, holidays: Set<string>, at: Date): Date | null {
  const t = p.paused_until && p.paused_until > at ? p.paused_until : at;
  for (let i = 0; i <= 120; i++) {
    const day = addDays(istDay(t), i);
    const h = holidays.has(day) ? null : hoursOn(p, day);
    if (!h) continue;
    const start = istInstant(day, h.from);
    const from = start > t ? start : t;
    if (from < istInstant(day, h.to)) return from;
  }
  return null;
}

export function openState(p: Shop, holidays: Set<string>, at = new Date()): { openNow: boolean; reason: OpenReason; nextOpenAt: Date | null } {
  const day = istDay(at);
  const h = hoursOn(p, day);
  const reason: OpenReason = p.paused_until && p.paused_until > at ? 'paused'
    : holidays.has(day) ? 'holiday'
    : !h ? 'closed_day'
    : at < istInstant(day, h.from) || at >= istInstant(day, h.to) ? 'outside_hours' : 'open';
  return { openNow: reason === 'open', reason, nextOpenAt: reason === 'open' ? null : nextOpen(p, holidays, at) };
}

/** The time a shop has to answer a new order. It starts when the shop is next open. */
export async function answerBy(q: Db, partnerId: string, from = new Date()): Promise<Date> {
  const p = (await one(q, 'SELECT opens, closes, week, paused_until, sla_minutes FROM partners WHERE id = $1', [partnerId]))!;
  return plusMinutes(nextOpen(p, await holidaysOf(q, partnerId), from) ?? from, p.sla_minutes);
}
