# Order, part and payment states (contract v1)

An **order** belongs to a customer. It is split into **parts** (one per service partner). Clients show what the API returns and use the `canPay`, `canCancel`, `canModify` flags; they never work out transitions themselves.

## Part status (`parts[].status`)

| Status | Meaning | Next |
|---|---|---|
| `awaiting_confirmation` | Partner's stock figure is old or low-trust; partner must confirm. No payment is taken. | `reserved`, `cancelled` |
| `reserved` | Stock is held, not paid. | `placed`, `cancelled` |
| `placed` | Paid. Waiting for the partner to accept. | `accepted`, `rejected`, `cancelled` |
| `accepted` | Partner is preparing. | `ready`, `rejected`, `cancelled` |
| `ready` | Tyres ready. The tyre invoice must be attached before they leave. | `in_transit`, `fulfilled`, `cancelled` |
| `in_transit` | With a runner or driver. | `fulfilled`, `ready` (delivery failed) |
| `fulfilled` | Handed over, delivered or fitted. Stock leaves the books here. | `completed` |
| `completed` | Closed. | |
| `rejected` | Partner said no. In the operations queue: moved to a backup partner or cancelled. | `placed`, `cancelled` |
| `cancelled` | Stopped. Any money paid is refunded. | |

## Order status (`status`), derived from the live parts

First rule that matches wins:

1. every part cancelled: `cancelled` (or `expired` when the hold ran out unpaid)
2. any part `awaiting_confirmation`: `awaiting_confirmation`
3. any part `reserved`: `awaiting_payment`
4. all `completed`: `completed`
5. all `fulfilled` or `completed`: `fulfilled`
6. any `in_transit`: `out_for_delivery`
7. all `ready`, `fulfilled` or `completed`: `ready`
8. any `accepted`, `ready`, `fulfilled`: `in_progress`
9. otherwise (`placed`, `rejected`): `confirmed`

## Payment status (`paymentStatus`)

`none` → `pending` (provider order created) → `paid` or `failed` (retry allowed while the hold lasts).
After a refund: `refund_pending` → `part_refunded` or `refunded`.

Only a **signed provider webhook** marks money as paid. The app's "payment successful" screen is not proof: after checkout, poll `GET /v1/orders/{id}/payment`.

## Timers

| Timer | Default (setting) | What happens |
|---|---|---|
| Quote | 10 min (`quote_minutes`) | Order creation returns `QUOTE_EXPIRED`. |
| Stock hold | 10 min (`hold_minutes`) | Order becomes `expired`, stock is released. |
| Stock confirmation | 120 min (`confirmation_minutes`) | Order expires, exception raised. |
| Partner accept | partner's `slaMinutes` | `missed_sla` exception. |
| Same-day buffer | 30 min (`same_day_buffer_minutes`) | A slot must start at least this long after payment. If payment lands later than that, the order moves to the next open slot and the customer is told. |

A payment that arrives after the hold expired re-takes the stock if it can; if it cannot, it is refunded automatically and raised as `late_payment`.

## Changing and cancelling

- Modify: allowed while every part is `reserved`, `placed`, `accepted` or `ready` (also `awaiting_confirmation` for date or address only). Preview first, then confirm. Money due is paid with `POST /payment`; money owed back is refunded.
- Cancel: allowed until a part is `in_transit` or `fulfilled`.
- After handover: use change requests (`return`, `replacement`, `size_exchange`). No fee. A size change pays or refunds the price difference. Show this sentence to the customer: **"Change, return or replacement costs you nothing. If the tyre size changes, you pay or get back the price difference."**

## Tasks (drivers) and jobs (workshop)

- Task: `open` → `assigned` → `collected` → `in_transit` → `received` → `completed`; any of these → `failed` (raises `failed_delivery`).
- Vehicle pickup needs `customerAuthorised: true`, an odometer reading, fuel level and photos at `collected`.
- Job: `scheduled` → `checked_in` → `in_progress` → `completed`; `awaiting_approval` while the customer decides on extra work.
- A job for an order completes only with the fitment check recorded (`fitmentVerified`); sign-off comes after. A walk-in job has no order and no extra-work approval.
- A vehicle pickup or return can only be given to a driver with a licence and insurance on record; an unavailable driver or expired licence gets no task.

## Held parts

When routing of a brand is paused, a paid part gets `held: true` in the staff view. The partner cannot see or act on it and its response timer does not run until it is released or moved to another partner.

## Approvals

- Price rule: `proposed` → `approved` or `rejected` (owner). An approved rule applies from `effectiveFrom`.
- Catalogue import: `staged` → `applied` → `rolled_back`, or `staged` → `rejected`.

## Discount codes

Paid for by the platform, on tyres only. The partner invoices and is paid the full price. `bill.couponPaise` is already taken off `totalPaise`. A change to the order shrinks the discount with the items and never grows it; a return refunds what was paid for that line; a cancelled or expired order gives the use back.

## Workshop extras

Extra work is `pending` until the customer approves or declines it. Approved work joins the bill and becomes `duePaise`; the customer pays it online. Payment status stays `paid` while extras are due, so read `duePaise`. Cancelling the job takes the work off the bill and refunds it if it was paid. Cash taken at the counter is not recorded anywhere yet.
