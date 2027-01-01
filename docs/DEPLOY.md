# Put Tyre It on a server

Four repositories make the system:

| Repository | What it is | Runs on |
|---|---|---|
| [tyreit-backend](https://github.com/Shotlin/tyreit-backend) | API, background jobs, PostgreSQL schema and test data | Your server (Docker) |
| [tyreit-dashboard](https://github.com/Shotlin/tyreit-dashboard) | Office, driver and workshop web app | Your server (Docker) or a static host |
| [tyreit-user-app](https://github.com/Shotlin/tyreit-user-app) | Customer app, Flutter | Android phone, web |
| [tyreit-vendor-app](https://github.com/Shotlin/tyreit-vendor-app) | Dealer app, Flutter | Android phone, web |

**This installs a test server.** The data is made up, and payments, SMS, WhatsApp and push are simulated. The real launch needs the work in [LAUNCH.md](LAUNCH.md): with `NODE_ENV=production` the API refuses to start until real payment and SMS providers are written.

## You need

- A Linux server with 2 CPUs, 4 GB memory and 20 GB disk (an estimate, not measured), with Docker and the Compose plugin.
- Two domain names pointing to it, for example `api.example.com` and `dashboard.example.com`.
- Ports 80 and 443 open. Nothing else: the API and dashboard listen on the server itself only.

## 1. Backend and database

```sh
git clone https://github.com/Shotlin/tyreit-backend.git && cd tyreit-backend
sh scripts/new-server-env.sh https://api.example.com https://dashboard.example.com
docker compose --env-file .env.server -f docker-compose.server.yml up -d --build --wait
curl http://127.0.0.1:4400/readyz
```

The second command writes `.env.server` with fresh secrets, the sign-in code (`DEMO_OTP`) and the office password (`DEMO_STAFF_PASSWORD`). Keep that file safe and out of git. Compose starts PostgreSQL, creates the tables, fills an empty database with test data and starts the API. The answer to the last command is `{"database":true,"cache":true}`.

## 2. Dashboard

```sh
git clone https://github.com/Shotlin/tyreit-dashboard.git && cd tyreit-dashboard
VITE_API_URL=https://api.example.com docker compose up -d --build --wait
```

It listens on `127.0.0.1:5200`. The API address is fixed at build time: rebuild to change it.

## 3. HTTPS

Any web server can go in front. With [Caddy](https://caddyserver.com), which gets its own certificates, `/etc/caddy/Caddyfile` is:

```
api.example.com {
  reverse_proxy 127.0.0.1:4400
}
dashboard.example.com {
  reverse_proxy 127.0.0.1:5200
}
```

Use exactly one proxy: the API trusts one hop for the caller's address. Behind a further load balancer, the rate limits need `TRUST_PROXY` adjusted.

## 4. Apps

From `flutter_app/` in each app repository, with Flutter 3.41 or newer and JDK 17:

```sh
flutter build apk --release --target-platform android-arm64,android-arm --dart-define=API_URL=https://api.example.com
```

The file is `build/app/outputs/flutter-apk/app-release.apk`. Release builds of the vendor app refuse plain `http`. Without `API_URL` an app runs alone on sample data.

To host an app as a website, build it with `flutter build web --release --no-web-resources-cdn --dart-define=API_URL=https://api.example.com` and add its address to `CORS_ORIGINS` in `.env.server`, separated by a comma.

## 5. Check it

Test sign-in numbers are in [src/demo.ts](../src/demo.ts); only those can sign in. This places one complete test order through the server (Node 24 on any computer, after `npm ci`):

```sh
TEST_BASE_URL=https://api.example.com DEMO_OTP=<code> DEMO_STAFF_PASSWORD=<password> node scripts/check-test-server.ts
```

## Running it

Each command starts with `docker compose --env-file .env.server -f docker-compose.server.yml`.

| Task | Rest of the command |
|---|---|
| Logs | `logs -f api` |
| Update after `git pull` (also applies new migrations) | `up -d --build --wait` |
| Back up | `exec -T db pg_dump -U tyreit -Fc tyreit > tyreit.dump` |
| Wipe and refill the test data | `run --rm setup node scripts/seed-test-server.ts --reset` |

`down -v` deletes the database.

To restore a backup, replace the database with it. What is in the database now is lost:

```sh
alias server='docker compose --env-file .env.server -f docker-compose.server.yml'
server stop api
server exec -T db sh -c "dropdb -U tyreit --force tyreit && createdb -U tyreit tyreit"
server exec -T db pg_restore -U tyreit -d tyreit --exit-on-error < tyreit.dump
server up -d --wait
```

## Tried, and not

On 2027-01-01 steps 1 and 2 were run with Docker on a Windows computer: a full order with its bill, every test sign-in, a restart that kept the data, and a backup restored on the same server. Not tried: a Linux server, and a real domain with HTTPS.
