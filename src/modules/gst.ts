// GST arithmetic for a retail price that already includes tax, plus the few lookups a bill needs.

export const STATES: Record<string, string> = {
  '01': 'Jammu and Kashmir', '02': 'Himachal Pradesh', '03': 'Punjab', '04': 'Chandigarh', '05': 'Uttarakhand', '06': 'Haryana', '07': 'Delhi', '08': 'Rajasthan', '09': 'Uttar Pradesh',
  '10': 'Bihar', '11': 'Sikkim', '12': 'Arunachal Pradesh', '13': 'Nagaland', '14': 'Manipur', '15': 'Mizoram', '16': 'Tripura', '17': 'Meghalaya', '18': 'Assam', '19': 'West Bengal',
  '20': 'Jharkhand', '21': 'Odisha', '22': 'Chhattisgarh', '23': 'Madhya Pradesh', '24': 'Gujarat', '26': 'Dadra and Nagar Haveli and Daman and Diu', '27': 'Maharashtra', '29': 'Karnataka',
  '30': 'Goa', '31': 'Lakshadweep', '32': 'Kerala', '33': 'Tamil Nadu', '34': 'Puducherry', '35': 'Andaman and Nicobar Islands', '36': 'Telangana', '37': 'Andhra Pradesh', '38': 'Ladakh',
};

// First three digits of a PIN code to GST state code: the ranges the postal circles use.
const PINS: [number, number, string][] = [
  [110, 110, '07'], [121, 136, '06'], [140, 159, '03'], [160, 160, '04'], [161, 169, '03'], [171, 177, '02'], [180, 193, '01'], [194, 194, '38'],
  [201, 243, '09'], [244, 249, '05'], [250, 261, '09'], [262, 263, '05'], [264, 285, '09'], [301, 345, '08'], [360, 395, '24'], [396, 396, '26'],
  [400, 402, '27'], [403, 403, '30'], [404, 445, '27'], [450, 488, '23'], [490, 497, '22'], [500, 509, '36'], [515, 535, '37'], [560, 591, '29'],
  [600, 643, '33'], [670, 695, '32'], [700, 736, '19'], [737, 737, '11'], [744, 744, '35'], [751, 770, '21'], [781, 788, '18'], [790, 792, '12'],
  [793, 794, '17'], [795, 795, '14'], [796, 796, '15'], [797, 798, '13'], [799, 799, '16'], [800, 813, '10'], [814, 835, '20'], [841, 855, '10'],
];
export function stateOfPin(pin: string): string | null {
  const n = Number(pin.slice(0, 3));
  return PINS.find(([from, to]) => n >= from && n <= to)?.[2] ?? null;
}

const CODE = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ';
/** The shape and the check digit of a GSTIN. It does not prove the number is registered. */
export function validGstin(g: string): boolean {
  if (!/^\d{2}[A-Z]{5}\d{4}[A-Z][1-9A-Z]Z[0-9A-Z]$/.test(g) || !STATES[g.slice(0, 2)]) return false;
  let sum = 0;
  for (let i = 0; i < 14; i++) {
    const product = CODE.indexOf(g[i]!) * (i % 2 === 0 ? 1 : 2);
    sum += Math.floor(product / 36) + (product % 36);
  }
  return CODE[(36 - (sum % 36)) % 36] === g[14];
}

/** Splits a tax-inclusive amount. CGST and SGST are always equal, and the parts add back to the price exactly. */
export function split(totalPaise: number, ratePercent: number, interState: boolean) {
  if (interState) {
    const igst = Math.round((totalPaise * ratePercent) / (100 + ratePercent));
    return { taxablePaise: totalPaise - igst, cgstPaise: 0, sgstPaise: 0, igstPaise: igst };
  }
  const half = Math.round((totalPaise * ratePercent) / (100 + ratePercent) / 2);
  return { taxablePaise: totalPaise - 2 * half, cgstPaise: half, sgstPaise: half, igstPaise: 0 };
}

export interface GstCode { hsn: string; rate: number }
export type GstTable = Record<'tyre' | 'tube' | 'retread' | 'used', Record<string, GstCode>>;
export function codeFor(table: GstTable, item: { type: string; segment: string; condition: string }): GstCode {
  const group = item.type === 'tube' ? 'tube' : item.condition === 'retread' ? 'retread' : item.condition === 'new' ? 'tyre' : 'used';
  return table[group][item.segment] ?? table[group].passenger_car!;
}

const ONES = ['', 'One', 'Two', 'Three', 'Four', 'Five', 'Six', 'Seven', 'Eight', 'Nine', 'Ten', 'Eleven', 'Twelve', 'Thirteen', 'Fourteen', 'Fifteen', 'Sixteen', 'Seventeen', 'Eighteen', 'Nineteen'];
const TENS = ['', '', 'Twenty', 'Thirty', 'Forty', 'Fifty', 'Sixty', 'Seventy', 'Eighty', 'Ninety'];
const under100 = (n: number) => (n < 20 ? ONES[n]! : `${TENS[Math.floor(n / 10)]} ${ONES[n % 10]}`.trim());
function number(n: number): string {
  if (n >= 1e7) return `${number(Math.floor(n / 1e7))} Crore ${number(n % 1e7)}`.trim();
  if (n >= 1e5) return `${under100(Math.floor(n / 1e5))} Lakh ${number(n % 1e5)}`.trim();
  if (n >= 1000) return `${under100(Math.floor(n / 1000))} Thousand ${number(n % 1000)}`.trim();
  if (n >= 100) return `${ONES[Math.floor(n / 100)]} Hundred ${number(n % 100)}`.trim();
  return under100(n);
}
export const inWords = (paise: number) => {
  const rupees = Math.floor(paise / 100);
  const rest = paise % 100;
  return `Rupees ${number(rupees) || 'Zero'}${rest ? ` and ${under100(rest)} Paise` : ''} only`;
};
