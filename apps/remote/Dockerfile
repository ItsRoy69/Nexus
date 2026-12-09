# syntax=docker/dockerfile:1.7
# NEXUS cloud service (apps/remote): A2A, panel API, lifecycle, run-event webhook, orchestrator.
# Build context is the repository root:  docker build -f apps/remote/Dockerfile -t nexus-cloud .
# Only named paths are copied, so .env, .session/ and host node_modules never enter the image.
ARG NODE_IMAGE=node:24-bookworm-slim

# ── build: install with dev dependencies, compile the contracts, then the service ─────────────
FROM ${NODE_IMAGE} AS build
WORKDIR /app
ENV npm_config_audit=false npm_config_fund=false npm_config_update_notifier=false
# Every workspace manifest is needed for `npm ci` to match the lock file; only two are installed.
COPY package.json package-lock.json tsconfig.base.json ./
COPY packages/contracts/package.json packages/contracts/
COPY apps/remote/package.json apps/remote/
COPY apps/forge/package.json apps/forge/
COPY demo/harness/package.json demo/harness/
RUN npx -y npm@11 ci --ignore-scripts \
      --workspace packages/contracts --workspace apps/remote --include-workspace-root
COPY packages/contracts/tsconfig.json packages/contracts/
COPY packages/contracts/src/ packages/contracts/src/
COPY packages/contracts/schemas/ packages/contracts/schemas/
COPY apps/remote/tsconfig.json apps/remote/tsconfig.build.json apps/remote/
COPY apps/remote/src/ apps/remote/src/
RUN npm run build -w @nexus/contracts && npm run build -w rovo-agent-connector-remote-backend

# ── deps: production dependencies only ──────────────────────────────────────────────────────
FROM ${NODE_IMAGE} AS deps
WORKDIR /app
ENV npm_config_audit=false npm_config_fund=false npm_config_update_notifier=false
COPY package.json package-lock.json ./
COPY packages/contracts/package.json packages/contracts/
COPY apps/remote/package.json apps/remote/
COPY apps/forge/package.json apps/forge/
COPY demo/harness/package.json demo/harness/
RUN npx -y npm@11 ci --ignore-scripts --omit=dev \
      --workspace packages/contracts --workspace apps/remote \
 && mkdir -p packages/contracts/node_modules apps/remote/node_modules

# ── runtime: compiled code, production dependencies, migrations and the demo data; non-root ──
FROM ${NODE_IMAGE} AS runtime
ENV NODE_ENV=production \
    NEXUS_HOST=0.0.0.0 \
    NEXUS_CLOUD_PORT=8080 \
    NEXUS_DEMO_DIR=/app/demo
WORKDIR /app
COPY --from=deps /app/package.json ./
COPY --from=deps /app/node_modules/ node_modules/
COPY --from=deps /app/packages/contracts/package.json packages/contracts/
COPY --from=deps /app/packages/contracts/node_modules/ packages/contracts/node_modules/
COPY --from=build /app/packages/contracts/dist/ packages/contracts/dist/
COPY --from=build /app/packages/contracts/schemas/ packages/contracts/schemas/
COPY --from=deps /app/apps/remote/package.json apps/remote/
COPY --from=deps /app/apps/remote/node_modules/ apps/remote/node_modules/
COPY --from=build /app/apps/remote/dist/ apps/remote/dist/
COPY apps/remote/migrations/ apps/remote/migrations/
# The demo data the service reads (pack, catalog, golden fixtures, pinned carbon); not the harness.
COPY demo/pack.json demo/
COPY demo/services/ demo/services/
COPY demo/golden/ demo/golden/
COPY demo/carbon/ demo/carbon/
# Files stay owned by root and read-only to the service user.
USER node
EXPOSE 8080
HEALTHCHECK --interval=10s --timeout=4s --start-period=30s --retries=6 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:'+(process.env.NEXUS_CLOUD_PORT||8080)+'/healthz',{signal:AbortSignal.timeout(3000)}).then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"]
CMD ["node", "apps/remote/dist/main.js"]
