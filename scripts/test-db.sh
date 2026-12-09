#!/usr/bin/env bash
# Creates (or recreates) an isolated test database with the NEXUS roles and schemas, and prints
# its URLs. Usage: scripts/test-db.sh <name>   e.g. scripts/test-db.sh nexus_test_cloud
set -euo pipefail
cd "$(dirname "$0")/.."
name="${1:?database name}"
[[ "$name" =~ ^[a-z_][a-z0-9_]{2,40}$ ]] || { echo "bad name" >&2; exit 2; }
set -a; source .env; set +a
psql_admin() { docker compose exec -T postgres psql -v ON_ERROR_STOP=1 -U nexus_admin "$@"; }
psql_admin -d nexus -qc "DROP DATABASE IF EXISTS $name WITH (FORCE)" >/dev/null
psql_admin -d nexus -qc "CREATE DATABASE $name" >/dev/null
psql_admin -d "$name" -q >/dev/null <<SQL
CREATE SCHEMA core AUTHORIZATION nexus_cloud;
CREATE SCHEMA atlassian AUTHORIZATION nexus_cloud;
CREATE SCHEMA ledger AUTHORIZATION nexus_cloud;
CREATE SCHEMA fleet AUTHORIZATION nexus_fleet;
REVOKE ALL ON SCHEMA public FROM PUBLIC;
GRANT USAGE, CREATE ON SCHEMA public TO nexus_cloud;
SQL
port="${NEXUS_PG_PORT:-55432}"
echo "TEST_DATABASE_URL=postgres://nexus_cloud:${NEXUS_CLOUD_DB_PASSWORD}@localhost:${port}/${name}"
echo "FLEET_TEST_DATABASE_URL=postgres://nexus_fleet:${NEXUS_FLEET_DB_PASSWORD}@localhost:${port}/${name}"
