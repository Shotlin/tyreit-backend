# Tyre It backend

**To put it on a server, start with [docs/DEPLOY.md](docs/DEPLOY.md).** It is a test system today; [docs/LAUNCH.md](docs/LAUNCH.md) lists what real orders still need.

One API for the customer app, the partner app ("Tyre It Partner") and the dashboard. Node 24 (TypeScript run directly, no build step), Fastify, PostgreSQL 16, Redis.

## Run it on this machine

```powershell
npm install
```
```powershell
npm run deps:up
```
```powershell
npm run migrate
```
```powershell
npm run seed
```
```powershell
npm start
```

The API answers on `http://localhost:4400` (`/healthz`, `/readyz`, `/metrics`). In development the same process also runs the background worker. Database on 127.0.0.1:5480, Redis on 127.0.0.1:6391.

Sign-ins for development are in `contract/README.md`; staff passwords and authenticator secrets are in `scripts/seed.ts`. Payments, SMS and phone alerts are simulated: no money moves and nothing is sent.

In production the server also refuses to start without `DATABASE_URL`, `REDIS_URL`, an https `PUBLIC_URL`, real `CORS_ORIGINS` and `PUSH_PROVIDER` set to `fcm` or `off`.

To switch phone alerts on: create a Firebase project for `com.tyreit.partner`, download a service account key (Project settings, Service accounts), keep it outside the repository and set `PUSH_PROVIDER=fcm` and `FIREBASE_SERVICE_ACCOUNT_FILE`. The Firebase sender has not been tried against Google, only the simulated one.

## Commands

| Command | What it does |
|---|---|
| `npm test` | Creates a fresh `tyreit_test` database, seeds it and runs every test |
| `npm run typecheck` | TypeScript check |
| `npm run contract` | Rewrites `contract/openapi.json` and `errors.md` from `src/contract/` |
| `npm run load` | Load test against its own bulk-filled `tyreit_load` database, on port 4401 |
| `npm run drill:restore` | Dumps a database, restores it and compares |
| `npm run worker` | The background worker on its own, as it runs in production |

## Where things are

| Path | Contents |
|---|---|
| `contract/` | What the apps build against: OpenAPI, states, roles, errors, data model |
| `src/contract/` | The source of that contract. A route without a handler stops the server from starting |
| `src/modules/` | One file per area: catalogue, quoting, orders, payments, money, fulfilment, partner, admin, finance, ops |
| `src/jobs.ts` | Outbox (messages, refunds, repricing), timers (stock holds, deadlines), cleanup |
| `migrations/` | Database schema, applied in order |
| `docs/DEPLOY.md` | How to install the whole system on a server |
| `docs/LAUNCH.md` | What is missing before real orders |
| `docs/GST.md` | How dealers’ GST bills are made, and what a CA must confirm |
| `docs/TEST_SERVER.md` | The hosted test server: variables, deploy, seed |
| `docs/WHATSAPP.md` | What the account owner does before real WhatsApp alerts |
| `docs/SCALE.md` | Load assumptions for 10–15 million users, what was measured, what is only designed |

## Rules the code keeps

- Money is integer paise. Every movement is a balanced double-entry journal that cannot be edited.
- A price is fixed on the order when it is placed.
- Stock is held by a single conditional update, so two buyers cannot get the same tyre.
- A customer is never told which dealer supplies them. A partner sees only their own records (checked in the code and again by the database).
- Every staff override is written to an audit log that cannot be edited.

## Not done

- Real Razorpay, MSG91 and file-storage adapters. They need accounts, and production refuses to start with the simulated ones.
- Everything else in [docs/LAUNCH.md](docs/LAUNCH.md).
