# Scale: 10–15 million registered users

This document separates three things: what was **assumed**, what was **measured** on one development laptop, and what is only **designed** and has never run.

## 1. Load assumptions

No real traffic data exists. These are estimates for sizing and should be replaced with real figures after launch. Tyres are bought rarely, so registered users are far more than active ones.

| Measure | Assumption | Result |
|---|---|---|
| Registered users | upper end of the target | 15,000,000 |
| Daily active | 2% of registered | 300,000 |
| API requests per active user per day | 40 (browse, search, track) | 12 million a day, about 140 a second on average |
| Ordinary peak | busiest hour holds 10% of the day | about 330 requests a second |
| Campaign spike | 5 times the ordinary peak | about 1,700 requests a second |
| **Design target** | room above the spike | **3,000 requests a second** |
| Orders | one purchase per user every 3 years | 5 million a year, 14,000 a day |
| Peak orders | 3 times an average day, 10% in one hour | about 1.2 a second |
| **Design target** | | **30 orders a second** |

The first launch is one city (Jhansi). It needs a small fraction of this; the point of the design is that growth adds machines and does not require a rewrite.

## 2. Measured on this machine

Run on 2026-12-30 with `node scripts/loadtest.ts`.

**Conditions.** One Windows laptop (12 logical CPUs, 8 GB RAM) ran everything at once: PostgreSQL and Redis in Docker (about 3.7 GB for Docker), **one** API process, the load generator, and about twenty unrelated containers. The database held 200,000 customers, 500,000 past orders and about 5,100 priced products (roughly 1 GB). Each read scenario ran for 20 seconds with 100 connections.

| Reads | Requests a second | Median | 97.5th percentile | Errors |
|---|---|---|---|---|
| Catalogue list and search | 992 | 75 ms | 342 ms | 0 |
| Product page | 1,015 | 92 ms | 184 ms | 0 |
| My orders (signed in) | 639 | 150 ms | 268 ms | 0 |
| One order (signed in) | 235 | 401 ms | 592 ms | 0 |

**Checkout.** 50 shoppers buying one after another for 20 seconds: 639 paid orders, **30 a second**, no errors. (Five quotes were refused as out of stock: that tyre had been emptied by an earlier run.)

| Step | Median | 95th percentile |
|---|---|---|
| Quote | 382 ms | 741 ms |
| Place order (holds stock) | 470 ms | 776 ms |
| Start payment | 318 ms | 501 ms |
| Payment webhook (confirms order) | 311 ms | 763 ms |

**Last units.** 300 buyers for 50 tyres at once: exactly 50 succeeded and 250 were told it is out of stock.

**Books afterwards.** Oversold products 0, wrong reservations 0, unbalanced ledger entries 0, unallocated orders 0, background jobs left waiting 0.

**How much these numbers move.** An earlier full run of the same test on the same day gave 1,083, 884, 569 and 193 requests a second, and only **19** orders a second; a short run with query logging on gave as few as 13. Read them as the order of magnitude of one process on a busy laptop, not as a capacity figure.

**Backup and restore** (`npm run drill:restore`): the 1 GB load database dumped in 47 s (156 MB) and restored in 60 s with identical row counts and ledger totals.

**Not measured:** more than one API process, a read replica, real network latency, load held for longer than 20 seconds, and data at full size (15 million customers is 75 times what was loaded). The 3,000 requests a second target has **not** been demonstrated. Going by these figures it needs several API processes and a database on its own hardware; that has to be proved with a load test in the deployed environment before any campaign.

The slowest read is one order in full: it makes eight to ten database queries in turn. Combining them is the first optimisation if order tracking turns out to be heavy traffic.

## 3. Design

"In the code" means it exists and is tested here. "For deployment" means it has to be set up in AWS and has never run.

| Concern | In the code | For deployment (designed only) |
|---|---|---|
| Stateless servers | No session state in the process: signed tokens, revocation list and rate limits in Redis | Several API containers behind a load balancer in two availability zones, with `TRUST_PROXY=1`. **Blocker:** uploads are written to local disk; an S3 adapter is needed first |
| Database connections | Pool per process (`DB_POOL`, default 15); only transaction-scoped settings are used | RDS Proxy or PgBouncer in transaction mode once there are more than about 5 processes |
| Read replicas | Catalogue browsing reads from `DATABASE_READ_URL`; money and stock always use the primary | One or two replicas. Order history could move there later |
| Indexing | Keyset pagination everywhere; a `listings` table that holds one priced offer per city and product; trigram search | Watch slow-query logs |
| Partitioning | Order events, audit and notifications are split by month | Orders, lines and ledger are not partitioned. At 5 million orders a year, revisit at about 100 million rows; their ids are already time-ordered |
| Caching | Product lists cached 5 seconds in Redis; settings 5 seconds | CDN for images and public catalogue answers |
| Queues | Outbox table written in the same transaction as the change, taken with `SKIP LOCKED` on a lease; any number of workers, each carrying out up to 10 jobs at once | Move to SQS only if the outbox passes a few hundred jobs a second |
| Vendor app polling | One `/v1/partner/sync` call; when nothing changed it is a single indexed lookup. The server sets the gap (20 s, or 120 s once push is live) | 10,000 open apps at 120 s is about 85 requests a second |
| Order alerts | The worker leases due alerts with `SKIP LOCKED`, 100 at a time, 10 sent at once | Raise the batch and send in parallel if more than a few hundred shops ring at once |
| Large price changes | Above 1,000 products, worked off in batches of 500 by the worker | |
| Idempotency | `Idempotency-Key` on anything that creates or pays; payment events de-duplicated; refunds keyed for the provider | |
| Stock under concurrency | A hold is one conditional update that succeeds only if enough unreserved stock is left | |
| Rate limits | 600 a minute per signed-in user, 1,200 per anonymous address, far tighter for sign-in; OTP limits per phone | AWS WAF in front. **To tune:** Indian mobile carriers put many users behind one address, so the 10-a-minute OTP limit per address is too tight for a campaign |
| Tenant isolation | Every partner query filters by partner; partner reads also run under a database role with row-level security | |
| Audit and money | Append-only audit log and double-entry ledger, enforced by database triggers | Ship audit events to a separate write-once store |
| Observability | `/healthz`, `/readyz`, Prometheus `/metrics`, structured logs with request ids, sign-in headers redacted | Dashboards and alarms: error rate, p95 latency, outbox age, open exceptions, database CPU and connections, replica lag |
| Backups | `npm run drill:restore` proves a dump restores exactly | RDS Multi-AZ, point-in-time recovery, daily copy to a second region; quarterly restore rehearsal. Spec target: lose at most 24 hours, be back within 8 |

## 4. Limits we know about

In the order they would hurt:

1. **Local file storage** stops a second API server. Needs the S3 adapter.
2. **Reports and reconciliation run inside the request.** A wide date range at millions of orders will hit the 10-second query limit. They need to become background exports.
3. **Database migrations build indexes inside a transaction**, which blocks writes on a large table. Before there is real data, the runner needs to support `CREATE INDEX CONCURRENTLY`.
4. **One popular tyre is one database row.** Buyers of the same tyre queue on it, and so do orders using the same discount code. Measured below for stock; splitting the counter into several rows is the next step if a flash sale ever needs it.
5. **One primary database** takes every write. The design target of 30 orders a second is well inside one instance; going beyond it means splitting by city, which the `city` column already allows for.
6. **Catalogue search** uses trigram matching. Good for tens of thousands of products; a search service would be needed far beyond that.
