#!/bin/sh
# NEXUS demo regression suite (C14). Burns CPU for SUITE_SECONDS (default 150) so the receipt
# shows real measured usage, prints progress, then exits 0. Reads NODE_NAME and REGION.
set -eu

seconds="${SUITE_SECONDS:-150}"
case "$seconds" in
  '' | *[!0-9]*)
    echo "SUITE_SECONDS must be a whole number of seconds" >&2
    exit 2
    ;;
esac

here=$(dirname "$0")
version=$(sed -n 's/.*"version": *"\([^"]*\)".*/\1/p' "$here/release.json" 2>/dev/null || true)
echo "regression ${version:-unknown} on ${NODE_NAME:-unknown} (${REGION:-unknown}): running for ${seconds}s"

start=$(date +%s)
end=$((start + seconds))
next=$((start + 10))
cases=0
while :; do
  now=$(date +%s)
  if [ "$now" -ge "$end" ]; then
    break
  fi
  # One "case" is a short arithmetic loop: real CPU work, no I/O.
  i=0
  while [ "$i" -lt 2000 ]; do
    i=$((i + 1))
  done
  cases=$((cases + 1))
  if [ "$now" -ge "$next" ]; then
    echo "  $((now - start))s: ${cases} cases passed"
    next=$((now + 10))
  fi
done
echo "PASS: ${cases} cases in ${seconds}s"
exit 0
