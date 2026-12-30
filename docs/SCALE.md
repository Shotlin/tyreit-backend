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

MEASURED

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
