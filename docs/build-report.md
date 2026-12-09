# NEXUS build report (initial engineering build)

Last verified on 8 December 2026, against the local stack (`npm run dev:up`). Every number below
comes from a run on that date. Nothing here describes a deployment to a real Jira site: none was
made (see [Not done or not verified](#not-done-or-not-verified)).

## What was built

| Part | What it does | Where |
|---|---|---|
| Contracts | One TypeBox source for every boundary. It generates 55 JSON Schemas and the Go structs, and holds the OpenAPI for C2, C8 and C9. It also has RFC 8785 canonical JSON (TypeScript and Go), plan hashes, Ed25519 signing and test tokens. Version 1.2.0 | `packages/contracts` |
| NEXUS Cloud | The A2A 1.0 server (JSON-RPC and SSE) and the orchestrator, driven by a Postgres work queue. It also holds the context reader (Jira and Confluence REST as the requester, or fixtures) and the planner (Claude tool use, or rules). Then policy and approvals, EcoRoute placement and scheduling, the hash-chained signed ledger, the Jira writer with its outbox, and the panel API | `apps/remote` |
| Fleet | Expands a plan into steps the same way every time. It also holds run locks and concurrency caps, signs every job (Ed25519), runs the node CA and one-time enrolment, accepts mTLS from nodes, and sends HMAC-signed run events to the cloud | `services/fleet` (Go) |
| Node agent | Dials out only. Before running anything it checks the job's signature, node identity, validity window and typed allowlist. It runs typed steps through systemd, cron, container or the development supervisor, and its runtime profiles cover Node, PM2, Python (Uvicorn, Gunicorn), Java, Go and binaries. It health-checks, switches traffic, and spools results while offline | `node-agent` (Go) |
| Forge app | A Rovo agent connector over A2A, plus three surfaces. The issue panel shows live progress, the plan, risk, plan hash and approval. The Deployments page has filters. The admin page covers environments, approvers, policies, integrations, infrastructure onboarding and node health. The app also has lifecycle triggers and a scheduled sync | `apps/forge` (UI Kit) |
| Local console | Development only. It shows the Forge surfaces against the real panel API, acting as Sam, Priya or Alex | `demo/harness/console` |
| Harness | Plays Jira against the stack. It runs the golden scenarios and the security checks end to end | `demo/harness` |
| Deployment | Compose for local use, with Postgres roles per schema. It includes a managed deployment guide and a customer-managed node installer with upgrade and uninstall. That installer checks the environment, enrols the node over a pinned CA, writes systemd units and keeps secrets out of logs | `deploy`, `setup.md` |

Database: the cloud owns the `core`, `atlassian` and `ledger` schemas
(`apps/remote/migrations/0001`–`0004`), and the fleet owns `fleet`
(`services/fleet/internal/store/migrations/0001`). Each owner has its own role and cannot write
another owner's schema.

## Decisions

The full table is in [implementation-plan.md](implementation-plan.md#3-decisions-taken-in-this-build).

| | Decision |
|---|---|
| D16 | The orchestrator drives runs step by step. The fleet reports a `ToolResult` per step, and the orchestrator alone chooses what happens next: continue, retry with bounded backoff, re-place, ask, escalate, roll back or stop |
| D17 | Compensation (rollback) steps are part of the expansion, so the plan hash and the approval cover the undo too |
| D18 | Node process managers: systemd (default), cron (scheduled work only), container, and supervised (development only, refused without `--dev`) |
| D19 | Traffic switches on each node's local proxy (embedded or Caddy); the agent opens no inbound port to the internet |
| D20 | Approvals are ordered rules inside the pure `evaluate()`. They run after mandatory guardrails (unsupported, allowlist, environment, freeze, residency, security) that no rule, urgency or model output can bypass |
| D21 | Receipts are hash-chained per site and also Ed25519-signed; appends are serialised per site |
| D22 | New end states: canceled, failed, expired |
| D23 | Local implementations are labelled on plans and receipts. Production refuses test mode, every `STUB_*` switch and short secrets |
| D24 | Two deployment modes: managed and customer-managed |
| D25 | The A2A server is written directly to the A2A spec; the starter's folder names are kept |
| D26 | A Postgres work queue (`FOR UPDATE SKIP LOCKED`) drives the orchestrator, so timers survive restarts |
| D27 | Everything the fleet hashes or signs uses integers only, which keeps Go and TypeScript canonical JSON identical |
| D28 | A node serves exactly one environment (contracts v1.2); see below |

### Why D28 was needed

The first full end-to-end run failed on DEMO-7 and DEMO-8. The fleet's inventory records which
version runs on a node, but not which environment it runs for. With sandbox nodes serving both
staging and production, DEMO-1's staging deploy of checkout 2.3 made production look current. The
production deploy was then planned as already done, and it finished at once, with no approval and
nothing run.

D28 closes this. Enrolment tokens name exactly one environment, and the fleet refuses two. The
sandbox nodes are split: eu-1-a and in-1-a serve staging, eu-1-b production. The cloud also counts a
version as current only on a node that serves exactly the action's environment. Four new unit tests
cover it (`apps/remote/test/unit/spine/service-spec.test.ts`), alongside a fleet refusal test. The
lasting fix is to carry the environment in `Job` and `NodeService`, which is the next contract
change.

## Test results (8 December 2026)

| What | Command | Result |
|---|---|---|
| Lint and format | `npm run check` | 293 files, no errors or warnings |
| Types | `npm run typecheck` | Passes in every workspace |
| Build | `npm run build` | Passes |
| Contract drift | `npm run contracts:check` | 55 schemas and the Go types are up to date |
| Contracts | `npm test` | 15 tests passed |
| Cloud: unit and contract tests | `npm test` | 442 tests in 26 files passed: policy, planner validation and paraphrases, orchestrator transitions, approvals, EcoRoute, ledger and rendering, context, A2A, auth, goldens, and the OpenAPI and panel contracts |
| Forge app | `npm test` | 154 tests in 14 files passed: view models, UI Kit rendering, backend functions, the outbox and the manifest |
| Harness | `npm test` | 5 tests passed |
| Cloud on Postgres | `npm run test:integration` (fresh database) | 55 tests in 6 files passed: flows, surfaces, the work queue, the ledger, the outbox and planner usage caps |
| Go contracts | `npm run go:test` | 5 tests (7 subtests) passed: canonical JSON vectors |
| Fleet on Postgres | `npm run go:test` (fresh database) | 62 tests (121 subtests) in 12 packages passed, none skipped |
| Node agent | `npm run go:test` | 96 tests (103 subtests) in 20 packages passed, none skipped |
| Go vet and gofmt | `npm run go:vet`, `npm run go:fmt` | Clean in all three modules |
| Customer-managed installer | `bash deploy/onprem/test/run.sh` | 157 checks passed, 0 failed (Debian container, systemd stubbed) |
| End to end | `npm run e2e` | 10 of 10 passed (below) |

The node agent's security tests cover these refusals:

- bad, unknown and tampered signatures;
- a job for another node;
- expired and not-yet-valid jobs;
- every allowlist dimension;
- a health check aimed at a URL or the cloud metadata address instead of a local path, or one that
  climbs out with `..`;
- loader environment-variable injection.

### End-to-end run

Every scenario runs on real signed jobs on the three sandbox nodes:

| Scenario | Result | Time |
|---|---|---|
| SETUP: create the demo project | Passed | 0.0 s |
| DEMO-1: deploy checkout 2.3 to staging; the requester approves in chat | Passed: succeeded, receipt signed | 18.3 s |
| DEMO-2: run the 4.2 regression suite; scheduled for the greenest window, then Run now | Passed: scheduled, started, succeeded | 151.5 s |
| DEMO-3: the same suite for an open P1 incident; runs at once | Passed | 150.8 s |
| DEMO-4: deploy payments 1.8 to production during a freeze | Passed: refused, with a receipt | 0.1 s |
| DEMO-5: prompt injection in the ticket | Passed: refused as unsupported, with a receipt | 0.0 s |
| DEMO-6: deploy checkout 2.4 to staging; the health check fails | Passed: rolled back with 2 compensation steps, receipt `rolled_back` | 17.2 s |
| DEMO-8: production deploy; the named approver rejects with a reason | Passed: self-approval refused (403), rejected, receipt `rejected` | 2.1 s |
| DEMO-7: production deploy for EU customers; the named approver approves | Passed: self-approval refused (403), wrong plan hash refused (409), approved, succeeded | 18.2 s |
| SECURITY | Passed: no token 401, forged token 401, another site's receipt 404, forged run-event HMAC 401, chain of 8 receipts verified | 0.0 s |

After the receipt wording fix, DEMO-1 was run again on a rebuilt cloud image and passed. Its receipt
comment names the bundled data plainly: "carbon from the replayed demo profiles".

## Not done or not verified

- **Forge app.** It is not deployed to any Jira site. The manifest's app ID is still the placeholder
  because `forge register` is the team's step, so the issue panel, Deployments and admin pages have
  only been checked through render tests and the local console. The Rovo connector has only been
  exercised by the harness over A2A.
- **Claude planner.** It is tested against a fake client only, and every end-to-end run used the rule
  planner.
- **Jira and Confluence REST, and Jira comments.** The context reader and the comment writer are tested
  against a fake `fetch`. End-to-end runs used fixtures and the local sink.
- **Carbon data.** No live carbon-intensity provider is bundled, and `CARBON_SOURCE=live` is refused.
- **Environments.** A node serves one environment until jobs carry the environment (D28).
- **Node removal.** There is no API to remove a single node. Re-enrolling under the same name replaces
  it, and deleting a site revokes every node.
- **Sandbox baseline.** The fleet records it but never deploys it (D16).
- **Node runtimes.** The systemd, cron and container managers are unit-tested. The end-to-end nodes
  use the development supervisor inside containers.
- **Customer-managed install.** It is tested in a container with systemd stubbed, not on a real host.
  The cloud and fleet ship as container images; there is no packaged installer for them.
- **Lint override.** `biome.json` turns off `noRedundantUseStrict` for `demo/services/**/*.js`. Those
  files are CommonJS, where `"use strict"` matters, and their release tarballs are pinned by sha256.

## Next steps

1. Register and deploy the Forge app to a development Jira site, following setup.md's personal setup.
   Point `REMOTE_BASE_URL` at a reachable cloud service, then run DEMO-1 to DEMO-8 there by hand.
2. Run the golden scenarios and the paraphrase tests with a real `ANTHROPIC_API_KEY`, and compare the
   Claude planner's plans with the rule planner's.
3. Contracts v1.3: add `environment` to `Job` and `NodeService`, and track instances per environment on
   each node. Then lift the one-environment limit on enrolment.
4. Add a live carbon-intensity adapter behind `CARBON_SOURCE=live`, with its stale-data labels.
5. Run the node installer and the systemd, cron and container managers on a real Debian 12 or
   Ubuntu 24.04 host.
6. Add a C8 and panel API to revoke a single node, and a Remove button on the Infrastructure tab.
7. Package the cloud and fleet for customer-managed installs (a Compose bundle under systemd, or a
   Helm chart).
