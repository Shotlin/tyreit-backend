# The hosted test server

A shared server with made-up data, for trying one order across the customer app, vendor app and dashboard. No real money, SMS, WhatsApp or push. It is not the live launch.

## What `DEMO_SERVER=1` changes

- Only the numbers in `src/demo.ts` can sign in. The code is `DEMO_OTP`; the API never returns it.
- Office roles sign in with phone and `DEMO_STAFF_PASSWORD`; the login answers with a session.
- Uploads are kept in the database (4 MB a file on Vercel). Without Redis, sign-outs and attempt counts are kept there too.
- There is no worker: due jobs (holds, messages, refunds, order alerts) run after requests, so they move while someone is using an app.
- Bills carry a `TEST` watermark.
- The server refuses to start with `NODE_ENV=production`, with a real provider, or with a missing secret.

## Environment variables (Vercel project)

| Name | Value |
|---|---|
| `DEMO_SERVER` | `1` |
| `DATABASE_URL` | Postgres 15 or newer, the **pooled** connection string. Same region as Mumbai if offered. |
| `JWT_SECRET`, `SIGNING_SECRET`, `PAYMENT_WEBHOOK_SECRET` | three different random strings, 32+ characters |
| `PUBLIC_URL` | the server's own address, `https://…`, no slash at the end (file links use it) |
| `CORS_ORIGINS` | the web addresses of the dashboard and web apps, comma separated |
| `DEMO_OTP` | 6 digits |
| `DEMO_STAFF_PASSWORD` | 8+ characters; used by the seed and by testers |
| `METRICS_TOKEN` | optional; without it `/metrics` is hidden |

Do not set `NODE_ENV`, `REDIS_URL` or any provider variable. The build sets `NODE_ENV=test` for the function.

## Deploy, migrate, seed

From this folder, in PowerShell. Migrate and seed need the **direct** (not pooled) connection string.

```powershell
npm install
```

```powershell
$env:DEMO_SERVER='1'; $env:DATABASE_URL='<direct connection string>'; $env:DEMO_STAFF_PASSWORD='<password>'; node scripts/seed-test-server.ts
```

That applies the migrations and fills an empty database; run it again after a new migration (it then only migrates). To wipe a test database and start over, add `--reset`. It refuses to wipe a database it did not fill.

```powershell
vercel link
```

```powershell
node scripts/build-test-server.ts
```

```powershell
vercel deploy --prebuilt --prod
```

Check the deployment (places one test order; set the same code and password first):

```powershell
$env:TEST_BASE_URL='https://<address>'; $env:DEMO_OTP='<code>'; $env:DEMO_STAFF_PASSWORD='<password>'; node scripts/check-test-server.ts
```

## If it does not start

- `DEMO_SERVER=1 and NODE_ENV=production cannot both be set`: the host set `NODE_ENV` over the build's value. Set `NODE_ENV=test` on the Vercel project.
- A certificate error from the database: add `&uselibpqcompat=true` to a connection string that has `sslmode=require`.
- The database user must be allowed to create roles (migration 001 makes `tyreit_partner`).

## Tried, and not

The built function was run on this computer against PostgreSQL 16 with an ordinary (non-superuser) owner, including the whole journey. **Not tried:** Vercel itself, a connection pooler, and any hosted database.
