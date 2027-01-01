#!/bin/sh
# Writes .env.server with fresh secrets and sign-ins for docker-compose.server.yml. Never commit that file.
#   sh scripts/new-server-env.sh <API address> <dashboard address>
set -eu
[ $# -eq 2 ] || { echo "usage: sh scripts/new-server-env.sh https://api.example.com https://dashboard.example.com" >&2; exit 1; }
[ ! -e .env.server ] || { echo ".env.server exists; its database password is in use. Edit it instead." >&2; exit 1; }
umask 077
secret() { openssl rand -hex 32; }
cat > .env.server <<EOF
PUBLIC_URL=${1%/}
CORS_ORIGINS=${2%/}
API_PORT=4400
POSTGRES_PASSWORD=$(secret)
JWT_SECRET=$(secret)
SIGNING_SECRET=$(secret)
PAYMENT_WEBHOOK_SECRET=$(secret)
DEMO_OTP=$(( 100000 + 0x$(openssl rand -hex 4) % 900000 ))
DEMO_STAFF_PASSWORD=tyre-$(openssl rand -hex 6)
EOF
echo "wrote .env.server (sign-in code: DEMO_OTP, office password: DEMO_STAFF_PASSWORD)"
