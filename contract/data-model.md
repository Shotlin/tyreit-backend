# Data model (contract v1)

Table names equal the names below; `migrations/` is the exact definition. Money is integer paise. Ids are UUIDv7 unless a short code is shown. Times are stored in UTC.

## Identity
- `users` (phone, name, role, partner for dealers, language, consent, GSTIN, personal refund limit) · `driver_profiles` · `sessions` (one refresh token family per device) · `otp_requests` · `consents`
- `addresses` · `customer_vehicles` · `cart_items` · `wishlist` · `stock_alerts` · `tyre_checks` · `reminders`

## Catalogue
- `brands` (short code: `mrf`, `ceat` …; `sortRank` puts MRF first)
- `products`: sku, brand, type (`tyre` or `tube`), condition (`new`, `retread`, `refurbished`, `used`), segment (`two_wheeler`, `three_wheeler`, `passenger_car`, `scv`, `lcv`, `hcv`, `tractor`, `otr`), size as written and as a normalised key, ratings, warranty, MRP
- `vehicle_models` and `vehicle_variants` (front and rear size)
- `localities` (name, PIN, coordinates)

## Supply
- `partners` (the "service partner"; legal name, GSTIN, location, capacity, own-showroom flag that is internal only) · `partner_documents`
- `brand_assignments`: one active primary partner per brand and city
- `offers`: one per partner and product: net price, computed retail price, on hand, reserved, damaged, stock time, approval status
- `price_rules` (proposed, approved, rejected; start date) · `product_imports` · `coupons` · `coupon_redemptions` · `settings`

## Buying
- `quotes` (frozen prices and bill) → `orders` → `order_parts` → `order_lines` (each keeps price, net, MRP, rule and seller at the time of sale)
- `order_events` · `modifications` · `change_requests` · `promo_redemptions` · `reviews` · `visits`

## Money
- `payments` · `payment_events` (provider event id is unique, so replays do nothing) · `refunds`
- `ledger_entries`: append-only double entry; every journal sums to zero
- `settlements` (payouts per part) · `invoices` (tyre invoice from the partner, service invoice from Tyre It)

## Operations
- `tasks` and `task_proofs` · `jobs` and `job_lines` · `tickets` and `ticket_messages` · `exceptions`
- `files` · `notifications` · `outbox` · `idempotency_keys` · `audit_events` (append-only)
