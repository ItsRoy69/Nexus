#!/usr/bin/env bash
# Starts the local stack: Postgres, cloud, fleet, artifacts and the sandbox node agents.
set -euo pipefail
cd "$(dirname "$0")/.."
bash scripts/dev-secrets.sh
docker compose up -d --build "$@"
echo "Waiting for the cloud service..."
for _ in $(seq 1 60); do
  if curl -fsS "http://localhost:${NEXUS_CLOUD_PORT:-8080}/healthz" >/dev/null 2>&1; then
    echo "NEXUS is up: http://localhost:${NEXUS_CLOUD_PORT:-8080}"
    exit 0
  fi
  sleep 2
done
echo "The cloud service did not become healthy; see: docker compose logs cloud" >&2
exit 1
