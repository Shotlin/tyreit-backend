# Tyre It contract v1 (1.2)

Owned by the backend chat. Read it; ask for changes in your notes file in `coordination/`.

| File | What |
|---|---|
| `openapi.json` | Every endpoint, request, response and allowed role (generated from `src/contract/`) |
| `states.md` | Order, part, payment, task and job states; timers; modify, cancel, exchange rules |
| `roles.md` | Who may do what; privacy rules |
| `errors.md` | Error codes |
| `data-model.md` | Entities and their names |

## Basics

- Base URL in development: `http://localhost:4400`. **Not 4000**: another project on this machine already uses 4000.
- From a phone on the same network or an Android emulator, replace `localhost` with the machine's address.
- CORS allows the local ports of all three apps (5173, 5180, 5190, 5200, 5300, 4173).
- JSON in and out. Field names are camelCase. Money fields end in `Paise` (integer). `Day` fields are India dates `YYYY-MM-DD`.
- Send `Authorization: Bearer <accessToken>`. Access tokens last 15 minutes; on `401 UNAUTHENTICATED` call `/v1/auth/refresh` once and store the **new** refresh token (the old one stops working).
- Endpoints marked with an `Idempotency-Key` header: make a UUID per user action and reuse it when retrying, so a bad network never orders or pays twice.
- Lists return `{ items, nextCursor }`; pass `?cursor=` for the next page.
- Errors: `{ "error": { "code", "message", "details", "requestId" } }`. Switch on `code`.
- Uploads: `POST /v1/files?purpose=invoice` with the file bytes as the body and its real `Content-Type` (PDF, JPEG, PNG; 8 MB).
- Read `GET /v1/config` at start-up. Fees, limits, slot rules and policy sentences come from there, not from app code.
- Slots are strings from `GET /v1/slots`: `"10:00"` for visits and pickups, `"12:00-15:00"` or `"asap"` for delivery.

## Development sign-in

Seed data creates these. Login codes come back in the response as `devCode` (development only). Staff passwords are in `scripts/seed.ts`.

| Who | Phone | Flow |
|---|---|---|
| Any customer | any `+91[6-9]…` number | `otp/request` with `audience: "customer"` |
| Partner: MRF / CEAT / Apollo / JK / Bridgestone | `+919000000101` … `+919000000105` | `audience: "partner"` |
| Partner: retread and commercial | `+919000000106` | `audience: "partner"` |
| Owner / ops / accounts | `+919000000001` / `002` / `003` | `staff/login`, then `staff/mfa` |
| Driver / technician | `+919000000004` / `005` | `otp/request` with `audience: "staff"` |

Pretend payment: after `POST /v1/orders/{id}/payment`, call `POST /v1/dev/payments/{providerOrderId}/complete` with `{ "outcome": "success" }`.

## Running the server

From `Tyre It Backend/`: `npm install`, `npm run deps:up`, `npm run migrate`, `npm run seed`, `npm start`.

## What 1.1 added

New endpoints (all in `openapi.json`):

- Partner app: `GET /v1/partner/change-requests`, `POST /v1/partner/change-requests/{id}/received`.
- Dashboard: drivers and their papers, workshop booking, product edit and on/off, staged catalogue imports, stock correction and recount request, stock answer / order change / location / private note on a customer's behalf, release of held parts, routing pause, price rule approval, refund retry, ledger adjustment, discount codes, exception and ticket triage.
- New fields: `orderId`, line `type` and buyer `gstin` on partner orders; `type` on partner stock; `type` and `condition` on the partner catalogue; `couponCode` on quotes, `bill.couponPaise`; `gstin` on the customer profile; `grievanceContact` in config.

**Rules that are now enforced** (calls that worked in 1.0 can be refused):

| Action | Now needs |
|---|---|
| Partner `dispatch` or `handover` | the tyre invoice attached first (`INVALID_STATE`) |
| Completing a workshop job for an order | `fitmentVerified: true` |
| Giving a driver a customer's vehicle | licence and insurance on record and in date |
| Activating a new partner | all five `checks` ticked (`APPROVAL_REQUIRED`) |
| Saving a CSV import directly (`dryRun: false`) | owner; others stage it with `POST /v1/admin/products/imports` |

## What 1.2 added

- `duePaise` on customer orders and staff orders. **Approved workshop extras are now payable:** `canPay` turns true on a paid order, and the same `POST /v1/orders/{id}/payment` charges just the extras. Show the pay button from `canPay`, whatever the status.
- Staff order: `address`, `location`, `vehicle`, `invoices`, `unitNetPaise` per line. Driver task: `items`. Job: `customerName`, `vehicle`. Partner stats: `avgAcceptMinutes`, `readyOnTimePercent` (null until there is data).
- `GET /v1/admin/staff/directory` (ops): names and roles.
- New error `UNAVAILABLE` (503, with `Retry-After`): the database could not be reached. Retry with the same `Idempotency-Key`.
