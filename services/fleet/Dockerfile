# syntax=docker/dockerfile:1.7
# NEXUS fleet service (C8 API on :8081, C9 node API over TLS on :8443).
# Build context is the repository root:  docker build -f services/fleet/Dockerfile -t nexus-fleet .
FROM golang:1.27-bookworm AS build
WORKDIR /src
ENV GOWORK=off CGO_ENABLED=0
COPY packages/contracts/go/ packages/contracts/go/
COPY services/fleet/go.mod services/fleet/go.sum services/fleet/
RUN cd services/fleet && go mod download && go mod verify
COPY services/fleet/ services/fleet/
RUN cd services/fleet \
 && go build -mod=readonly -trimpath -ldflags="-s -w" -o /out/nexus-fleet ./cmd/nexus-fleet \
 && mkdir -p /out/data/public

# Runtime: no shell, no package manager, non-root. The data directory (CA key, published
# fingerprint) belongs to the runtime user so a fresh named volume inherits that owner.
FROM scratch
COPY --from=build /etc/ssl/certs/ca-certificates.crt /etc/ssl/certs/ca-certificates.crt
COPY --from=build /out/nexus-fleet /nexus-fleet
COPY --from=build --chown=65532:65532 /out/data /var/lib/nexus-fleet
USER 65532:65532
ENV FLEET_DATA_DIR=/var/lib/nexus-fleet
EXPOSE 8081 8443
HEALTHCHECK --interval=10s --timeout=4s --retries=6 CMD ["/nexus-fleet", "healthcheck"]
ENTRYPOINT ["/nexus-fleet"]
