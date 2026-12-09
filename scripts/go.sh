#!/usr/bin/env bash
# Runs Go tooling for every Go module, in the golang container when Go isn't installed locally.
# Usage: [GO_MODULES="dir …"] scripts/go.sh test|vet|fmt|build [extra args]
set -euo pipefail
cd "$(dirname "$0")/.."
GO_IMAGE="${GO_IMAGE:-golang:1.27-bookworm}"
# GO_MODULES="services/fleet" limits the run to some modules.
read -r -a MODULES <<<"${GO_MODULES:-packages/contracts/go services/fleet node-agent}"
cmd="${1:-test}"
shift || true

# Each module resolves nexus.local/contracts through a replace directive, so the tooling runs with
# GOWORK=off (go.work is for editors). FLEET_TEST_DATABASE_URL passes through; inside the container
# localhost becomes host.docker.internal so tests reach the Compose Postgres.
export GOWORK=off
run_in() {
  local dir="$1"
  shift
  if command -v go >/dev/null 2>&1; then
    (cd "$dir" && "$@")
  else
    local db_url="${FLEET_TEST_DATABASE_URL:-}"
    db_url="${db_url/@localhost:/@host.docker.internal:}"
    docker run --rm -v "$PWD":/src -w "/src/$dir" \
      -v nexus-gomod:/go/pkg/mod -v nexus-gocache:/root/.cache/go-build \
      -e GOFLAGS=-mod=mod -e GOWORK=off -e FLEET_TEST_DATABASE_URL="$db_url" \
      "$GO_IMAGE" "$@"
  fi
}

for m in "${MODULES[@]}"; do
  [[ -f "$m/go.mod" ]] || continue
  echo "── $m: go $cmd"
  case "$cmd" in
    test) run_in "$m" go test -count=1 "$@" ./... ;;
    vet) run_in "$m" go vet ./... ;;
    fmt) out=$(run_in "$m" gofmt -l .); if [[ -n "$out" ]]; then echo "$out"; exit 1; fi ;;
    build) run_in "$m" go build ./... ;;
    *) echo "unknown command $cmd" >&2; exit 2 ;;
  esac
done
