// The cloud service's composition root: configuration, migrations, modules (the real part or its
// labelled STUB_* stand-in), the orchestrator's workers and every route; graceful shutdown.
import { fileURLToPath } from "node:url";
import { CONTRACTS_VERSION } from "@nexus/contracts";
import { registerA2a } from "./a2a/routes.js";
import { createAuthenticator } from "./auth/authenticate.js";
import { createFitVerifier } from "./auth/fit.js";
import { createJiraIdentity } from "./auth/identity.js";
import { buildModule, ConfigError, loadConfig, probeModule, StartupError } from "./config.js";
import { createContextReader } from "./context/index.js";
import { runMigrations } from "./db/migrate.js";
import { createPgDb } from "./db/pg.js";
import { buildPlacementRequest, createCarbonSource, decide, decideStub } from "./ecoroute/index.js";
import { FakeFleet } from "./fleet-client/fake.js";
import { createHttpFleetClient } from "./fleet-client/http.js";
import type { FleetClient } from "./fleet-client/types.js";
import { registerRunEvents } from "./http/run-events.js";
import { createServer, registerHealth } from "./http/server.js";
import { createJiraWriter, renderApprovalRequestAdf } from "./jira-writer/index.js";
import { createLedger, renderReceiptAdf, renderReceiptMarkdown } from "./ledger/index.js";
import { registerLifecycle } from "./lifecycle/routes.js";
import { TaskEvents } from "./orchestrator/events.js";
import { TokenLeases } from "./orchestrator/leases.js";
import { OrchestratorService } from "./orchestrator/service.js";
import type { Logger } from "./orchestrator/types.js";
import { registerPanel } from "./panel/routes.js";
import { attachSandbox } from "./panel/sandbox.js";
import { createPlanner } from "./planner/index.js";
import { evaluate } from "./policy/index.js";

const MIGRATIONS_DIR = fileURLToPath(new URL("../migrations", import.meta.url));

