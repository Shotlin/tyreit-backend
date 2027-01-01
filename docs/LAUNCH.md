# Before real customers

The system is complete enough to test every journey. It is **not ready to take real orders**. What is missing:

## Must be built

| Item | Where |
|---|---|
| Real payments and payouts (Razorpay Route was the plan) | `src/providers/payment.ts` is simulated |
| Real sign-in SMS (MSG91 was the plan; needs DLT templates) | `src/providers/sms.ts` is simulated |
| File storage outside the server's disk, before running more than one API server | `src/modules/files.ts` |
| Credit notes after a return or cancellation | Not built |
| Tax deductions from dealer payouts: GST TCS and income-tax TDS | Not built |
| Cash taken at a partner's counter for extra workshop work | Not built; the owner has not decided |

## Must be set up by the owner

| Item | Steps |
|---|---|
| Firebase, so the vendor app rings when it is closed | `SETUP.md` in tyreit-vendor-app |
| Signing keys and a Play Store account for both Android apps. Today's builds use a debug key | `SETUP.md` in tyreit-vendor-app; `android/app/build.gradle.kts` in tyreit-user-app |
| WhatsApp Business account | [WHATSAPP.md](WHATSAPP.md) |
| Real dealers, prices, vehicle sizes, areas, policies and a grievance officer. All present data is made up | Dashboard, `scripts/seed.ts` for the shape |
| Written confirmation from a CA of the open points, and a lawyer's view on hiding the seller's name | [GST.md](GST.md) |

## Must be tested

- Both apps on real Android phones: camera, scanner, locked-phone ringing, sharing a bill.
- Load on the real hosting. What was measured on one computer, and what is only a design for 10–15 million users, is in [SCALE.md](SCALE.md).
- A security review by someone who did not build it, and a practised restore from backup.

## Production mode

Set `NODE_ENV=production` and remove `DEMO_SERVER`. Run the API and `node src/worker.ts` as separate processes with PostgreSQL 16 and Redis, and `node scripts/migrate.ts` before each release. The variables are in `.env.example`; the server names any that are missing. Never run the seed scripts on a production database.
