#!/usr/bin/env bash
# Creates .env from .env.example with fresh random secrets (mode 600). Safe to re-run: an existing
# .env keeps every value, and only settings that .env.example gained since are appended.
set -euo pipefail
cd "$(dirname "$0")/.."

rand_hex() { openssl rand -hex 24; }
rand_seed() { openssl rand 32 | base64 | tr '+/' '-_' | tr -d '='; }

value_for() {
  local key="$1" line="$2"
  case "$key" in
    NEXUS_PG_ADMIN_PASSWORD | NEXUS_CLOUD_DB_PASSWORD | NEXUS_FLEET_DB_PASSWORD | \
      NEXUS_TEST_TOKEN_SECRET | FLEET_SERVICE_TOKEN | RUN_EVENTS_HMAC_SECRET | FLEET_BOOTSTRAP_TOKEN)
      echo "$key=$(rand_hex)" ;;
    LEDGER_SIGNING_SEED | FLEET_SIGNING_SEED)
      echo "$key=$(rand_seed)" ;;
    *) echo "$line" ;;
  esac
}

if [[ -f .env ]]; then
  added=0
  while IFS= read -r line; do
    [[ "$line" =~ ^[A-Za-z_][A-Za-z0-9_]*= ]] || continue
    key="${line%%=*}"
    grep -q "^${key}=" .env && continue
    value_for "$key" "$line" >>.env
    added=$((added + 1))
  done <.env.example
  chmod 600 .env
  echo ".env kept; added ${added} new setting(s) from .env.example."
  exit 0
fi

umask 077
while IFS= read -r line; do
  if [[ "$line" =~ ^[A-Za-z_][A-Za-z0-9_]*= ]]; then
    value_for "${line%%=*}" "$line"
  else
    echo "$line"
  fi
done <.env.example >.env
chmod 600 .env
echo "Wrote .env with fresh secrets (mode 600)."
