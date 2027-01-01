// Demo data for development and tests. Every name, number, price and coordinate here is a sample:
// replace them with the client's real dealers, price list and addresses before launch.
import { fileURLToPath } from 'node:url';
import { config } from '../src/config.ts';
import { DEMO_NUMBERS } from '../src/demo.ts';
import { hashPassword, newTotpSecret } from '../src/lib/auth.ts';
import { closeCache } from '../src/lib/cache.ts';
import { closeDb, one, tx, type Db } from '../src/lib/db.ts';
import { uuid } from '../src/lib/ids.ts';
import { forgetSettings } from '../src/lib/settings.ts';
import { sizeKey, parseSize } from '../src/lib/size.ts';
import { reprice } from '../src/modules/pricing.ts';

/** Development sign-ins. These only work with data made by this script; never use them in production. */
export const DEMO = {
  staff: {
    owner: { phone: DEMO_NUMBERS.staff.owner, password: 'tyreit-demo-owner-pass', totpSecret: 'JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP' },
    ops: { phone: DEMO_NUMBERS.staff.ops, password: 'tyreit-demo-ops-pass', totpSecret: 'KRSXG5CTMVRXEZLUKRSXG5CTMVRXEZLU' },
    accounts: { phone: DEMO_NUMBERS.staff.accounts, password: 'tyreit-demo-accounts-pass', totpSecret: 'MFRGGZDFMZTWQ2LKMFRGGZDFMZTWQ2LK' },
  },
  driver: { phone: DEMO_NUMBERS.driver },
  technician: { phone: DEMO_NUMBERS.technician },
  partners: DEMO_NUMBERS.dealers,
};

const LOCALITIES: [string, string, string, number, number][] = [
  ['jhansi-sipri-bazar', 'Sipri Bazar', '284003', 25.4507, 78.553],
  ['jhansi-civil-lines', 'Civil Lines', '284001', 25.442, 78.585],
  ['jhansi-sadar-bazar', 'Sadar Bazar', '284001', 25.435, 78.56],
  ['jhansi-gwalior-road', 'Gwalior Road', '284003', 25.465, 78.56],
  ['jhansi-kanpur-road', 'Kanpur Road', '284128', 25.46, 78.6],
  ['jhansi-nandanpura', 'Nandanpura', '284003', 25.458, 78.545],
  ['jhansi-babina', 'Babina Cantt', '284401', 25.242, 78.468],
];

const PARTNERS: { key: keyof typeof DEMO.partners; name: string; locality: string; own?: boolean; sla: number }[] = [
  { key: 'mrf', name: 'Demo MRF Showroom (sample)', locality: 'jhansi-sipri-bazar', own: true, sla: 30 },
  { key: 'ceat', name: 'Demo CEAT Dealer (sample)', locality: 'jhansi-civil-lines', sla: 60 },
  { key: 'apollo', name: 'Demo Apollo Dealer (sample)', locality: 'jhansi-sadar-bazar', sla: 60 },
  { key: 'jk', name: 'Demo JK Dealer (sample)', locality: 'jhansi-gwalior-road', sla: 60 },
  { key: 'bridgestone', name: 'Demo Bridgestone Dealer (sample)', locality: 'jhansi-kanpur-road', sla: 60 },
  { key: 'commercial', name: 'Demo Commercial Tyre House (sample)', locality: 'jhansi-nandanpura', sla: 90 },
];

const BRANDS: [string, string, string, number, keyof typeof DEMO.partners, number][] = [
  // id, name, tagline, order, supplier, price factor
  ['mrf', 'MRF', 'Tyres for every vehicle', 1, 'mrf', 1.0],
  ['ceat', 'CEAT', 'Grip for Indian roads', 2, 'ceat', 0.95],
  ['apollo', 'Apollo', 'Long life radials', 3, 'apollo', 0.97],
  ['jk', 'JK Tyre', 'Comfort and control', 4, 'jk', 0.94],
  ['bridgestone', 'Bridgestone', 'Quiet touring', 5, 'bridgestone', 1.12],
  ['birla', 'Birla', 'Truck, tractor and site tyres', 6, 'commercial', 0.9],
  ['renew', 'ReNew Retreads', 'Inspected retreads and refurbished tyres', 7, 'commercial', 0.55],
];

