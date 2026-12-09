# Build interfaces: who owns what, and how the parts meet

Working agreement for the parallel build (stage 2 of `docs/implementation-plan.md`). The contracts in
`packages/contracts` are the source of truth; this page only settles what they leave open.

## Ownership

| Part | Owns (may create and edit) |
|---|---|
| Cloud spine | `apps/remote/src/{main.ts,config.ts,http,auth,a2a,orchestrator,panel,fleet-client,lifecycle}/**`, `apps/remote/migrations/0001_core.sql` and `0005`–`0009`, `apps/remote/test/{unit,contract,integration}/spine/**`, `apps/remote/Dockerfile`, `deploy/compose/cloud.yml`, `packages/contracts/openapi/c2-panel.yaml` |
| Cloud modules | `apps/remote/src/{context,planner,policy,ecoroute,ledger,jira-writer}/**`, migrations `0002_atlassian_outbox.sql`, `0003_ledger.sql`, `0004_core_model_usage.sql`, `apps/remote/test/{unit,integration}/<module>/**`, `demo/golden/**`, `demo/pack.json`, `demo/carbon/**` |
| Fleet | `services/fleet/**`, `deploy/compose/fleet.yml`, `deploy/fleet/**`, `packages/contracts/openapi/{c8-fleet.yaml,c9-node.yaml}` |
| Node agent | `node-agent/**`, `demo/services/**`, `deploy/compose/nodes.yml`, `deploy/onprem/**` |
| Forge app | `apps/forge/**` |
| Integration (lead) | everything else: root files, `scripts/`, `packages/contracts/**` (other than the OpenAPI files above), `apps/remote/src/{ports.ts,db}/**`, `apps/remote/test/helpers/**`, `demo/harness/**`, `README.md`, `setup.md`, `docs/**` |

Contracts are frozen for this stage. A part that needs a contract change works around it locally
and lists the change in its report. Nobody runs `npm install` (report new packages instead); the
installed set is fastify, jose, pg, @anthropic-ai/sdk, @sinclair/typebox, the @forge packages, react,
vitest, tsx and biome. Go modules keep to the standard library plus `github.com/jackc/pgx/v5`
(fleet) and `gopkg.in/yaml.v3` (agent allowlist). Never print `.env` values.

## Cloud seams (spine and modules)

- `apps/remote/src/ports.ts` and the factory signatures already in each module's `index.ts`
  (`createContextReader`, `createPlanner`, `evaluate`/`POLICY_VERSION`, `decide`, `decideStub`,
  `buildPlacementRequest`, `createCarbonSource`, `createLedger`, `renderReceiptAdf`,
  `renderReceiptMarkdown`, `createJiraWriter`, `renderApprovalRequestAdf`). The modules keep these
  names and parameters (they may add optional fields and extra exports). The spine tests against its
  own fakes of the ports, never the real modules, so the two can be built at the same time.
- Database: `createPgDb` (`src/db/pg.ts`, timestamptz → ISO string, int8 → number),
  `runMigrations` (`src/db/migrate.ts`, one transaction, advisory lock, append-only by checksum), and
  `openTestDb({ files })` in `test/helpers/db.ts`, which applies only the listed migrations.
  Integration tests: `set -a; eval "$(scripts/test-db.sh <db>)"; set +a` then
  `npx vitest run --project integration <path>`. Databases: spine `nexus_test_spine`, modules
  `nexus_test_modules`, fleet `nexus_test_fleet`, end to end `nexus_test_e2e`.
- The ledger blocks UPDATE and DELETE on receipts except through `deleteSite`; TRUNCATE stays
  possible for the table owner (the test helper uses it).

## Demo data

- `demo/golden/DEMO-n/` (n = 1…8), per design.md "Goldens": `issue.json` (what Jira sends: invocation,
  key, summary, description, requester and approver roles), `context.json` (`WorkContext`),
  `nodes.json`, `carbon.json` (pinned `CarbonSnapshot`) and `expected.json` (planner kind, action,
  policy verdict and rule, placement mode and region, A2A end state, receipt outcome). DEMO-8: the
  named approver rejects a production deploy with a reason; the receipt says `rejected`.
