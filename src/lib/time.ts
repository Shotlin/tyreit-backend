// The business runs on India time (UTC+05:30, no daylight saving).
const IST_MS = 5.5 * 3600_000;
export const istDay = (at: Date = new Date()) => new Date(at.getTime() + IST_MS).toISOString().slice(0, 10);
export const addDays = (day: string, n: number) => new Date(Date.parse(`${day}T00:00:00Z`) + n * 86400_000).toISOString().slice(0, 10);
export const istInstant = (day: string, hhmm: string) => new Date(`${day}T${hhmm.slice(0, 5)}:00+05:30`);
export const plusMinutes = (at: Date, n: number) => new Date(at.getTime() + n * 60_000);
export const addMonths = (day: string, n: number) => {
  const d = new Date(`${day}T00:00:00Z`);
  d.setUTCMonth(d.getUTCMonth() + n);
  return d.toISOString().slice(0, 10);
};