async function main(): Promise<void> {
  const config = loadConfig();
  const app = createServer({ logLevel: config.logLevel });
  const log: Logger = {
    info: (o, m) => app.log.info(o, m),
    warn: (o, m) => app.log.warn(o, m),
    error: (o, m) => app.log.error(o, m),
  };
  const db = createPgDb({ connectionString: config.databaseUrl, applicationName: "nexus-cloud" });
  let ready = false;
  registerHealth(app, {
    ping: async () => {
      await db.query("SELECT 1");
    },
    ready: () => ready,
  });

  const clock = () => new Date();
  const leases = new TokenLeases();
  const events = new TaskEvents();
  // The modules, from their own folders' factories. One that can't be built (or is still a
  // placeholder) stops the service here with its name, rather than failing in the middle of a run.
  const context = buildModule("context", () =>
    createContextReader({
      mode: config.stubs.context ? "fixture" : "jira",
      fixturesDir: config.fixturesDir,
    }),
  );
  const planner = buildModule("planner", () =>
    createPlanner({ llm: config.llm, db, limits: config.llmLimits }),
  );
  const carbon = buildModule("ecoroute carbon source", () =>
    createCarbonSource({
      mode: config.carbon.source,
      ...(config.carbon.apiKey ? { apiKey: config.carbon.apiKey } : {}),
    }),
  );
  const ledger = buildModule("ledger", () =>
    createLedger({
      db: config.stubs.ledger ? null : db,
      signingSeed: config.ledger.signingSeed,
      keyId: config.ledger.keyId,
    }),
  );
  const jira = buildModule("jira-writer", () =>
    createJiraWriter({ db, mode: config.testMode ? "local-sink" : "jira" }),
  );
  // The renderers are plain functions: one call with throwaway input finds a leftover placeholder.
  const sample = {} as Parameters<typeof renderReceiptAdf>[0];
  probeModule("ledger receipt renderer", () => renderReceiptAdf(sample));
  probeModule("ledger receipt renderer", () => renderReceiptMarkdown(sample));
  probeModule("jira-writer approval comment", () =>
    renderApprovalRequestAdf({
      summary: "startup check",
      planHash: "0".repeat(64),
      approvers: [],
      expiresAt: new Date(0).toISOString(),
    }),
  );

  const migrated = await runMigrations(db, {
    dir: MIGRATIONS_DIR,
    log: (message) => log.info({}, message),
  });
  log.info({ applied: migrated.applied.length }, "migrations done");

  // The fleet: the real C8 API, or the labelled in-process stub (STUB_FLEET=1).
  let fake: FakeFleet | null = null;
  let orchestrator: OrchestratorService | null = null;
  let fleet: FleetClient;
  if (config.stubs.fleet) {
    fake = new FakeFleet({
      emit: (event) => orchestrator?.ingestRunEvent(event),
    });
    fleet = fake;
    log.warn({}, "STUB_FLEET=1: runs go to the in-process stub fleet, not real nodes");
  } else {
    if (!config.fleet.serviceToken) throw new ConfigError("FLEET_SERVICE_TOKEN is required");
    fleet = createHttpFleetClient({
      baseUrl: config.fleet.url,
      serviceToken: config.fleet.serviceToken,
    });
  }

  const service = new OrchestratorService({
    db,
    fleet,
    context,
    planner,
    evaluate,
    decide: config.stubs.ecoroute ? decideStub : decide,
    buildPlacementRequest,
    carbon,
    ledger,
    jira,
    renderReceiptAdf: (r, opts) => renderReceiptAdf(r, opts),
    renderApprovalRequestAdf,
    leases,
    events,
    clock,
    log,
    callbackUrl: config.callbackUrl,
    workers: config.workers,
  });
  orchestrator = service;

  const fit = config.forge.appId
    ? createFitVerifier({ appId: config.forge.appId, jwksUrl: config.forge.jwksUrl })
    : null;
  const auth = createAuthenticator({
    testMode: config.testMode,
    testTokenSecret: config.testTokenSecret,
    fit,
    identity: createJiraIdentity(),
  });

  registerRunEvents(app, { secret: config.runEventsHmacSecret, orchestrator: service, clock });
  registerA2a(app, {
    auth,
    orchestrator: service,
    leases,
    events,
    publicUrl: config.publicUrl,
    version: CONTRACTS_VERSION,
    waitForContext: context.engine === "jira",
    renderReceiptMarkdown,
    log,
  });
  const sandboxDeps = { orchestrator: service, fleet, demoDir: config.demoDir, clock, log };
  registerPanel(app, {
    auth,
    orchestrator: service,
    fleet,
    ledger,
    jira,
    leases,
    drain: (siteId) => service.engine.drain(siteId),
    testMode: config.testMode,
    demoDir: config.demoDir,
    clock,
    log,
  });
  registerLifecycle(app, {
    auth,
    orchestrator: service,
    ledger,
    jira,
    fleet,
    afterInstall: async (siteId) => {
      await attachSandbox(sandboxDeps, siteId, "nexus");
    },
    log,
  });

  await app.listen({ host: config.host, port: config.port });
  service.startWorkers();
  ready = true;
  log.info(
    {
      env: config.env,
      testMode: config.testMode,
      context: context.engine,
      planner: planner.engine,
      fleet: fleet.engine,
      ecoroute: config.stubs.ecoroute ? "stub" : "ecoroute",
      ledger: config.stubs.ledger ? "memory" : "postgres",
      jira: jira.mode,
      carbon: carbon.name,
    },
    "NEXUS cloud is up",
  );

  let stopping = false;
  const stop = async (signal: string) => {
    if (stopping) return;
    stopping = true;
    ready = false;
    log.info({ signal }, "shutting down");
    const force = setTimeout(() => process.exit(1), 15_000);
    force.unref();
    try {
      await app.close();
      await service.stopWorkers();
      fake?.shutdown();
      await db.close();
    } finally {
      clearTimeout(force);
      process.exit(0);
    }
  };
  process.on("SIGTERM", () => void stop("SIGTERM"));
  process.on("SIGINT", () => void stop("SIGINT"));
}

main().catch((err: unknown) => {
  // Configuration and startup errors name the setting or module, never a value.
  const message =
    err instanceof ConfigError || err instanceof StartupError
      ? err.message
      : err instanceof Error
        ? err.name
        : "startup failed";
  process.stderr.write(`NEXUS cloud failed to start: ${message}\n`);
  process.exit(1);
});
