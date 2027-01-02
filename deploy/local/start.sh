#!/usr/bin/env bash
# Runs the customer app on this computer: a database, the API, the web app and the staff site. Nothing here reaches the live database.
# Usage: start.sh               Open it at http://localhost:8788
#        start.sh --tailscale   Open it over HTTPS from any of your own Tailscale devices
# NO_BUILD=1 reuses the last build of the web app. Ctrl-C stops everything but the database, which keeps its data.
# Remove the database with: docker rm -f rtgt-demo-db && docker volume rm rtgt-demo-db
set -euo pipefail
cd "$(dirname "$0")/../.."
root="$PWD"
api_port=8787
app_port=8788
staff_port=8789
db_url="postgres://postgres:demo@127.0.0.1:55433/postgres"
api_origin="http://localhost:$api_port"
app_origin="http://localhost:$app_port"
staff_origin="http://admin.localhost:$staff_port"
staff_email="staff@example.com"
staff_roles="support-agent,legal-hold-officer,rewards-manager,payout-officer,esim-editor,esim-publisher,supplier-manager"
secrets="$root/deploy/local/.env.demo"
# Paid eSIMs are only ordered when this is set to true there, because eSIM Go takes the money from our balance.
esim_buying=$(sed -n "s/^ESIM_BUYING_ENABLED=//p" deploy/local/.env 2> /dev/null | tail -1) || true
[ "$esim_buying" = true ] || esim_buying=false
staff_secrets="$root/deploy/local/.env.demo-staff"

for tool in docker node flutter frk; do
  command -v "$tool" > /dev/null || { echo "This script needs $tool." >&2; exit 1; }
done
for port in "$api_port" "$app_port" "$staff_port"; do
  if nc -z 127.0.0.1 "$port" 2> /dev/null; then echo "Port $port is in use. Is the demo already running?" >&2; exit 1; fi
done

if [ "${1:-}" = --tailscale ]; then
  name="$(tailscale status --json | node -p 'JSON.parse(require("fs").readFileSync(0)).CertDomains?.[0] ?? ""')"
  [ -n "$name" ] || { echo "Turn on HTTPS certificates in the Tailscale admin console first (DNS page)." >&2; exit 1; }
  app_origin="https://$name:8443"
  api_origin="https://$name:10000"
fi

echo "Starting the database..."
docker start rtgt-demo-db > /dev/null 2>&1 || docker run -d --name rtgt-demo-db -e POSTGRES_PASSWORD=demo \
  -p 127.0.0.1:55433:5432 -v rtgt-demo-db:/var/lib/postgresql postgres:18-alpine > /dev/null
for _ in $(seq 1 60); do
  docker exec rtgt-demo-db pg_isready -q -h 127.0.0.1 -U postgres && break
  sleep 0.5
done
[ -d server/node_modules ] || (cd server && npm ci)
[ -d apps/rtgt_app/cloudflare/node_modules ] || (cd apps/rtgt_app/cloudflare && npm ci)
(cd server && PLANETSCALE_DATABASE_URL="$db_url" node db/migrate.ts)

# Kept between runs, so sessions and saved details still work after a restart.
(
  umask 077
  if [ ! -f "$secrets" ]; then
    key() { sed -n "s/^$1=//p" deploy/local/.env | tail -1; }
    {
      echo "AUTH_SECRET=$(openssl rand -hex 32)"
      echo "DATA_KEY=$(openssl rand -hex 32)"
      echo "LITEAPI_PRIVATE_KEY=$(key NUITEE_PRIVATE_KEY)"
      echo "DUFFEL_ACCESS_TOKEN=$(key DUFFEL_API_KEY)"
    } > "$secrets"
  fi
  # Added after the first run too, once there is a key.
  for name in ESIM_GO_API_KEY STRIPE_SECRET_KEY STRIPE_PUBLISHABLE_KEY STRIPE_WEBHOOK_SECRET; do
    value=$(sed -n "s/^$name=//p" deploy/local/.env 2> /dev/null | tail -1) || true
    if [ -n "$value" ] && ! grep -q "^$name=" "$secrets"; then echo "$name=$value" >> "$secrets"; fi
  done
  [ -f "$staff_secrets" ] || echo "RTGT_ACCOUNT_PASSWORD=$(openssl rand -hex 12)" > "$staff_secrets"
)
if [ -z "$(docker exec rtgt-demo-db psql -U postgres -Atc "select 1 from auth.\"user\" where email = '$staff_email'")" ]; then
  (cd server && PLANETSCALE_DATABASE_URL="$db_url" node --env-file="$staff_secrets" db/create-account.ts "$staff_email" "Demo Staff" "$staff_roles")
