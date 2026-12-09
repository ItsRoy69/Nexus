# NEXUS implementation plan (initial engineering build)

Written before the code, and kept current. design.md stays the architecture of record. Everything here that changes design.md is listed under **Decisions taken in this build**, so the team can accept each one or reverse it.

## 1. What existed before this build

| Item | State |
|---|---|
| plan.md, design.md, build.md, edge-cases.md, setup.md, contribution.md, agent.md, workflow.md | Present and unchanged. design.md is the spec; the rest are team process |
| NEXUS-handbook.pdf | Present; generated from the md files |
| Code, git repo, Atlassian's `explore-forge-remote-agent` starter | **None present.** The starter is not in the workspace, so it was not merged (see D25) |
| Toolchain on this machine | Node 22.23, npm 10.9, Docker 29 with Compose v5, Postgres.app 15 (not used). No Go, no Forge CLI, no pnpm |

## 2. What this build adds

| Deployable | Folder | Language | Status after this build |
|---|---|---|---|
| Shared contracts | `packages/contracts` | TypeBox → JSON Schema → generated Go; OpenAPI for C2, C8, C9 | Built, with drift checks and canonical-JSON test vectors shared by TS and Go |
| Cloud service | `apps/remote` | TypeScript, Node 24, Fastify, pg | A2A server (C1), orchestrator, planner (C5), policy and approvals (C6), EcoRoute (C7), ledger (C10), Jira writer (C11), panel API (C2), lifecycle (C3), run-event webhook |
| Fleet service | `services/fleet` | Go | C8 API, C9 node protocol over mTLS, enrolment CA, deterministic expansion, signed jobs, locks, queues, HMAC webhooks |
| Node agent | `node-agent` | Go | Enrolment, long-poll over mTLS, signature, node ID, expiry, replay and allowlist checks, runtime adapters, health checks, traffic switch, event resend |
| Forge app | `apps/forge` | TypeScript, UI Kit | Agent connector, issue panel, Deployments page, Settings and onboarding, triggers |
| Demo | `demo/` | Node, Python, shell | C14 services in three runtimes, C13 pack, C15 goldens, end-to-end harness |
| Local stack | `docker-compose.yml` | | Postgres, cloud, fleet, two regions of node agents |
| Customer-managed install | `deploy/` | Shell | Bootstrap installer, environment checks, node enrolment, upgrade, uninstall |

## 3. Decisions taken in this build

D1 to D15 are in design.md. These continue the numbering.

