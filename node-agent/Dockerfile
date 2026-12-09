# syntax=docker/dockerfile:1.7
# NEXUS node agent and the demo artifact server. Build context is the repository root:
#   docker build -f node-agent/Dockerfile --target agent -t nexus-node-agent:dev .
#   docker build -f node-agent/Dockerfile --target artifacts -t nexus-artifacts:dev .
FROM golang:1.27-bookworm AS build
WORKDIR /src
ENV GOWORK=off CGO_ENABLED=0
COPY packages/contracts/go/ packages/contracts/go/
COPY node-agent/go.mod node-agent/go.sum node-agent/
RUN cd node-agent && go mod download && go mod verify
COPY node-agent/ node-agent/
ARG NEXUS_AGENT_VERSION=0.1.0-dev
RUN cd node-agent \
 && go build -mod=readonly -trimpath -ldflags="-s -w -X main.version=${NEXUS_AGENT_VERSION}" -o /out/nexus-agent ./cmd/nexus-agent \
 && go build -mod=readonly -trimpath -ldflags="-s -w" -o /out/nexus-pack ./cmd/nexus-pack
# The demo artifacts: deterministic tarballs, checked against the committed catalog.json so the
# files served always have the sha256 values the catalog (and so every signed job) names.
COPY packages/contracts/schemas/CatalogEntry.schema.json packages/contracts/schemas/
COPY demo/services/ demo/services/
RUN /out/nexus-pack build --src demo/services --out /out/artifacts \
      --schema packages/contracts/schemas/CatalogEntry.schema.json --check

# Serves exactly the files catalog.json lists, as a non-root user, on the compose network.
FROM scratch AS artifacts
COPY --from=build /out/nexus-pack /nexus-pack
COPY --from=build /out/artifacts /srv/artifacts
USER 65532:65532
EXPOSE 8090
ENTRYPOINT ["/nexus-pack", "serve", "--dir", "/srv/artifacts", "--addr", ":8090"]

# The agent with the runtimes the demo services need. It runs as a non-root user; the supervised
# manager (--dev only) runs the workloads as that same user.
FROM debian:bookworm-slim AS agent
RUN apt-get update \
 && apt-get install -y --no-install-recommends ca-certificates nodejs python3 \
 && rm -rf /var/lib/apt/lists/* \
 && groupadd --system --gid 10001 nexus \
 && useradd --system --uid 10001 --gid nexus --home-dir /var/lib/nexus --shell /usr/sbin/nologin nexus \
 && install -d -m 0700 -o nexus -g nexus /var/lib/nexus \
 && install -d -m 0755 /etc/nexus
COPY --from=build /out/nexus-agent /usr/local/bin/nexus-agent
ENV NEXUS_STATE_DIR=/var/lib/nexus/state \
    NEXUS_ALLOWLIST=/etc/nexus/allow.yaml
USER 10001:10001
WORKDIR /var/lib/nexus
ENTRYPOINT ["/usr/local/bin/nexus-agent"]
CMD ["run", "--dev"]