fi
# An account from an earlier run gets roles added since then.
docker exec rtgt-demo-db psql -q -U postgres -c "update auth.\"user\" set roles = '$staff_roles' where email = '$staff_email'"

if [ -z "${NO_BUILD:-}" ] || [ ! -f apps/rtgt_app/build/web/index.html ]; then
  frk -C apps/rtgt_app build web --prod --no-bump
fi

trap 'trap - EXIT; kill $(jobs -p) 2> /dev/null; wait 2> /dev/null' EXIT
trap 'exit 0' INT TERM
export WRANGLER_SEND_METRICS=false WRANGLER_HIDE_BANNER=true
# Emails are not sent; this shows them, so codes can be copied from here.
show_emails() {
  while IFS= read -r line; do
    printf '%s\n' "$line"
    [[ "$line" == "Text: "* ]] && sed 's/^/    | /' "${line#Text: }" && echo
  done
}
# The API decides from the address whether to answer as the staff site, so each has a server: NAME HOST PORT INSPECTOR_PORT
serve_api() {
  cd server
  export CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE="$db_url"
  exec npx wrangler dev --name "$1" --port "$3" --inspector-port "$4" --local-upstream "$2:$3" --upstream-protocol http \
    --env-file "$secrets" --show-interactive-dev-session=false \
    --var "API_ORIGIN:$api_origin" --var "APP_ORIGIN:$app_origin" --var "ADMIN_ORIGIN:$staff_origin" \
    --var "REGISTRATION_OPEN:true" --var "COUPONS_ENABLED:true" --var "REWARDS_ENABLED:true" --var "PAYOUTS_ENABLED:true" --var "POINTS_AT_CHECKOUT_ENABLED:true" --var "ESIMS_ENABLED:true" --var "ESIM_CRUISES_ENABLED:true" --var "ESIM_TOP_UPS_ENABLED:true" --var "ESIM_BUYING_ENABLED:$esim_buying" --var "EXCHANGE_RATES_ENABLED:true" --var "LOCAL_DEMO:true"
}
(serve_api rtgt-api localhost "$api_port" 9331) > >(show_emails) 2>&1 &
# Without --local-upstream, Wrangler changes the Origin header to the live address and the API refuses it.
(
  cd apps/rtgt_app/cloudflare
  exec npx wrangler dev --port "$app_port" --inspector-port 9332 --local-upstream "localhost:$app_port" --upstream-protocol http \
    --show-interactive-dev-session=false
) &
if [ "${1:-}" = --tailscale ]; then
  tailscale serve --https=8443 "http://127.0.0.1:$app_port" > /dev/null &
  tailscale serve --https=10000 "http://127.0.0.1:$api_port" > /dev/null &
fi

wait_for() {
  for _ in $(seq 1 120); do
    curl -sf -o /dev/null "$1" && return
    sleep 0.5
  done
  echo "The demo did not start. The messages above say why." >&2
  exit 1
}
wait_for "http://127.0.0.1:$app_port/api/v1/platform"
# After the API, because both keep files in the same local storage and cannot open it at the same moment.
(serve_api rtgt-demo-staff admin.localhost "$staff_port" 9333) > >(show_emails) 2>&1 &
wait_for "http://127.0.0.1:$staff_port/"
# Cloudflare runs the background jobs every minute: finishing bookings, and sending the emails about them.
while sleep 15; do curl -s -o /dev/null "http://127.0.0.1:$api_port/cdn-cgi/handler/scheduled?cron=*+*+*+*+*" || true; done &
# Cloudflare does this one every six hours: locking requests that were closed long enough ago.
while true; do curl -s -o /dev/null "http://127.0.0.1:$api_port/cdn-cgi/handler/scheduled?cron=0+*/6+*+*+*" || true; sleep 21600; done &
printf '\n  Ready: %s\n  Staff: %s (%s, password in deploy/local/.env.demo-staff)\n\n' "$app_origin" "$staff_origin" "$staff_email"
wait