| # | Decision | Why | Changes |
|---|---|---|---|
| D16 | **The orchestrator drives runs step by step.** The fleet executes one dispatched step at a time and reports a `ToolResult`. The orchestrator alone decides what happens next: continue, retry with bounded backoff, re-place, ask, escalate, roll back, or stop | The fleet reports facts; business outcomes belong to the task's owner. Retries, uncertainty and rollback become testable, pure decisions | C8 gains `POST /runs/{runId}/dispatch` and `POST /runs/{runId}/close`. Run events carry `step.result` with a `ToolResult`. The fleet no longer ends a run `rolled_back` by itself |
| D17 | **Compensation steps are part of the expansion,** so `planHash` covers the rollback too | An approval must cover everything that can run, including the undo | `Step.phase` is `forward` or `compensate`; `Step.compensates` names the forward step |
| D18 | **Node runtime adapters.** Process managers: `systemd` (default on Linux, long-running services), `cron` (scheduled workloads only), `container` (Docker), and `supervised` (development only; refused unless the agent runs with `--dev`). Runtime profiles: node, node with PM2, Python with Uvicorn or Gunicorn, Java, Go or any binary, container. `auto` detects the runtime from the artifact | Workloads are not all Node.js. systemd supervises daemons, cron only schedules, and PM2 or Uvicorn run under systemd | The service catalog gains `kind`, `runtime` and `artifacts`. Commands come from the node's local profiles and the admin's catalog, never from a ticket or the model |
| D19 | **Traffic switches on each node's local proxy:** `embedded` (the agent's reverse proxy, for development and small installs) or `caddy` (its admin API on localhost). Service ports are reachable only on the private network; the agent opens no inbound port | Settles E7.1 with the private-network option | C9 documents the traffic adapters |
| D20 | **The approval engine is ordered rules inside the pure `evaluate()`,** after mandatory guardrails that no rule, urgency or model output can bypass: unsupported, allowlist, environment, freeze, residency, security | Configurable approvals without weakening the freeze or the allowlist | `SiteSettings.approvalPolicies`. Any one listed approver decides (E5.2). Plans expire after 24 hours (E1.5). One action per plan; two actions get a question asking to split the work item (E4.4) |
| D21 | **Receipts are also signed** with the ledger's Ed25519 key, over `hash`. Appends are serialised per site with a transaction-scoped advisory lock (E8.1) | Someone who could rewrite the whole chain still can't forge the signature | `Receipt.signature` |
| D22 | **New end states:** `canceled`, `failed`, `expired`. `rejected` is reachable from `awaiting_card`, `awaiting_panel` and `handed_off` | E1.1, E1.2, E1.3, E1.9 | The orchestrator state table |
| D23 | **Local implementations are labelled, and the unsafe ones can't reach production:** the service refuses to start in production with `NEXUS_TEST_MODE=1` (test tokens, the local Jira sink) or any `STUB_*` switch (the fixture context reader, the fake fleet, first-node placement, the in-memory ledger). The rule-based planner (used when no model key is set) and replayed carbon snapshots may run in production, because both are deterministic and safe, and are labelled there too | Everything runs and is tested with no credentials, and nothing claims a real integration | Every receipt and plan names its data sources, and says `replay`, `fixture` or `rule-planner` where one was used |
| D24 | **Two deployment modes:** managed (the team hosts the cloud and fleet) and customer-managed (the same containers on the customer's servers, their own Forge deployment pointed at their URL) | Regulated teams keep everything in their network | `deploy/` installer and setup.md |
| D25 | **The starter wasn't available,** so its folder names are kept and the A2A server is written directly to the A2A spec | The starter can still be merged later without moving anything | `apps/remote/src/a2a` |
| D26 | **A Postgres work queue drives the orchestrator** (`core.work`, claimed with `FOR UPDATE SKIP LOCKED`). Timers for hand-off, expiry, retries and scheduled starts are rows in it | A restart loses nothing, and several instances can share the work | |
| D27 | **Canonical JSON in Go accepts integers only.** Every object the fleet hashes or signs (actions, steps, chosen placement, jobs) carries no fractional numbers. Receipts, hashed only in TypeScript, may | RFC 8785 number formatting is the risky part to port; shared test vectors prove both sides agree | Contract rule in `packages/contracts/README.md` |
| D28 | **A node serves one environment.** Enrolment tokens name exactly one (contracts v1.2), the sandbox nodes are split (eu-1-a and in-1-a staging, eu-1-b production), and the cloud counts a node's running version as current only on a node that serves the action's one environment | A node's inventory (`NodeService`) and a job carry the site, service and version but no environment, so two environments on one node would share one instance: a staging deploy could switch production's traffic, and a production deploy was wrongly found "already done" from the staging instance (found by DEMO-7 in the end-to-end run) | `EnrolmentTokenRequest.environments` has `maxItems: 1`; `serviceSpec` takes the environment. The full fix (the environment in `Job` and `NodeService`, and per-environment instances on the node) is the next contract change |

## 4. Assumptions

- The A2A version and Jira's agent-connector details follow the research notes in `docs/a2a-notes.md`. Anything unconfirmed is marked there and kept behind one adapter, so a correction touches one file.
- The LLM provider is Anthropic Claude behind the `LlmClient` interface (build.md step 0.3 left it open). With no key, the rule-based planner runs and says so on the plan.
- Carbon data comes from a provider adapter; this build ships replayed snapshots only, labelled as replay. A live provider needs a key and a licence check (build.md step 0.3).
- The sandbox is one shared fleet. Each site gets its own process names and ports on it.

## 5. Build order

Each stage ends with its build, lint and tests passing.

1. Repo scaffold, contracts, generated schemas and Go structs, canonical-JSON vectors, migrations.
2. In parallel: the cloud spine (A2A, orchestrator, approvals, panel API, fleet client); the cloud modules (context, planner, policy, EcoRoute, ledger, Jira writer); the fleet and node agent; the Forge app.
3. Integration: Docker Compose stack; goldens DEMO-1 to DEMO-8 through the harness: success, scheduled, urgent, freeze, injection, rollback, named approver, rejection.
4. Docs: README, setup.md sections for local, managed and customer-managed installs, API reference, architecture and sequence diagrams.

## 6. Test strategy

| Layer | What | Where |
|---|---|---|
| Unit | Policy rules (a passing and a failing test each), planner validation, orchestrator transitions, the next-action decision, EcoRoute, canonical JSON, ledger chain | `apps/remote/test/unit`, Go `_test.go` |
| Contract | Every boundary validated against `packages/contracts` schemas; TS and Go agree on canonical JSON and plan hashes | `packages/contracts/test`, `services/fleet`, `apps/remote/test/contract` |
| Integration | Postgres persistence, work queue, event replay, duplicate events, receipt-chain concurrency | `apps/remote/test/integration` (needs the Compose Postgres) |
| Security | Bad signatures, wrong node, expired jobs, replays, allowlist violations, forged approvals, cross-site IDs, health-check URLs | Go and TS suites |
| Failure injection | Agent disconnect, partial deploy, step timeout, gateway or proxy failure, model outage | Go and TS suites, and harness switches |
| End to end | Goldens through the real stack | `demo/harness` |

Tests pin time and carbon data, and make no external network calls.