const PATTERNS: Record<string, Record<string, string>> = {
  two_wheeler: { mrf: 'Nylogrip Zapper', ceat: 'Zoom Plus', apollo: 'ActiZip', jk: 'BLAZE' },
  three_wheeler: { mrf: 'Auto Rickshaw Grip', ceat: 'Buland', apollo: 'ActiMile' },
  passenger_car: { mrf: 'ZLX', ceat: 'Milaze X3', apollo: 'Amazer 4G Life', jk: 'UX Royale', bridgestone: 'Ecopia EP150' },
  scv: { mrf: 'Steel Muscle S3M4', ceat: 'Mile XL', apollo: 'EnduMaxx' },
  lcv: { mrf: 'S1M4', ceat: 'Winmile', apollo: 'EnduRace', birla: 'Loadmaster' },
  hcv: { mrf: 'S3C8', ceat: 'Buland Mile', apollo: 'XT-7', birla: 'Highway King' },
  tractor: { mrf: 'Shakti Life', ceat: 'Aayushmaan', birla: 'Kisan' },
  otr: { birla: 'Earthmover XT', mrf: 'Muscle Rock' },
};

/** segment, size, sample MRP in rupees, load/speed, tube type, construction */
const SIZES: [string, string, number, string | null, string | null, string, 'tube' | 'tubeless', 'radial' | 'bias'][] = [
  ['two_wheeler', '80/100-18', 1650, '47', 'P', 'Commuter rear', 'tubeless', 'bias'],
  ['two_wheeler', '90/100-10', 1450, '53', 'J', 'Scooter', 'tubeless', 'bias'],
  ['two_wheeler', '100/90-17', 2250, '55', 'P', 'Sports commuter', 'tubeless', 'bias'],
  ['two_wheeler', '90/90-19', 2400, '52', 'P', 'Cruiser front', 'tube', 'bias'],
  ['two_wheeler', '110/90-18', 3100, '61', 'P', 'Cruiser rear', 'tube', 'bias'],
  ['three_wheeler', '4.00-8', 1900, '76', 'J', 'Auto', 'tube', 'bias'],
  ['passenger_car', '145/80 R13', 3200, '75', 'T', 'City', 'tubeless', 'radial'],
  ['passenger_car', '165/70 R14', 4200, '81', 'T', 'City', 'tubeless', 'radial'],
  ['passenger_car', '165/80 R14', 4500, '85', 'T', 'City', 'tubeless', 'radial'],
  ['passenger_car', '185/65 R15', 5900, '88', 'H', 'Touring', 'tubeless', 'radial'],
  ['passenger_car', '195/55 R16', 7400, '87', 'V', 'Performance', 'tubeless', 'radial'],
  ['passenger_car', '195/60 R16', 7200, '89', 'H', 'Touring', 'tubeless', 'radial'],
  ['passenger_car', '205/65 R16', 8300, '95', 'H', 'SUV highway', 'tubeless', 'radial'],
  ['passenger_car', '215/60 R16', 8900, '95', 'H', 'SUV highway', 'tubeless', 'radial'],
  ['passenger_car', '215/60 R17', 9800, '96', 'H', 'SUV highway', 'tubeless', 'radial'],
  ['scv', '145/80 R12', 3400, '86', 'N', 'Mini truck', 'tube', 'radial'],
  ['lcv', '7.00-16', 8200, '117', 'L', 'Light truck', 'tube', 'bias'],
  ['lcv', '7.50-16', 9400, '121', 'L', 'Light truck', 'tube', 'bias'],
  ['hcv', '10.00-20', 24500, '146', 'K', 'Truck and bus', 'tube', 'bias'],
  ['hcv', '295/80 R22.5', 28900, '152', 'M', 'Highway truck', 'tubeless', 'radial'],
  ['tractor', '6.00-16', 3900, null, null, 'Tractor front', 'tube', 'bias'],
  ['tractor', '13.6-28', 21500, null, null, 'Tractor rear', 'tube', 'bias'],
  ['otr', '10.5-18', 14500, null, null, 'Loader', 'tube', 'bias'],
  ['otr', '16.9-28', 34500, null, null, 'Backhoe rear', 'tube', 'bias'],
];

