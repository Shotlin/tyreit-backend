// Business numbers the owner can change from the dashboard. Every default here is a placeholder to confirm.
import { db, rows, type Db } from './db.ts';

export const DEFAULTS = {
  support_phone: '+910000000000',
  whatsapp_number: '+910000000000',
  pickup_fee_paise: 12900,
  pickup_radius_km: 15,
  delivery_min_per_tyre_paise: 5000,
  delivery_slabs: [{ uptoKm: 5, perTyrePaise: 5000 }, { uptoKm: 10, perTyrePaise: 7000 }, { uptoKm: 20, perTyrePaise: 10000 }],
  fitting_per_tyre_paise: { two_wheeler: 5000, three_wheeler: 6000, passenger_car: 7500, scv: 10000, lcv: 15000, hcv: 30000, tractor: 30000, otr: 100000 },
  max_qty_by_segment: { two_wheeler: 4, three_wheeler: 6, passenger_car: 5, scv: 8, lcv: 10, hcv: 24, tractor: 6, otr: 12 },
  extras: [
    { code: 'balancing', name: 'Wheel balancing', description: 'Stops the steering from shaking at speed', perTyre: true, pricePaise: 9000, wasPaise: 12000 },
    { code: 'alignment', name: 'Wheel alignment', description: 'Measured on a machine at the service partner', perTyre: false, pricePaise: 34900, wasPaise: 45000 },
    { code: 'nitrogen', name: 'Nitrogen fill', description: 'Holds pressure longer than air', perTyre: true, pricePaise: 4000, wasPaise: 5000 },
  ],
  hold_minutes: 10,
  quote_minutes: 10,
  confirmation_minutes: 120,
  stock_stale_hours: 72,
  same_day_buffer_minutes: 30,
  visit_slots: ['09:00', '10:00', '11:00', '12:00', '14:00', '15:00', '16:00', '17:00'],
  delivery_windows: ['09:00-12:00', '12:00-15:00', '15:00-18:00'],
  booking_days_ahead: 10,
  first_fitting_free: true,
  min_margin_paise: 5000,
  /** Refunds above this wait for the owner. */
  refund_approval_limit_paise: 500000,
  conditions_enabled: ['new', 'retread', 'refurbished'],
  disclose_seller_details: false,
  vehicle_years_back: 15,
  return_policy: 'Change, return or replacement costs you nothing. If the tyre size changes, you pay or get back the price difference.',
  exchange_policy: 'A different size is billed at its own price: you pay the difference, or we refund it.',
  grievance_contact: '',
  banners: [] as { title: string; body: string; link: string | null }[],
  /** Order alerts: how often a phone rings, when the office is told, and when it gives up. */
  ring_repeat_seconds: 30,
  ring_escalate_after_seconds: 600,
  ring_max_minutes: 120,
  /** Off: a closed shop gets one quiet notice and rings at opening time. */
  ring_outside_hours: false,
  vendor_app: { min_version: '1.0.0', latest_version: '1.0.0', update_url: '' },
  /** HSN code and GST percent printed on dealers' bills, by product and vehicle. A CA must confirm these (docs/GST.md). */
  gst_codes: {
    tyre: { two_wheeler: { hsn: '401140', rate: 18 }, three_wheeler: { hsn: '401190', rate: 18 }, passenger_car: { hsn: '401110', rate: 18 }, scv: { hsn: '401120', rate: 18 }, lcv: { hsn: '401120', rate: 18 }, hcv: { hsn: '401120', rate: 18 }, tractor: { hsn: '401170', rate: 5 }, otr: { hsn: '401180', rate: 18 } },
    retread: { two_wheeler: { hsn: '401219', rate: 18 }, three_wheeler: { hsn: '401219', rate: 18 }, passenger_car: { hsn: '401211', rate: 18 }, scv: { hsn: '401212', rate: 18 }, lcv: { hsn: '401212', rate: 18 }, hcv: { hsn: '401212', rate: 18 }, tractor: { hsn: '401219', rate: 5 }, otr: { hsn: '401219', rate: 18 } },
    used: { two_wheeler: { hsn: '401220', rate: 18 }, three_wheeler: { hsn: '401220', rate: 18 }, passenger_car: { hsn: '401220', rate: 18 }, scv: { hsn: '401220', rate: 18 }, lcv: { hsn: '401220', rate: 18 }, hcv: { hsn: '401220', rate: 18 }, tractor: { hsn: '401220', rate: 18 }, otr: { hsn: '401220', rate: 18 } },
    tube: { two_wheeler: { hsn: '401390', rate: 18 }, three_wheeler: { hsn: '401390', rate: 18 }, passenger_car: { hsn: '401310', rate: 18 }, scv: { hsn: '401310', rate: 18 }, lcv: { hsn: '401310', rate: 18 }, hcv: { hsn: '401310', rate: 18 }, tractor: { hsn: '401390', rate: 5 }, otr: { hsn: '401390', rate: 18 } },
  },
};
export type Settings = typeof DEFAULTS;
export type SettingKey = keyof Settings;

let cached: { at: number; value: Settings } | null = null;
/** Cached a few seconds per instance, so a change reaches every instance quickly without a query per request. */
export async function settings(q: Db = db): Promise<Settings> {
  if (cached && Date.now() - cached.at < 5000) return cached.value;
  let found: { key: string; value: unknown }[];
  try {
    found = await rows<{ key: string; value: unknown }>(q, 'SELECT key, value FROM settings');
  } catch (e) {
    // A short database outage must not take the app's start-up screen with it.
    if (!cached || q !== db) throw e;
    cached.at = Date.now();
    return cached.value;
  }
  const value = { ...DEFAULTS, ...Object.fromEntries(found.map((r) => [r.key, r.value])) } as Settings;
  cached = { at: Date.now(), value };
  return value;
}
export const forgetSettings = () => { cached = null; };
