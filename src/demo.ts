// The hosted test server's sign-in numbers: made up, and the only ones that may sign in there.
import type { Audience } from './contract/enums.ts';

export const DEMO_NUMBERS = {
  customers: ['+919000000201', '+919000000202'],
  /** `mrf` is the company showroom. An order is fitted at the shop that supplies it, so each dealer fits. */
  dealers: { mrf: '+919000000101', ceat: '+919000000102', apollo: '+919000000103', jk: '+919000000104', bridgestone: '+919000000105', commercial: '+919000000106' },
  /** Works in the MRF shop and never sees money. */
  helper: '+919000000111',
  staff: { owner: '+919000000001', ops: '+919000000002', accounts: '+919000000003' },
  driver: '+919000000004',
  technician: '+919000000005',
};

const ALLOWED: Record<Audience, string[]> = {
  customer: DEMO_NUMBERS.customers,
  partner: [...Object.values(DEMO_NUMBERS.dealers), DEMO_NUMBERS.helper],
  staff: [...Object.values(DEMO_NUMBERS.staff), DEMO_NUMBERS.driver, DEMO_NUMBERS.technician],
};
export const demoAllowed = (phone: string, audience: Audience) => ALLOWED[audience].includes(phone);