/** model id, segment, make, model, years, variants as [id, name, front size, rear size] */
const VEHICLES: [string, string, string, string, number, number, [string, string, string, string?][]][] = [
  ['swift', 'passenger_car', 'Maruti', 'Swift', 2018, 2026, [['swift-zxi', 'ZXi', '185/65 R15'], ['swift-lxi', 'LXi / VXi', '165/80 R14']]],
  ['baleno', 'passenger_car', 'Maruti', 'Baleno', 2019, 2026, [['baleno-delta', 'Sigma / Delta', '185/65 R15'], ['baleno-alpha', 'Zeta / Alpha', '195/55 R16']]],
  ['wagonr', 'passenger_car', 'Maruti', 'WagonR', 2019, 2026, [['wagonr-vxi', 'LXi / VXi', '165/70 R14']]],
  ['creta', 'passenger_car', 'Hyundai', 'Creta', 2020, 2026, [['creta-ex', 'E / EX / S', '205/65 R16'], ['creta-sx', 'SX', '215/60 R17']]],
  ['nexon', 'passenger_car', 'Tata', 'Nexon', 2020, 2026, [['nexon-pure', 'Smart / Pure', '195/60 R16'], ['nexon-creative', 'Creative / Fearless', '215/60 R16']]],
  ['splendor', 'two_wheeler', 'Hero', 'Splendor', 2012, 2026, [['splendor-std', 'Standard', '80/100-18', '80/100-18']]],
  ['activa', 'two_wheeler', 'Honda', 'Activa', 2012, 2026, [['activa-std', 'Standard', '90/100-10']]],
  ['classic-350', 'two_wheeler', 'Royal Enfield', 'Classic 350', 2012, 2026, [['classic-350-std', 'Standard', '90/90-19', '110/90-18']]],
  ['bajaj-re', 'three_wheeler', 'Bajaj', 'RE Auto', 2012, 2026, [['bajaj-re-std', 'Standard', '4.00-8']]],
  ['tata-ace', 'scv', 'Tata', 'Ace', 2012, 2026, [['tata-ace-gold', 'Gold', '145/80 R12']]],
  ['tata-407', 'lcv', 'Tata', '407', 2012, 2026, [['tata-407-std', 'Standard', '7.00-16'], ['tata-407-hd', 'Heavy duty', '7.50-16']]],
  ['tata-1613', 'hcv', 'Tata', 'LPT 1613', 2012, 2026, [['tata-1613-std', 'Standard', '10.00-20']]],
  ['mahindra-575', 'tractor', 'Mahindra', '575 DI', 2012, 2026, [['mahindra-575-std', 'Standard', '6.00-16', '13.6-28']]],
  ['jcb-3dx', 'otr', 'JCB', '3DX', 2012, 2026, [['jcb-3dx-std', 'Standard', '10.5-18', '16.9-28']]],
];

const rupees = (n: number) => Math.round(n) * 100;

export interface SeedOptions {
  /** The test server: one password for the office, from the environment, and no authenticator secret anyone knows. */
  staffPassword?: string;
  /** Runs in the same transaction, before prices and listings are worked out. */
  extra?: (q: Db, partnerIds: Map<string, string>) => Promise<void>;
}

