// Runs one test order against a hosted test server. Needs TEST_BASE_URL, DEMO_OTP, DEMO_STAFF_PASSWORD.
import { journey } from './journey.ts';

const { TEST_BASE_URL: base, DEMO_OTP: otp, DEMO_STAFF_PASSWORD: password } = process.env;
if (!base || !otp || !password) throw new Error('Set TEST_BASE_URL, DEMO_OTP and DEMO_STAFF_PASSWORD');
const r = await journey(async (method, url, headers, body) => {
  const res = await fetch(new URL(url, base), { method, headers, body: body as string | undefined });
  return { status: res.status, body: await res.json().catch(() => null) };
}, { otp, password, log: (l) => console.log(l) });
const pdf = await fetch(r.billUrl);
if (!pdf.ok || !(await pdf.text()).startsWith('%PDF-')) throw new Error(`the bill did not download: ${pdf.status}`);
console.log('bill downloads; all good');
