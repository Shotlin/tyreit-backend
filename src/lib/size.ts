export interface TyreSize { key: string; width: number | null; aspect: number | null; rim: number | null }

/**
 * One key for the many ways a size is written: "185/65 R15", "185-65-15" and "1856515" give "185/65-15";
 * "80/100-18", "10.00-20", "23.5 R25" and "295/80R22.5" work the same way.
 */
export function parseSize(input: string): TyreSize | null {
  const s = input.toUpperCase().replace(/\s+/g, ' ').trim();
  let m = /^(\d{2,3})\s*[/\\ -]\s*(\d{2,3})\s*[- ]?\s*(?:Z?R|B)?\s*[- ]?\s*(\d{2}(?:\.\d)?)/.exec(s);
  if (!m) m = /^(\d{3})(\d{2})(\d{2})$/.exec(s.replace(/[^\d]/g, '').length === 7 && !s.includes('.') ? s.replace(/[^\d]/g, '') : '');
  if (m) return { key: `${m[1]}/${m[2]}-${m[3]}`, width: Number(m[1]), aspect: Number(m[2]), rim: Number(m[3]) };
  m = /^(\d{1,2}(?:\.\d{1,2})?)\s*(?:[- X]|R|-R)\s*(\d{1,2}(?:\.\d)?)(?!\d)/.exec(s);
  if (m) return { key: `${m[1]}-${m[2]}`, width: Number(m[1]), aspect: null, rim: Number(m[2]) };
  return null;
}
export const sizeKey = (input: string) => parseSize(input)?.key ?? null;