export async function seed(options: SeedOptions = {}) {
  if (config.production) throw new Error('The seed is demo data and must not run in production');
  if (config.demo && !options.staffPassword) throw new Error('On a test server use scripts/seed-test-server.ts: the passwords in this file are public');
  if ((await one((await import('../src/lib/db.ts')).db, 'SELECT count(*)::int AS n FROM partners'))!.n) return false;
  const ownerHash = new Map<string, string>();
  for (const [role, s] of Object.entries(DEMO.staff)) ownerHash.set(role, await hashPassword(options.staffPassword ?? s.password));
  await tx(async (q) => {
    for (const [key, value] of [['support_phone', '+919000000100'], ['whatsapp_number', '+919000000100']]) await q.query('INSERT INTO settings (key, value) VALUES ($1,$2)', [key, JSON.stringify(value)]);
    for (const [id, name, pin, lat, lng] of LOCALITIES) await q.query("INSERT INTO localities (id, city, name, pin, lat, lng) VALUES ($1,'Jhansi',$2,$3,$4,$5)", [id, name, pin, lat, lng]);

    const partnerIds = new Map<string, string>();
    for (const p of PARTNERS) {
      const id = uuid();
      partnerIds.set(p.key, id);
      const at = LOCALITIES.find((l) => l[0] === p.locality)!;
      const phone = DEMO.partners[p.key];
      await q.query(`INSERT INTO partners (id, legal_name, status, phone, whatsapp, address, locality_id, city, lat, lng, is_own, payout_account_ref, sla_minutes)
        VALUES ($1,$2,'active',$3,$3,$4,$5,'Jhansi',$6,$7,$8,$9,$10)`, [id, p.name, phone, `Sample address, ${at[1]}, Jhansi ${at[2]}`, p.locality, at[3], at[4], p.own ?? false, `demo-acct-${phone.slice(-4)}`, p.sla]);
      await q.query("INSERT INTO users (id, phone, audience, role, partner_id, name) VALUES ($1,$2,'partner','dealer',$3,$4)", [uuid(), phone, id, `${p.name.replace(' (sample)', '')} staff`]);
    }
    for (const [role, s] of Object.entries(DEMO.staff)) {
      await q.query("INSERT INTO users (id, phone, audience, role, name, password_hash, totp_secret) VALUES ($1,$2,'staff',$3,$4,$5,$6)", [uuid(), s.phone, role, `Demo ${role}`, ownerHash.get(role), options.staffPassword ? newTotpSecret() : s.totpSecret]);
    }
    const driverId = uuid();
    await q.query("INSERT INTO users (id, phone, audience, role, name) VALUES ($1,$2,'staff','driver','Demo driver')", [driverId, DEMO.driver.phone]);
    await q.query("INSERT INTO driver_profiles (user_id, licence_number, licence_expires, insurance_ref, insurance_expires, vehicle_type, vehicle_number) VALUES ($1,'DEMO-DL-0001','2030-12-31','DEMO-POLICY-1','2030-12-31','van','UP93 DEMO 1')", [driverId]);
    await q.query("INSERT INTO users (id, phone, audience, role, name) VALUES ($1,$2,'staff','technician','Demo technician')", [uuid(), DEMO.technician.phone]);

    for (const [id, name, tagline, rank, supplier] of BRANDS) {
      await q.query('INSERT INTO brands (id, name, tagline, sort_rank) VALUES ($1,$2,$3,$4)', [id, name, tagline, rank]);
      await q.query('INSERT INTO brand_assignments (id, brand_id, city, partner_id, locked, reason) VALUES ($1,$2,$3,$4,$5,$6)', [uuid(), id, 'Jhansi', partnerIds.get(supplier), id === 'mrf', 'Initial setup']);
    }
    // Sample markups: 10% everywhere, 8% on MRF. The owner changes these from the dashboard.
    await q.query("INSERT INTO price_rules (id, scope, mode, value) VALUES ($1,'global','percent',1000)", [uuid()]);
    await q.query("INSERT INTO price_rules (id, scope, brand_id, mode, value) VALUES ($1,'brand','mrf','percent',800)", [uuid()]);

    for (const [id, segment, make, model, from, to, variants] of VEHICLES) {
      await q.query('INSERT INTO vehicle_models (id, segment, make, model, year_from, year_to, image_key) VALUES ($1,$2,$3,$4,$5,$6,$7)', [id, segment, make, model, from, to, segment === 'passenger_car' ? `car-${id}` : null]);
      for (const [vid, name, front, rear = front] of variants) {
        await q.query('INSERT INTO vehicle_variants (id, model_id, name, front_size, rear_size, front_key, rear_key) VALUES ($1,$2,$3,$4,$5,$6,$7)', [vid, id, name, front, rear, sizeKey(front), sizeKey(rear)]);
      }
    }

    let n = 0;
    const add = async (brand: (typeof BRANDS)[number], sku: string, name: string, row: (typeof SIZES)[number], extra: { type?: 'tube'; condition?: string; mrp: number; pattern: string }) => {
      const [segment, size, , load, speed, use, tubeType, construction] = row;
      const parsed = parseSize(size)!;
      const id = uuid();
      const tube = extra.type === 'tube';
      const reused = !!extra.condition;
      await q.query(`INSERT INTO products (id, sku, brand_id, name, pattern, type, condition, segment, size_label, size_key, width, aspect, rim, construction, load_index, speed_rating, tube_type, use, warranty_months, warranty_terms, origin, description, mrp_paise)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,'India',$21,$22)`,
        [id, sku, brand[0], name, extra.pattern, tube ? 'tube' : 'tyre', extra.condition ?? 'new', segment, size, parsed.key, parsed.width, parsed.aspect, parsed.rim,
          tube ? null : construction, tube ? null : load, tube ? null : speed, tube ? null : tubeType, use, tube ? 6 : reused ? 6 : segment === 'two_wheeler' ? 36 : 60,
          reused ? 'Six months against retreading defects. Sample terms.' : 'Manufacturer warranty against manufacturing defects. Sample terms.',
          tube ? `${name} tube for ${size}.` : `${name}, ${use.toLowerCase()} tyre in ${size}.`, rupees(extra.mrp)]);
      // A spread of stock levels: most in stock, some empty, some not confirmed for days.
      const i = n++;
      const onHand = i % 11 === 7 ? 0 : 6 + ((i * 7) % 25);
      const hoursOld = i % 13 === 5 ? 120 : (i % 20);
      const net = rupees(extra.mrp * (tube ? 0.65 : 0.76));
      await q.query(`INSERT INTO offers (id, partner_id, product_id, net_paise, on_hand, status, sell_at_mrp, retreader, inspection_note, tread_depth_mm, manufactured, stock_updated_at)
        VALUES ($1,$2,$3,$4,$5,'active',$6,$7,$8,$9,$10, now() - make_interval(hours => $11))`,
        [uuid(), partnerIds.get(brand[4]), id, net, onHand, tube, reused ? 'Sample retreading works, Jhansi' : null, reused ? 'Casing inspected: no cord damage, bead intact. Sample record.' : null, reused ? 9.5 : null, reused ? '2025' : null, hoursOld]);
    };

    for (const row of SIZES) {
      const [segment, size, mrp] = row;
      const code = sizeKey(size)!.replace(/[^\d]/g, '');
      for (const brand of BRANDS) {
        const pattern = PATTERNS[segment]?.[brand[0]];
        if (pattern) await add(brand, `${brand[0]}-${code}`.toUpperCase(), pattern, row, { mrp: Math.round((mrp * brand[5]) / 10) * 10, pattern });
      }
    }
    const byId = (id: string) => BRANDS.find((b) => b[0] === id)!;
    for (const size of ['80/100-18', '90/90-19', '4.00-8', '7.00-16', '10.00-20', '13.6-28']) {
      const row = SIZES.find((s) => s[1] === size)!;
      await add(byId(row[0] === 'tractor' || row[0] === 'hcv' ? 'birla' : 'mrf'), `TUBE-${sizeKey(size)!.replace(/[^\d]/g, '')}`, 'Butyl tube', row, { type: 'tube', mrp: Math.max(Math.round((row[2] * 0.14) / 10) * 10, 350), pattern: 'Butyl' });
    }
    for (const [size, condition, label] of [['10.00-20', 'retread', 'Retread drive'], ['295/80 R22.5', 'retread', 'Retread highway'], ['7.00-16', 'retread', 'Retread load'], ['185/65 R15', 'refurbished', 'Refurbished touring'], ['165/80 R14', 'refurbished', 'Refurbished city']] as const) {
      const row = SIZES.find((s) => s[1] === size)!;
      await add(byId('renew'), `RENEW-${sizeKey(size)!.replace(/[^\d]/g, '')}`, label, row, { condition, mrp: Math.round((row[2] * 0.55) / 10) * 10, pattern: label });
    }
    await options.extra?.(q, partnerIds);
    forgetSettings();
    await reprice(q);
  });
  return true;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  console.log((await seed()) ? 'seeded' : 'already has data; run `node scripts/migrate.ts --reset` first to reseed');
  await closeDb();
  await closeCache();
}
