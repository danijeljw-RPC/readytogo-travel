#!/usr/bin/env bash
# Builds and starts the whole local stack. Safe to run again after any change.
set -euo pipefail
cd "$(dirname "$0")"

touch .env
chmod 600 .env
[ -z "$(tail -c 1 .env)" ] || echo >> .env

value() { sed -n "s/^$1=//p" .env | tail -n 1; }
# Only adds what is missing. Existing lines, including supplier keys, are never changed.
ensure() { [ -n "$(value "$1")" ] || printf '%s=%s\n' "$1" "$2" >> .env; }
secret() { openssl rand -hex 16; }

ensure RTGT_POSTGRES_PASSWORD "$(secret)"
ensure KEYCLOAK_BOOTSTRAP_ADMIN_USERNAME rtgt-local-admin
ensure KEYCLOAK_BOOTSTRAP_ADMIN_PASSWORD "$(secret)"
ensure MINIO_ROOT_USER rtgt-support-local
ensure MINIO_ROOT_PASSWORD "$(secret)"
ensure RTGT_DEMO_PASSWORD "$(secret)"

# Only sandbox keys are ever used here.
case "$(value NUITEE_PRIVATE_KEY)" in
  sand_*) export RTGT_NUITEE_ENABLED=true; suppliers="Nuitee sandbox" ;;
  "") export RTGT_NUITEE_ENABLED=false; suppliers="canned test data (add NUITEE_PRIVATE_KEY for live sandbox results)" ;;
  *) echo "NUITEE_PRIVATE_KEY in deploy/local/.env is not a sandbox key. Refusing to start." >&2; exit 1 ;;
esac
case "$(value DUFFEL_TEST_TOKEN)" in
  duffel_test_*) export RTGT_DUFFEL_ENABLED=true; suppliers="$suppliers + Duffel test mode" ;;
  "") export RTGT_DUFFEL_ENABLED=false ;;
  *) echo "DUFFEL_TEST_TOKEN in deploy/local/.env is not a test token. Refusing to start." >&2; exit 1 ;;
esac

compose=(docker compose --env-file .env --file compose.yaml)
if [ "${1:-}" = "--attachments" ]; then
  export RTGT_ATTACHMENTS_ENABLED=true
  compose+=(--profile attachments)
fi

"${compose[@]}" build migrate api website corporate
"${compose[@]}" up --detach --no-build --remove-orphans

echo "Waiting for the admin site..."
for _ in $(seq 1 90); do
  if curl --silent --fail --output /dev/null http://localhost:5081/; then ready=yes; break; fi
  sleep 2
done
if [ -z "${ready:-}" ]; then
  echo "The stack did not become ready. Recent logs:" >&2
  "${compose[@]}" logs --tail 30 migrate api admin >&2
  exit 1
fi

cat <<READY

Ready. Suppliers: $suppliers

  Website          http://localhost:5082
  Corporate site   http://localhost:5083
  Admin            http://localhost:5081
  API              http://localhost:5080/openapi/v1.json
  Sign-in server   http://localhost:8080

  Demo traveller   traveller@example.com
  Demo staff       staff@example.com
  Demo password    $(value RTGT_DEMO_PASSWORD)

  Try a booking    deploy/local/journey.sh hotel
  Review guide     docs/deployment/local-review.md
READY