- `demo/pack.json` (C13): `{ "version": 1, "settings": SiteSettings }` with `services: []` and the
  literal account ID `{{approver}}` wherever the demo's named approver belongs. `POST
  /panel/v1/demo/attach` substitutes the request's `approverAccountId`, fills `services` from
  `demo/services/catalog.json` and validates the result as `SiteSettings`.
- `demo/services/catalog.json`: `CatalogEntry[]` for checkout (node runtime; 2.2, 2.3, 2.4),
  payments (python; 1.8) and regression (suite, shell; 4.2). Artifacts are deterministic tarballs
  (fixed mtimes and owners, `gzip -n`) served by the compose service `artifacts` at
  `http://artifacts:8090/<file>`, each with its real `sha256`. Services read `PORT` (default 8080),
  `NODE_NAME` and `REGION`; checkout 2.4 answers 500 on `/healthz` from 10 s after start; the suite
  burns CPU for `SUITE_SECONDS` (default 150) and exits 0.
- Sandbox nodes (compose, development only): `eu-1-a` (staging) and `eu-1-b` (production) in
  region `eu-1` (grid zone `DE`), `in-1-a` (staging) in region `in-1` (grid zone `IN-SO`). Each
  serves one environment (D28). The fleet describes them (environments, power, cost) in
  `deploy/fleet/sandbox.json`; a node takes its environments from there when it enrols.
- Carbon in the running stack: the replay source anchors its profile to the current hour, labelled
  `replay`, so DEMO-2's greenest window is always at least two hours ahead and DEMO-3 (urgent) always
  runs now. Placement must not flip on small live load differences: load is a bucketed, last
  tie-breaker.

## Cloud and fleet (C8)

- The fleet listens on `FLEET_HTTP_ADDR` (default `:8081`, C8, bearer `FLEET_SERVICE_TOKEN`, constant
  time compare) and `FLEET_NODE_ADDR` (default `:8443`, C9, TLS). It reads `FLEET_DATABASE_URL`.
- Run events: `POST NEXUS_CALLBACK_URL` with `X-Nexus-Timestamp` (Unix seconds) and
  `X-Nexus-Signature: sha256=<hex HMAC-SHA256(RUN_EVENTS_HMAC_SECRET, "<timestamp>.<body>")>`,
  exactly as `hmacSignature` in `packages/contracts/src/crypto.ts`. The cloud rejects a skew over
  300 s and dedupes by `(runId, seq)`.
- `STUB_FLEET=1` runs the spine's in-process fake fleet (labelled `stub`), which follows the same
  expansion table; with `STUB_FLEET=0` the cloud calls the real fleet.

## Fleet and node (C9)

- CA: `FLEET_CA_CERT_FILE` and `FLEET_CA_KEY_FILE`; when they are missing and `FLEET_ENV=development`
  the fleet generates them under `FLEET_DATA_DIR` (key mode 0600); in production it refuses to start.
  The fleet writes `sha256:<hex of the CA's SPKI DER>` to `FLEET_DATA_DIR/public/ca-fingerprint`.
  Compose shares that `public` folder with the nodes through the named volume `fleet-public`: the
  fleet mounts it at `FLEET_DATA_DIR/public` and re-publishes into it at every start, the nodes
  mount it read-only at `/run/nexus-fleet-public`. A node reads `NEXUS_CA_FINGERPRINT` or
  `NEXUS_CA_FINGERPRINT_FILE` and refuses to enrol when the server's CA does not match.
- The node API server certificate is signed by that CA, with SANs `fleet` and `localhost`.
- Development bootstrap: with `FLEET_ENV=development` and `FLEET_BOOTSTRAP_TOKEN` set, a node may
  enrol with that token if its `name` is listed in `deploy/fleet/sandbox.json`; it becomes a sandbox
  node (`kind: sandbox`, `siteId: null`) with that file's region, zone, environments, power and cost.
  Site tokens from `POST /sites/{siteId}/enrolment-tokens` are one-time, hashed at rest, and expire.
- Node agent settings: `NEXUS_FLEET_URL` (e.g. `https://fleet:8443`), `NEXUS_ENROL_TOKEN`,
  `NEXUS_NODE_NAME`, `NEXUS_STATE_DIR` (keys, certificate, replay store, event spool),
  `NEXUS_ALLOWLIST` (default `/etc/nexus/allow.yaml`), `--dev` for the supervised manager.
