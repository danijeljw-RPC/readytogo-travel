#!/usr/bin/env bash
# Download the Nuitee Connect (LiteAPI) OpenAPI specs and snapshot them when they change.
#
# Specs are downloaded to a temporary directory and hashed (SHA-256). The hashes are
# compared with the SHA256SUMS of the most recent snapshot in
# docs/integrations/nuitee-openapi/<YYYY-MM-DD>/. If anything differs (content, or a
# spec added/removed), the full set is written to a folder named for today's date.
#
# Exit codes:
#   0  unchanged - specs match the latest snapshot, nothing written
#   1  error     - a download failed or a file was not valid JSON, nothing written
#   3  changed   - a new snapshot was written (or there was no previous snapshot)
#
# Usage: scripts/fetch-nuitee-openapi.sh [--output-dir DIR]
set -euo pipefail

readonly EXIT_UNCHANGED=0
readonly EXIT_ERROR=1
readonly EXIT_CHANGED=3

readonly BASE_URL="https://docs.liteapi.travel/openapi"
readonly SPECS=(
  api-search.json
  api-booking.json
  openapiflights.json
  api-experiences.json
  api-hotel-data.json
  api-loyalty.json
  api-vouchers.json
  api-analytics.json
  api-price-index.json
  api-mapping.json
)

repository_root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
output_dir="$repository_root/docs/integrations/nuitee-openapi"

while [[ $# -gt 0 ]]; do
  case "$1" in
    --output-dir) output_dir="$2"; shift 2 ;;
    -h|--help) sed -n '2,15p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//'; exit "$EXIT_UNCHANGED" ;;
    *) echo "error: unknown argument: $1" >&2; exit "$EXIT_ERROR" ;;
  esac
done

for tool in curl jq; do
  command -v "$tool" >/dev/null || { echo "error: $tool is required" >&2; exit "$EXIT_ERROR"; }
done

if command -v sha256sum >/dev/null; then
  sha256() { sha256sum "$@"; }
else
  sha256() { shasum -a 256 "$@"; }
fi

work_dir="$(mktemp -d)"
trap 'rm -rf "$work_dir"' EXIT

# 1. Download everything first; abort without touching the repo if any spec fails.
for spec in "${SPECS[@]}"; do
  if ! curl --fail --silent --show-error --location --retry 3 --max-time 60 \
      --output "$work_dir/$spec" "$BASE_URL/$spec"; then
    echo "error: download failed: $BASE_URL/$spec" >&2
    exit "$EXIT_ERROR"
  fi
  if ! jq empty "$work_dir/$spec" 2>/dev/null; then
    echo "error: not valid JSON: $BASE_URL/$spec" >&2
    exit "$EXIT_ERROR"
  fi
done

(cd "$work_dir" && sha256 "${SPECS[@]}" | LC_ALL=C sort -k2) > "$work_dir/SHA256SUMS"

# 2. Compare with the latest snapshot (folder names sort chronologically).
latest=""
if [[ -d "$output_dir" ]]; then
  latest="$(find "$output_dir" -mindepth 1 -maxdepth 1 -type d \
    -name '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]' | LC_ALL=C sort | tail -n 1)"
fi

if [[ -n "$latest" && -f "$latest/SHA256SUMS" ]] \
    && cmp -s "$work_dir/SHA256SUMS" "$latest/SHA256SUMS"; then
  echo "unchanged: specs match $(basename "$latest")"
  exit "$EXIT_UNCHANGED"
fi

# 3. Changed: write the full set to today's folder (UTC). A second change on the
#    same day replaces that day's snapshot.
today="$(date -u +%Y-%m-%d)"
target="$output_dir/$today"
rm -rf "$target"
mkdir -p "$target"
cp "$work_dir"/*.json "$work_dir/SHA256SUMS" "$target/"

if [[ -n "$latest" && -f "$latest/SHA256SUMS" && "$latest" != "$target" ]]; then
  echo "changed since $(basename "$latest"):"
  diff <(cat "$latest/SHA256SUMS") "$work_dir/SHA256SUMS" | sed -n 's/^> [0-9a-f]* *//p' | sed 's/^/  /' || true
else
  echo "changed: no previous snapshot to compare"
fi
echo "snapshot written: ${target#"$repository_root"/}"
exit "$EXIT_CHANGED"
