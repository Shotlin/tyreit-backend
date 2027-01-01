# Tyre It contract v1 (1.7)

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

## What 1.3 added (vendor app, stage 1)

All under `/v1/partner` unless said. Nothing existing was removed or renamed.

**Order alerts.** `POST devices` {token, platform} after sign-in; `POST devices/remove` before sign-out; `POST devices/test` rings your own phones; `GET ringing` lists what still waits. Message shape and timing: `push.md`.

**Stock.** `POST stock/{offerId}/adjust` {delta, reason, damagedDelta?} with `Idempotency-Key`: keep one key per change and resend it until you get an answer; it is applied once, however late. `409 CONFLICT` means the count would go below zero (details.onHand). `PATCH stock/{offerId}` with a count should send `version`; `409 STOCK_CHANGED` returns {onHand, version}. Retry `UNAVAILABLE`, `INTERNAL`, `RATE_LIMITED` and network errors; drop a queued change only on other answers, and tell the dealer.

**Jobs at your shop.** `GET jobs`, `GET jobs/{id}`, `PATCH jobs/{id}`. `next` is the one thing to do now: accept_order, mark_ready, add_invoice (use the order calls with `partId`), wait_for_tyres, check_in (status checked_in), start (in_progress), wait_for_approval, check_fitment (fitmentVerified true), finish (status completed, with `otp` when needsCustomerCode). Tyres supplied by others show `yours: false` and nothing about who supplied them. `today` adds `jobsToday`; events add kind `booking`.

**Open or closed.** `GET availability`, `PUT availability/pause` {until}, `PUT availability/week`, `PUT availability/holidays`. "Closed today" = pause until midnight India time.

**Closed shops.** A shop's pause, holidays and closed days remove its slots, and the time to answer a new order starts when it next opens.

**Sync.** `GET sync?since=cursor` replaces the polling of eight calls. First call without `since` gives a cursor with `full: true`: then load the lists as before. Later calls return only changed objects (upsert by id; the same object may repeat). Wait `nextPollSeconds` between calls.

**App version.** `GET /v1/config` has `vendorApp` {minVersion, latestVersion, updateUrl}: below minVersion, ask for an update.

## What 1.4 added (vendor app, stage 2)

**Payment dates.** Each payout in `settlements` has `expectedOn`, `holdReason` and `holdText` (plain English; translate by `holdReason`). `GET /v1/partner/money` is the summary: coming, held, not yet handed over, paid this month, amounts by date. A payout with `invoice_missing` or `return_open` really is held: the office cannot mark it paid until it clears.

**Bills.** `GET/PUT /v1/partner/bill-setup` once, then per order `GET orders/{partId}/bill` (what it will say and why it cannot be issued yet, in `blockers`), `GET .../bill/draft` (PDF with auth header) and `POST .../bill` with `Idempotency-Key`. The issued PDF is `url` (valid 10 minutes: download it, then share the file) and counts as the order's invoice, so `invoiceUploaded` turns true. Uploading your own bill (`POST orders/{id}/invoice`) still works. An issued bill cannot be changed.

Bills print English letters only: on `name_not_printable` ask the dealer to type the name in English (`buyerName`, `buyerAddress`). `buyer_address_needed` wants `buyerAddress`. `e_invoice_needed` and `composition_scheme` mean the dealer uploads their own bill.

Tax rates and HSN codes are the setting `gst_codes`. **A CA has not checked them** (see `docs/GST.md`).

## What 1.5 added (vendor app, stage 3)

**Helpers.** The dealer manages `/v1/partner/helpers`. A helper signs in with audience `partner` like the dealer; `user.role` is `helper`. For a helper every money field is `null` (also in `today`, `sync`, orders, stock, bill), payout events are not sent, and these answer `FORBIDDEN`: money, payouts, statement, prices and new offers, catalogue, bill setup and draft, uploading an invoice, opening hours / pause / holidays, profile change, helpers. Hide those screens from a helper. A helper may make the app's bill (`POST .../bill`) so tyres can leave, but gets no PDF link.

**Counter sales.** `POST /v1/partner/counter-sales` with `Idempotency-Key`; `CONFLICT` with `details.items[].onHand` if you do not have that many. `.../{id}/undo` within 24 hours.

**Barcodes.** `GET /v1/partner/barcodes/{code}`; on `NOT_FOUND` let the dealer pick the item and `PUT` it (letters, digits, `.`, `_`, `-`; 4 to 64). Size and week code reading stays in the app.

**Partial accept.** Order lines now have `id`. `POST orders/{partId}/accept-partial` with `have` for every line (not all full, not all zero). The part keeps what you have; the rest appears as a `rejected` part of the same order number. Your shelf count for those items drops to what is already promised. Not possible once the bill is attached.

## What 1.6 added (vendor app, stage 4)

**My shop's numbers.** `GET /v1/partner/insights?days=30`. Show `sentences` first (translate by `code` with `values`), the lists below them. No money, only this shop.

**WhatsApp alerts.** Owner only: `GET/PUT /v1/partner/alerts`, `POST .../alerts/test`. A message goes for each new paid order and again if nobody answers in time. `delivery` is `simulated` until the user has a WhatsApp Business account: say so on screen.

**Warranty claims.** `/v1/partner/warranty-claims`: photos (upload with `purpose=claim`, 1 to 6 images), `weekCode` as on the sidewall (week then year, `3525`), `damage`, status. New event kind `warranty` when the office moves a claim. Office calls: `/v1/admin/warranty-claims`.

## What 1.7 added (test server)

`POST /v1/auth/staff/login` may answer with `session` (the same shape as the step 2 answer). When it is there, the office user is signed in: skip the code screen. It happens only on the hosted test server. There the API never returns `devCode`, only the listed test numbers can sign in (`src/demo.ts`) and uploads must stay under 4 MB.
