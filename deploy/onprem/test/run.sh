#!/usr/bin/env bash
# Tests deploy/onprem/{install,upgrade,uninstall}.sh in a throwaway Debian bookworm container:
# builds the agent twice (1.0.0-test and 1.0.1-test) and the fake fleet with the Go image that
# scripts/go.sh uses, then runs test/in-container.sh as root with no network but loopback and a
# systemctl stand-in. Nothing on this machine is installed or changed.
#
#   bash deploy/onprem/test/run.sh [debian-image]
#
# The image defaults to nexus-node-agent:dev (debian:bookworm-slim with Node.js and Python, built
# from node-agent/Dockerfile); any Debian bookworm image with passwd and util-linux works.
set -euo pipefail
here=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
root=$(cd "$here/../../.." && pwd)
image=${1:-nexus-node-agent:dev}
go_image=${GO_IMAGE:-golang:1.27-bookworm}
work=$(mktemp -d "${TMPDIR:-/tmp}/nexus-onprem-test.XXXXXX")
trap 'rm -rf "$work"' EXIT

arch=$(docker run --rm --entrypoint uname "$image" -m)
case $arch in
aarch64 | arm64) goarch=arm64 ;;
x86_64 | amd64) goarch=amd64 ;;
*)
	echo "run.sh: unsupported architecture $arch" >&2
	exit 1
	;;
esac

echo "building nexus-agent 1.0.0-test and 1.0.1-test and the fake fleet for linux/$goarch"
docker run --rm -v "$root":/src -w /src/node-agent -v "$work":/out \
	-v nexus-gomod:/go/pkg/mod -v nexus-gocache:/root/.cache/go-build \
	-e GOFLAGS=-mod=mod -e GOWORK=off -e CGO_ENABLED=0 -e GOOS=linux -e GOARCH="$goarch" "$go_image" \
	sh -c 'go build -trimpath -ldflags "-s -w -X main.version=1.0.0-test" -o /out/nexus-agent ./cmd/nexus-agent &&
		go build -trimpath -ldflags "-s -w -X main.version=1.0.1-test" -o /out/nexus-agent-v2 ./cmd/nexus-agent &&
		go build -trimpath -o /out/fakefleet ./internal/testkit/fakefleet'

echo "running the tests in $image"
docker run --rm --init --network none --user root --workdir / --entrypoint sh \
	-v "$root/deploy/onprem":/opt/onprem:ro -v "$work":/opt/bin:ro \
	"$image" /opt/onprem/test/in-container.sh
