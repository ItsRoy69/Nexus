# NEXUS design

How NEXUS works, the contracts between its parts, and why it is built this way.

- **Status:** contracts v1 frozen on Dec 6, 2026 at 18:00 IST.
- **Source of truth for exact shapes:** `packages/contracts` once it is scaffolded. Until then, the [build contracts](https://claude.ai/artifact/3osKv8RKNAdCoNgPPUzUt2) are. If this file and the contracts disagree, the contracts win, and this file gets fixed.
- **Scope** (P0, P1 and out of scope) lives in [plan.md](plan.md#scope).

## What NEXUS is

An agent your team assigns deploy work to in Jira. It reads the work item's context, plans the change, gets the right approval, runs it on your servers and leaves a receipt on the ticket.

It is for software teams of about 5 to 50 engineers who run services on their own VMs, track infra requests in Jira and have no platform team. The decision depends on context only Jira holds (deadlines, priorities, incidents, approvers), and the proof lands where the change was requested.

### The loop

| Step | What happens | Where the user sees it |
|---|---|---|
| 1. Start | Someone assigns a work item to NEXUS, @mentions it, moves it to Ready to deploy, or asks in Rovo chat | Jira's agent panel |
| 2. Read | NEXUS reads the work item, its links, incidents, freeze and runbook pages, and goals, as the invoking user | A `context` artifact listing every source |
| 3. Plan | The model proposes typed actions. EcoRoute picks where and when. The policy engine decides allow, needs approval or deny. | A `plan` artifact with steps, reasons and estimates |
| 4. Approve | The requester approves on the card, or a named approver approves in the NEXUS issue panel | Approval card or issue panel |
| 5. Run | The fleet sends signed jobs to node agents: deploy, health checks, traffic switch, rollback if needed | One status line per step |
| 6. Prove | A hash-chained receipt is saved and posted as a comment, shown on the Deployments page and sent to the Teamwork Graph | Receipt comment, issue panel, Deployments page, Rovo |

## Architecture

Three tiers. Everything a judge clicks runs on Atlassian. The NEXUS cloud decides and keeps the records. Node agents on the servers do the work.

```mermaid
flowchart LR
  subgraph ATL["Atlassian"]
    JIRA["Jira<br/>agent panel and Rovo chat"]
    FORGE["NEXUS Forge app<br/>issue panel, Deployments page, settings,<br/>triggers, Forge SQL, graph connector"]
    REST["Jira and Confluence REST"]
    TWG["Teamwork Graph"]
  end
  subgraph CLOUD["NEXUS cloud: apps/remote"]
    A2A["A2A server C1"]
    ORCH["Orchestrator"]
    CTX["Context reader C4"]
    PLN["Planner C5"]
    POL["Policy engine C6"]
    ECO["EcoRoute C7"]
    LED["Ledger C10"]
    OUT["Jira writer and outbox C11"]
    PANEL["Panel API C2 and lifecycle C3"]
    PG[("Postgres<br/>core, atlassian, fleet, ledger")]
  end
  subgraph FLEETSVC["services/fleet"]
    FAPI["Fleet API C8"]
  end
  subgraph NODES["Sandbox fleet or your servers"]
    NA["Node agents C9"]
    GW["Gateway node, Caddy"]
    APPS["Demo services C14"]
  end
  LLM["LLM API"]
  CARBON["Grid carbon data"]

  JIRA -->|"A2A JSON-RPC and SSE"| A2A
  FORGE -->|"Forge Remote"| PANEL
  A2A --> ORCH
  PANEL --> ORCH
  ORCH --> CTX
  CTX -->|"as the user"| REST
  ORCH --> PLN
  PLN --> LLM
  ORCH --> POL
  ORCH --> ECO
  ECO --> CARBON
  ORCH --> LED
  ORCH --> OUT
  OUT -->|"as the app"| REST
  ORCH --> PG
  ORCH -->|"expand and run"| FAPI
  FAPI -->|"signed run events"| ORCH
  NA -->|"dial out over mTLS"| FAPI
  NA --> APPS
  GW --> APPS
  FORGE -->|"receipts feed"| TWG
```

### Deployables

| Deployable | Folder | Language | Owner | Runs on |
|---|---|---|---|---|
| Forge app | `apps/forge` | TypeScript, UI Kit | M1; M4 adds the graph connector | Forge |
| Cloud service | `apps/remote` | TypeScript, Node 24 | M2; M1 and M4 add modules | Container host, stable HTTPS URL |
| Fleet service | `services/fleet` | Go | M3 | Container host, same region as the cloud service |
| Node agent | `node-agent` | Go | M3 | Each sandbox VM and enrolled server |
| Demo services | `demo/services` | Small HTTP apps | M5 | Containers on the nodes |
| Shared contracts | `packages/contracts` | TS types, JSON Schema, OpenAPI; Go structs generated | M2 merges; providers and consumers approve | Built into all of the above |

### Repository layout

Planned. We grow Atlassian's `explore-forge-remote-agent` starter rather than start fresh: it is Apache-2.0, so its licence and notices stay, and its folder names stay so its scripts keep working.

```text
.
├── apps/
│   ├── forge/                  Forge app: manifest, UI Kit surfaces, triggers (M1); graph connector (M4)
│   ├── remote/                 NEXUS cloud service (M2)
│   │   └── src/
│   │       ├── a2a/            C1 A2A server (M2)
│   │       ├── orchestrator/   task states (M2)
│   │       ├── planner/        C5 (M2)
│   │       ├── policy/         C6 (M2)
│   │       ├── panel/          C2 agent endpoints, C3 lifecycle (M2)
│   │       ├── context/        C4 context reader (M1)
│   │       ├── jira-writer/    C11 Jira writer and outbox (M1)
│   │       ├── ecoroute/       C7 (M4)
│   │       └── ledger/         C10 and the C2 ledger endpoints (M4)
│   └── scenarios/              the starter's simulator scenarios, kept until the orchestrator replaces them
├── services/fleet/             C8 fleet service, Go (M3)
├── node-agent/                 C9 node agent, Go (M3)
├── demo/
│   ├── services/               C14 demo images (M5)
│   ├── pack.json               C13 demo pack (M5)
│   ├── golden/DEMO-n/          C15 golden scenarios (M5)
│   └── harness/                C15 end-to-end harness (M5)
├── packages/contracts/         shared types, schemas and OpenAPI (M2 merges)
├── scripts/                    the starter's session, tunnel, registration and SecretSpec wrappers (M1)
├── test/                       the starter's shell contract tests
├── docs/                       the starter's documentation
├── secretspec.toml             the local values each developer sets
└── plan.md, design.md, setup.md, contribution.md, agent.md
```

## Contracts

Fifteen contracts join six deployables. Each has one provider, who writes its spec, ships its stub first and approves any change. How contracts change is in [contribution.md](contribution.md#contract-changes).

| ID | Contract | Kind | Provider | Consumers |
|---|---|---|---|---|
| C1 | Agent protocol: tasks, status, artifacts, approval card | A2A JSON-RPC over HTTPS, SSE streaming | M2 | Jira agent panel; M5 harness |
| C2 | Panel API: issue state, approvals, settings, receipts, outbox | HTTPS JSON through Forge Remote, OpenAPI | M2, M4 and M1, by endpoint | M1 Forge UI and triggers; M5 harness |
| C3 | App lifecycle: installed, upgraded, uninstalling | Forge triggers to a remote endpoint | M2 | M1 wires it in the manifest |
| C4 | Context reader: work item in, WorkContext out | TypeScript module | M1 | M2 orchestrator |
| C5 | Planner: request in, typed actions or a question out | TypeScript module | M2 | M2 orchestrator; M5 goldens |
| C6 | Policy: plan in, allow, needs approval or deny out | TypeScript module | M2 | M2 orchestrator; M5 goldens |
| C7 | EcoRoute: jobs and nodes in, where and when out | TypeScript module | M4 | M2 orchestrator; M5 goldens |
| C8 | Fleet API: nodes, runs, run events | HTTPS JSON and HMAC-signed webhooks, OpenAPI | M3 | M2 |
| C9 | Node protocol: enrol, jobs, events, heartbeat | HTTPS with mTLS, Ed25519-signed jobs | M3 | Node agent (M3) |
| C10 | Ledger: receipts, history, roll-ups, feed | TypeScript module | M4 | M2; M1 and C12 through C2 |
| C11 | Jira writer: comments through an outbox | TypeScript module and two endpoints | M1 | M2 |
| C12 | Teamwork Graph records: deployments and test runs | Forge `graph:connector` | M4 | Rovo, Atlassian Search |
| C13 | Demo pack: what Create demo project makes | JSON file | M5 | M1 setup flow; M2 demo settings |
| C14 | Demo service images | Container images | M5 | M3 fleet and nodes |
| C15 | Golden scenarios and E2E harness | Fixtures and a CLI | M5 | Everyone, in CI |

### Building against stubs

Everyone builds against the frozen contracts and a stub of each neighbour, so nobody waits for anybody. Real parts replace stubs one pair at a time until the Dec 10 gate runs DEMO-1 on the shared site with no stubs.

| Provider | Stub, live by Dec 7 | Lets these build |
|---|---|---|
| M1 | Fixture `readContext()` that serves M5's golden contexts | M2 orchestrator and planner |
| M2 | Mock panel API generated from the OpenAPI examples | M1 issue panel and settings page |
| M3 | Fake fleet on the same C8 API that replays scripted runs: success, rollback, failure, slow | M2 run handling; M1 panel progress |
| M4 | Fixed `decide()` (first allowed node, start now) and an in-memory ledger | M2 plan and receipt steps |
| M5 | checkout 2.2, 2.3 and 2.4 images | M3 deploy, health check and rollback |

Each stub has its own switch, so one real part can replace one stub at a time: `STUB_CONTEXT=1`, `STUB_FLEET=1`, `STUB_ECOROUTE=1`, `STUB_LEDGER=1`.

## Shared conventions

Every contract follows these rules, so a field means the same thing in every part.

| Topic | Rule |
|---|---|
| IDs | ULIDs with a type prefix: `tsk_` task, `ctx_` context, `pln_` plan, `apr_` approval, `run_` run, `job_` job, `nod_` node, `rcp_` receipt. Jira keeps its own: `issueKey`, `accountId`. |
| Site | `siteId` is one per installation, read from the verified Forge token on every call and never taken from a request body. Every row and every log line carries it. |
| Time | ISO 8601 in UTC (`2026-12-08T20:30:00Z`); durations in seconds. A due date means the end of that day in the site's time zone from settings. |
| Units | Money is `{amount, currency: "USD"}`. Carbon in gCO2e, grid intensity in gCO2e per kWh, energy in kWh. Field names carry the unit: `est_gCO2e`, `intensity_gPerKWh`. |
| Errors | HTTP status plus `{"error": {code, message, retryable, details}}`. Modules throw `NexusError` with the same codes. |
| Idempotency | Every create takes a caller-made ID or an `Idempotency-Key` header, and a repeat returns the first result. Events arrive at least once; consumers drop repeats by `(runId, seq)`. |
| Paging | `limit` (default 50, at most 200) and `cursor` in; `{items, nextCursor}` out, `nextCursor` null on the last page. |
| Auth, Jira to cloud | The Forge Invocation Token, verified against Atlassian's JWKS, plus the `x-forge-oauth-user` and `x-forge-oauth-system` tokens. Tokens live for 4 hours, are used only within the request that brought them, and are never stored. |
| Auth, cloud and fleet | A bearer service token each way. Run events are signed `X-Nexus-Signature: sha256=<HMAC of the body>` with `X-Nexus-Timestamp`, rejected if more than 5 minutes old. |
| Auth, fleet and nodes | mTLS with a client certificate issued at enrolment. Every job is signed with the fleet's Ed25519 key and checked by the node before it runs. |
| Ticket text | Summaries, descriptions, comments and page bodies are untrusted data: passed to the model only inside a marked data block, never run, never logged. |
| Tracing and logs | `X-Request-Id` on every hop; JSON logs with `siteId`, `taskId` and `runId`. Never log tokens, secrets or ticket text. |
| Versioning | HTTP paths start with `/v1`. `packages/contracts` uses semver and is tagged at each freeze. |
| Test mode | `NEXUS_TEST_MODE=1` lets local runs and the harness use test tokens instead of a Forge token. The service refuses to start with it set in production. |
| Secrets | Model key, HMAC secret, fleet signing key and carbon API key live in the host's secret store, never in the repo, a prompt or a log. |
| Words people see | Status lines and reasons are short full sentences. A reason that comes from a field or page links to it through a `SourceRef`. |

| Error code | HTTP |
|---|---|
| `INVALID` | 400 |
| `UNAUTHENTICATED` | 401 |
| `FORBIDDEN` | 403 |
| `POLICY_DENIED` | 403 |
| `NOT_FOUND` | 404 |
| `CONFLICT` | 409 |
| `RATE_LIMITED` | 429 |
| `UPSTREAM` | 502 |
| `UNAVAILABLE` | 503 |

## Core data shapes

The v1 types live in `packages/contracts/src/core.ts`. JSON Schemas are generated from them in CI, and the Go structs from the schemas, so the three never disagree. Every contract passes these types and nothing else.

| Type | What it is | Made by | Used by |
|---|---|---|---|
| `Request` | The task's request: issue key, untrusted text, invocation type, who and when | Orchestrator, from the C1 message | Planner, policy, ledger |
| `WorkContext` | Everything read about the work item, as the invoking user, with sources | Context reader (C4) | Planner, policy, EcoRoute |
| `Action` | One of three typed actions: `deploy`, `run_suite`, `rollback` | Planner (C5) | Policy, EcoRoute, fleet |
| `PlannerResult` | A plan, one clarifying question, or unsupported with a reason | Planner (C5) | Orchestrator, policy |
| `PolicyResult` | Verdict, approvers, whether the requester may approve, risk, reasons | Policy (C6) | Orchestrator, ledger |
| `NodeInfo` | A node: region, grid zone, environments, power, cost, what it runs | Fleet (C8) | EcoRoute |
| `PlacementRequest` / `PlacementDecision` | Jobs and constraints in; mode, chosen nodes and start time, ranked options, reasons out | EcoRoute (C7) | Orchestrator, fleet, ledger |
| `Step` | One expanded step: pull, start, health check, switch traffic, stop, run suite, rollback | Fleet `POST /expand` (C8) | Orchestrator, node agents |
| `Plan` | Actions, steps, placement, policy, and `planHash` | Orchestrator | Approvals, fleet, ledger |
| `Run` / `RunEvent` | A run's status, steps, checks and CPU usage; the ordered events that build it | Fleet (C8) | Orchestrator, ledger |
| `Approval` | A decision bound to a plan hash, by whom, via card, panel or auto | Orchestrator, from C1 or C2 | Ledger |
| `Receipt` | One per finished request, rejected ones included, hash-chained per site | Ledger (C10) | Jira writer, panel, feed, graph |
| `IssueState`, `SiteSettings` | What the issue panel shows; a site's settings and service catalog | Panel API (C2) | Forge UI |

The three things the planner may ask for:

```ts
export type Action =
  | { type: "deploy"; service: string; version: string; environment: Env;
      strategy: "canary" | "blue_green" }
  | { type: "run_suite"; suite: string; version: string; environment: Env }
  | { type: "rollback"; service: string; environment: Env; toVersion?: string };
```

- Health checks come from the runbook and are added by the fleet when it expands a plan; the start time comes from EcoRoute. Neither is a planner output.
- `planHash` is the sha256 of the RFC 8785 JSON of `{ actions, steps, chosen }`. It binds an approval to the exact plan: a changed action, step or placement changes the hash, and the earlier approval no longer counts.
- A receipt's `hash` is the sha256 of its RFC 8785 JSON without `hash`, and `prevHash` is the site's previous receipt's hash. Receipts are append-only; only an uninstall deletes them.
- A rejected request still gets a receipt, with no `run` and, when nothing was placed, no `placement`.

## One request end to end

DEMO-1, "Deploy checkout 2.3 to staging", crosses eleven contracts in 17 hops.

```mermaid
sequenceDiagram
  autonumber
  actor U as Requester
  participant J as Jira
  participant O as Orchestrator
  participant C as Context reader
  participant P as Planner and policy
  participant E as EcoRoute
  participant F as Fleet
  participant N as Node agents
  participant L as Ledger
  participant W as Jira writer

  U->>J: Assign DEMO-1 to NEXUS
  J->>O: C1 SendStreamingMessage with Forge, user and system tokens
  O-->>J: working, "Reading DEMO-1…"
  O->>C: C4 readContext()
  C->>J: Jira and Confluence REST, as the user
  C-->>O: WorkContext
  O->>P: C5 plan()
  P-->>O: deploy checkout 2.3 to staging, canary
  O->>F: C8 GET /nodes
  F-->>O: NodeInfo list
  O->>E: C7 decide()
  E-->>O: eu-1, now, with reasons
  O->>P: C6 evaluate()
  P-->>O: needs approval, requester may approve, low risk
  O->>F: C8 POST /expand
  F-->>O: steps, then the orchestrator computes planHash
  O-->>J: plan artifact and A2UI approval card, input required
  U->>J: Approve
  J->>O: C1 resume message becomes an Approval via card
  O->>F: C8 POST /runs
  F->>N: C9 one signed job per step
  N-->>F: step events
  F-->>O: C8 signed run events, then run_finished
  O-->>J: one status line per step
  O->>L: C10 saveReceipt()
  L-->>O: chained Receipt
  O->>W: C11 enqueueComment() then drainOutbox()
  W->>J: receipt comment, as the app
  O-->>J: completed, with the receipt artifact
```

After the task, the Forge scheduled trigger (every 5 minutes) calls C2 `GET /feed`, and `GET /outbox` when comments wait, to put new receipts into Forge SQL and the Teamwork Graph (C12).

The other demo paths leave this route at one hop:

- **Scheduled, DEMO-2.** EcoRoute returns `scheduled_greenest`, demo settings auto-approve test runs, and `POST /runs` carries `notBefore`. The task completes as "Scheduled for 02:00 IST on eu-1", and the receipt reaches the work item later through the outbox. Run now in the issue panel calls `POST /runs/{runId}/start-now`.
- **Urgent, DEMO-3.** The linked open P1 incident makes the job urgent, so EcoRoute returns `now_fastest` and the run starts at once.
- **Rejected, DEMO-4 and DEMO-5.** Policy returns deny, for the freeze or because no allowed action matches. The task ends as rejected with the rule and how to get unblocked, and a receipt with outcome `rejected` is still saved and posted.
- **Rollback, DEMO-6.** The canary fails its health check, the fleet switches traffic back and the run ends `rolled_back`. The task ends as failed, and the receipt says why.
- **Named approver, DEMO-7.** Residency limits placement to EU nodes, and policy names an approver who is not the requester. The task stays working ("Waiting for approval from Priya in the NEXUS panel"), a comment mentions the approver, and they approve in the issue panel through C2 `POST /approvals`. After 45 minutes without a decision, the task completes as "Plan ready, waiting for approval" and the run carries on outside it.
- **Clarify.** A missing fact, such as the version, sets input required with one question; the answer re-enters planning.
- **Cancel.** Cancel in Jira arrives as C1 `CancelTask`. The fleet stops the run and rolls back any half-done step (`POST /runs/{runId}/cancel`), then the task ends as canceled.

## Orchestrator states

Every task is a row in `core.tasks` holding one of 13 states. Each state maps to one Jira task state, and every transition is committed before its event is sent.

```mermaid
stateDiagram-v2
  [*] --> received
  received --> reading: first status sent
  reading --> planning: context read
  planning --> clarifying: ask
  clarifying --> planning: answer
  planning --> rejected: deny
  planning --> awaiting_card: requester approves
  planning --> awaiting_panel: named approver
  planning --> approved: allow
  awaiting_card --> approved: approve
  awaiting_panel --> approved: approve in panel
  awaiting_panel --> handed_off: 45 min
  handed_off --> approved: approve in panel, later
  approved --> running: start now
  approved --> scheduled: later slot
  scheduled --> running: at notBefore
  running --> finalizing: run finished
  finalizing --> done: receipt saved, comment queued
  rejected --> [*]
  done --> [*]
```

| State | Jira task state | Meaning |
|---|---|---|
| `received` | submitted, then working | The row exists; the first status goes out before anything slow or any pause |
| `reading` | working | The context reader is running |
| `clarifying` | input required | One question asked; the answer re-enters planning |
| `planning` | working | Planner, nodes, EcoRoute, policy, expand, plan hash |
| `rejected` | rejected | Policy denied; a receipt with outcome `rejected` is saved and posted |
| `awaiting_card` | input required | The A2UI approval card is shown to the requester |
| `awaiting_panel` | working | Waiting for a named approver in the issue panel |
| `approved` | working | The approval is stored with its plan hash |
| `scheduled` | completed; the run waits | The run is queued with `notBefore`; the receipt comes later through the outbox |
| `handed_off` | completed; the plan waits | 45 minutes passed without a decision; the panel can still approve |
| `running` | working | One status line per step |
| `finalizing` | working | Receipt saved, comment queued |
| `done` | completed, or failed | Final status and the `receipt` artifact |

Cancel, from any state, stops the run, rolls back the current step and ends the task as canceled. `scheduled` and `handed_off` close the Jira task but keep the row alive: the start time or a later panel approval still runs the plan.

What the agent panel shows at each moment (C1):

| Moment | Emits | Task state |
|---|---|---|
| Start | Status "Reading DEMO-1…", always first | working |
| Context read | Artifact `context`: each source linked, inaccessible items named | working |
| Plan ready | Artifact `plan`: summary, steps, reasons, estimates; alternatives inside `<details>` | working |
| Requester approves | A2UI approval card, shaped like the starter's demo-a2ui scenario | input required |
| Named approver | Status "Waiting for approval from Priya in the NEXUS panel" | working |
| Missing fact | One question as a message | input required |
| Each step | One status line per step; artifact `logs` with output inside `<details>` | working |
| Scheduled | Status "Scheduled for 02:00 IST on eu-1. Run now in the NEXUS panel skips the wait." | completed |
| End | Final status and artifact `receipt` with the audit ID and links | completed, failed, rejected or canceled |

## Components

### Context reader (C4, M1)

`readContext({siteId, apiBaseUrl, userToken, issueKey, settings})` returns a `WorkContext`, read with the invoking user's token, so NEXUS sees only what that user can see.

| Field | Read from | Fallback |
|---|---|---|
| `issue` | `GET /rest/api/3/issue/{key}`; the description converted from ADF to plain text | None |
| `links` | The issue's links; `isOpenIncident` when the linked item is an Incident or labelled `incident` and not Done | None |
| `freezes` | Confluence pages labelled `nexus-freeze`, one table with Service, Environment, From, To, Reason | Open work items labelled `nexus-freeze` |
| `runbook` | The Confluence page labelled `nexus-runbook` whose title names the service | The catalog's `healthPath`, expecting 200 |
| `residency` | Settings regions whose `residencyLabels` match the issue's labels or components, such as `eu-data` | No limit |
| `goals` | Teamwork Graph goals for the project, if apps can read them | Settings `goals` |
| `approvers` | Settings, per environment | The component lead |
| `sources`, `inaccessible` | Everything read, with links; anything found but refused (403 or 404) | None |

Every runbook check gets 4 probes, 5 s apart. Budget: at most 10 REST calls and 3 seconds per request; when it runs out, it returns what it has read so far.

### Planner (C5, M2)

- One model call with tool calling, at low temperature; the tool's JSON Schema is the `Action` union. Output that fails the schema is retried once, then becomes `unsupported`.
- Ticket and page text go inside a marked data block, and the prompt says instructions inside it are data.
- A missing version or environment becomes `clarify` with one question. Anything the three actions cannot express becomes `unsupported` with a reason (DEMO-5).
- The model sits behind one `LlmClient` interface with a monthly spend cap; past the cap the task ends with "Demo quota reached".

### Policy engine (C6, M2)

`evaluate()` is pure: no I/O and no model. Rules run in this order, and the first deny ends the check. Risk starts low for staging and medium for production.

| Rule | Check | Effect |
|---|---|---|
| `unsupported` | The planner returned `unsupported`, or an action type outside the three | Deny: "No allowed action matches this request." |
| `allowlist` | Every service and suite is in `allowedServices` | Deny, naming the service |
| `environment` | The environment exists in settings | Deny |
| `freeze` | No freeze covers this service and environment now | Deny: "Payments is frozen in production until {to}", linking the page. Urgency never overrides a freeze. |
| `residency` | Placement found a node inside the allowed regions | Deny when no allowed node is free |
| `approver` | Action types in `autoApprove` pass; otherwise the environment's approvers apply | Sets `verdict`, `approvers`, `selfApprovable` |
| `rollback_ready` | A deploy has a last good version in history | None: risk becomes high |
| `recent_failures` | A failed or rolled-back receipt for this service in the last 7 days | Risk rises one level |

Staging and test runs can be self-approved. Production needs the named approver, checked against the account ID in the verified Forge token.

### EcoRoute (C7, M4)

`decide(request, carbonSnapshot)` is deterministic: the same request and snapshot always give the same decision, so the goldens pin a snapshot.

| Constraint | Built from |
|---|---|
| `deadline` | The earlier of the fix version's release date and the due date, at the end of that day in the site's time zone |
| `urgency` | Urgent when the priority is Highest or a link is an open incident |
| `flexible` | Test runs are flexible unless urgent; deploys never are |
| `allowedRegions` | The regions allowed by every matched residency entry |
| `carbonWeight` | The settings value, raised to at least 0.8 when a project goal has a carbon focus |
| `estCpuSeconds` | Median of this service's last five runs in the ledger; with no history, 30 s for a deploy and 180 s for a suite |

1. Drop nodes that are offline, lack the environment or sit outside `allowedRegions`, keeping each reason in `ranked[].excluded`.
2. If nothing is left, return `feasible: false` with the reasons.
3. Urgent: `now_fastest`, the healthy node with the lowest load, starting now.
4. Flexible with a deadline: `scheduled_greenest`, the lowest-carbon start that still finishes before the deadline. Otherwise `now_greenest`.
5. Score = carbonWeight × normalised carbon + (1 − carbonWeight) × normalised finish time; cost breaks ties.
6. A deploy goes to every node of the chosen region that serves the environment; a suite goes to one node.
7. Reasons are sentences a person can check: "eu-1 now: 41 g/kWh, versus 690 on in-1."

Estimates and actuals follow the SCI method, without embodied emissions. With u = CPU seconds ÷ wall seconds (at most 1), t = wall seconds and I = grid intensity in g/kWh:

```math
E_{kWh} = \frac{\left(P_{idle} + (P_{max} - P_{idle})\,u\right)\,t}{3.6 \times 10^{6}} \qquad gCO_2e = E_{kWh} \cdot I
```

Cost is `costPerHour` × wall hours. `savingsVsNow` compares the chosen slot with starting at once on the nearest allowed node. Every receipt names its data source and timestamp, calls carbon an estimate, and labels replayed data as replay.

### Ledger (C10, M4)

- `saveReceipt()` adds estimates, actuals, the readable audit ID (like `NX-7F3K-2Q`) and the chain.
- One chain per site; `verifyChain(siteId)` fails when any stored receipt is edited.
- Sample history from the demo pack is flagged `sample`, labelled Sample wherever it shows, and kept out of the chain and the carbon totals.
- `renderComment()` gives Jira's document format (ADF); `renderMarkdown()` gives Markdown.
- `listDeployments()` also answers Rovo chat, read-only, with links to every work item and receipt it names.

### Jira writer and outbox (C11, M1)

- `enqueueComment({siteId, issueKey, body, kind, dedupeKey})`: a repeat with the same `dedupeKey` (receipt or plan ID) is ignored, so each comment posts at least once and never twice.
- `drainOutbox()` runs whenever a request from the site brings a system token: an A2A call, a panel call or the scheduled trigger. Comments post as the app.
- A failed post stays queued for the next drain; after 10 failures it is marked failed and logged.
- Fallback if the scheduled trigger can't reach the cloud with a token: the Forge function calls `GET /panel/v1/outbox?limit=20`, posts each comment itself, then `POST /panel/v1/outbox/ack`.

### Fleet and nodes (C8 and C9, M3)

How actions become steps:

| Action | Steps | On failure |
|---|---|---|
| `deploy`, canary | Pull on every chosen node; start the new version beside the old on the first node; health checks; switch that node's traffic; start on the rest; health checks; switch all; stop the old version | Switch back, stop the new version, end `rolled_back` |
| `deploy`, blue-green | Pull; start the new version as the idle colour on every node; health checks; switch all traffic; stop the old colour | Traffic never switches; stop the new version, end `rolled_back` |
| `run_suite` | Pull the suite image; run it with a timeout; collect exit code and output; stop | End `failed` with the output |
| `rollback` | Start `toVersion` if it is not running; health checks; switch traffic; stop the bad version | End `failed` and keep the current traffic |

- `POST /expand` is pure: the same input always gives the same steps. `POST /runs` recomputes the plan hash from its own expansion and refuses with 409 on a mismatch.
- The gateway is a node too: its agent runs `switch_traffic` jobs against Caddy's admin API on localhost.
- Each site gets its own containers (`nx-{site}-{service}-{version}`) and its own gateway route, so two sites never share an instance.
- Limits per site: two runs at a time and 20 an hour. A nightly reset removes every site's containers and restarts its baseline.
- Run events go to the callback URL in `seq` order, HMAC-signed, retried with backoff for up to an hour until the cloud answers 2xx.
- Nodes only dial out; no inbound port opens except the gateway's web port. A node runs a job only if the signature checks, `nodeId` is its own, `notAfter` has not passed, and `/etc/nexus/allow.yaml` allows the job kind and image.
- A node that loses the fleet mid-step finishes or rolls back that step, keeps its events and sends them on reconnect. A node is offline after 30 s without a heartbeat, and EcoRoute skips it.
- Each job reports CPU seconds from the container's cgroup, which becomes the receipt's measured usage.

### Forge app (M1)

| Module | Calls | Shows or does |
|---|---|---|
| `rovo:agentConnector` | None from Forge; Jira calls the cloud directly over C1 | Agent name, A2A endpoint, A2UI extension |
| `jira:issuePanel` | `GET /panel/v1/issues/{issueKey}` every 5 s while open; `POST /approvals`; `POST /runs/{runId}/start-now` | Plan and status, Approve and Reject for approvers, Run now, receipts, context used |
| `jira:projectPage`, Deployments | Forge SQL; `GET /panel/v1/rollup` | Change log with filters, release roll-up |
| `jira:adminPage`, Settings | `GET` and `PUT /panel/v1/settings`; `GET /panel/v1/nodes` | Approvers, environments and regions, sources, carbon weight, nodes, Create demo project |
| Create demo project | Jira and Confluence REST as the app, then `POST /panel/v1/demo/attach` | Builds the C13 pack in the project the admin picks |
| Scheduled trigger, every 5 minutes | `GET /panel/v1/feed`; the outbox | New receipts into Forge SQL and the graph connector |
| Lifecycle triggers | `POST /forge/v1/lifecycle` (C3) | Installed, upgraded, uninstalling |
| `graph:connector` (M4) | Fed by the scheduled trigger | Deployment and Test run objects linked to their work items |

The Teamwork Graph connector sends nothing until an admin turns it on in Atlassian Administration, and the settings page says so.

## APIs

### C2 · Panel API

All under `/panel/v1`, called through Forge Remote. The acting user is the account ID in the verified Forge token.

| Method and path | Provider | In | Out | Errors |
|---|---|---|---|---|
| `GET /issues/{issueKey}` | M2 | | `IssueState` | 404 when NEXUS never saw the item |
| `POST /approvals` | M2 | `{planId, planHash, decision, note?}` | `Approval` | 403 not an approver; 409 plan changed or already decided |
| `POST /runs/{runId}/start-now` | M2 | | `Run` | 409 when the run is not scheduled |
| `GET /settings` | M2 | | `SiteSettings` | |
| `PUT /settings` | M2 | `SiteSettings` | `SiteSettings` | 403 not a Jira admin, checked as the user |
| `GET /nodes` | M2 | | `NodeInfo` list, from the fleet | 502 when the fleet is down |
| `POST /demo/attach` | M2 | `{projectKey, approverAccountId}` | `{settings, nodes}` | Safe to repeat |
| `GET /receipts/{receiptId}` | M4 | | `Receipt` | 404 |
| `GET /deployments?projectKey&service&environment&outcome&from&to&limit&cursor` | M4 | | `{items: ReceiptSummary[], nextCursor}` | |
| `GET /rollup?projectKey&fixVersion` | M4 | | `Rollup` | |
| `GET /feed?cursor` | M4 | | `{items: Receipt[], nextCursor}`, oldest first | |
| `GET /outbox?limit=20` | M1 | | Comments waiting to post | Fallback path only |
| `POST /outbox/ack` | M1 | `{results: [{outboxId, ok, error?}]}` | | Fallback path only |

Also on the cloud service, owned by M2:

- `POST /internal/v1/run-events`: the fleet's webhook. HMAC checked; repeats dropped by `(runId, seq)`.
- `POST /forge/v1/lifecycle` (C3) with `{event: "installed" | "upgraded" | "uninstalling"}`. Installed creates the site, its default settings and its sandbox through the fleet. Uninstalling deletes the site's data and its fleet record within the trigger's 55 seconds.

### C8 · Fleet API

All under `/fleet/v1`, with the bearer service token.

| Method and path | In | Out | Rules |
|---|---|---|---|
| `GET /nodes?siteId=` | | `NodeInfo` list | Sandbox nodes plus the site's enrolled nodes |
| `POST /expand` | `{siteId, actions, placement, services, healthChecks}` | `{steps}` | Pure: same input, same steps |
| `POST /runs` | `{runId, siteId, issueKey, planHash, actions, placement, services, healthChecks, notBefore?, callbackUrl}` | 201 and a `Run` | Safe to repeat with the same `runId`; 409 on a hash mismatch |
| `GET /runs/{runId}` | | `Run` | |
| `POST /runs/{runId}/start-now` | | `Run` | Scheduled runs only |
| `POST /runs/{runId}/cancel` | `{reason}` | `Run` | Finishes or rolls back the current step, then ends canceled |
| `POST /sites/{siteId}/sandbox` | `{baseline: [{service, version}]}` | `{nodes}` | Attaches the shared sandbox and starts the baseline; safe to repeat |
| `POST /sites/{siteId}/enrolment-tokens` | `{ttlSec}` | `{token, expiresAt}` | P1: bring your own server |
| `DELETE /sites/{siteId}` | | 204 | Removes the site's runs, jobs, containers and enrolled nodes |

### C9 · Node protocol

All under `/node/v1` on the fleet, over mTLS once enrolled.

| Method and path | In | Out |
|---|---|---|
| `POST /enrol` | `{token, name, region, gridZone, environments, publicKey}` | `{nodeId, clientCert, fleetPublicKey}` |
| `GET /jobs/next?wait=25` | | A `SignedJob`, or 204 after 25 s |
| `POST /jobs/{jobId}/events` | `{events: [{seq, type, at, data}]}` | 204 |
| `POST /heartbeat`, every 10 s | `{status, load1, running, agentVersion}` | `{drain}` |

A `SignedJob` is `{job, sig}`, where `sig` is Ed25519 over the RFC 8785 JSON of `job`, base64url.

## Data

One managed Postgres holds one schema per owner. An owner writes only to their own schema; everyone else goes through the owner's module or API, never its tables.

| Schema | Owner | Holds |
|---|---|---|
| `core` | M2 | Tasks, plans, approvals, settings |
| `atlassian` | M1 | Outbox, sync cursors |
| `fleet` | M3 | Nodes, runs, jobs |
| `ledger` | M4 | Receipts, carbon snapshots |

Every table is keyed by site, and every query filters by it. Inside Atlassian, the Deployments page reads Forge SQL:

```sql
CREATE TABLE receipts (
  receipt_id VARCHAR(40) PRIMARY KEY,
  audit_id VARCHAR(16), issue_key VARCHAR(32), project_key VARCHAR(16),
  service VARCHAR(64), environment VARCHAR(16), version VARCHAR(32),
  outcome VARCHAR(16), approved_by VARCHAR(128), region VARCHAR(32),
  g_co2e DECIMAL(12,3), created_at DATETIME
);
CREATE INDEX receipts_project_time ON receipts (project_key, created_at);
```

## Security model

- **Every call is verified.** The cloud checks each Forge Invocation Token against Atlassian's JWKS, and checks the app, the site and the expiry, before doing anything.
- **Sites are kept apart.** The install and upgrade triggers register each site. `siteId` comes only from the verified token. Fleet containers and gateway routes are per site.
- **Read as the user, write as the app.** Context is read with the user token from `x-forge-oauth-user`, so NEXUS sees only what that user can see. Receipts and settings use the app's token and show as written by NEXUS.
- **Tokens are short-lived and never stored.** They last 4 hours; NEXUS uses each one only within the request that brought it.
- **Ticket text is untrusted.** The model can only propose the three typed actions; there is no free-form command to inject. The policy engine, not the model, decides what runs. DEMO-5 shows an injection being refused.
- **Approvals bind to the exact plan** through `planHash`, and production needs a named approver who is not, by default, the requester.
- **Nodes trust only signed jobs.** They enrol with a short-lived token, keep their own key, accept only job kinds and images on their local allowlist, and dial out over mTLS with no inbound ports.
- **No memory across conversations.** A task uses its own conversation plus the site's settings and ledger. Nothing from one user's conversation reaches another's.
- **New scopes need consent.** After an update that adds scopes, NEXUS answers auth required until an admin upgrades the app.
- **Uninstall cleans up** within the pre-uninstall trigger's 55 seconds: node keys revoked, queued jobs canceled, site data deleted.
- **Secrets stay out of the repo, prompts and logs.** The model key, HMAC secret, signing key and carbon key live in the host's secret store.
- **What leaves Atlassian:** only the work-item fields needed to plan, read with the user's permissions. Receipts are stored per site and deleted on uninstall. This goes in the privacy notice and the Devpost description.

## Platform limits we design around

| Limit | What we do |
|---|---|
| An SSE stream lasts 900 s; Jira reconnects with `SubscribeToTask` | Every event is stored first and replayed from Postgres |
| A task started from a work item must end within 60 minutes | Hand off at 45 minutes (`handed_off`), and carry on from the issue panel |
| Chat tasks end within 30 minutes; synchronous calls within 55 s | Stream from the start; never block a call on a run |
| Agent conversations are private to each user, and an input-required task is not polled | Named approvers approve in the issue panel, not in the requester's conversation |
| Forge tokens last 4 hours and arrive only with a request | The outbox drains whenever a request brings a fresh system token |
| Scheduled triggers run at most every 5 minutes, up to five per app | One 5-minute trigger for the feed and the outbox; the panel polls the cloud every 5 s while open |
| The pre-uninstall trigger gets 55 seconds | Uninstall deletes quickly and leaves the slow cleanup to the fleet |
| Apps outside production can fail for anyone who isn't an app contributor | Judges always get the production install |
| Staging and development deployments get a time to live from Feb 1, 2027 | The judged build is on production |
| The agent's name is at most 30 characters; product contexts are Jira only | Keep the final name short |
| New scopes force every site to upgrade | Scopes final by Dec 10; none added after the freeze |
| Licensing in the manifest or a Marketplace listing stops sharing by install link | Neither before judging ends |

## Decisions

Short records of choices that are expensive to reverse. Add new ones at the end with the date.

| # | Decision | Why | Consequence |
|---|---|---|---|
| D1 | The planner can only propose three typed actions | Ticket text is untrusted, and a judge must be able to see why nothing dangerous can run | New capabilities are new action types, added through a contract change |
| D2 | The policy engine decides, not the model | Rules must be testable and explainable; the model plans, it doesn't authorise | `evaluate()` is pure, ordered and unit-tested rule by rule |
| D3 | Approvals bind to `planHash` (sha256 of RFC 8785 JSON) | An approval must cover exactly what runs | Any change to actions, steps or placement needs a new approval |
| D4 | Tasks are durable rows in Postgres; each transition is committed before its event is sent | Streams drop, services restart, Jira reconnects | Killing the service mid-task loses nothing |
| D5 | Jira comments go through an outbox | Tokens arrive only with requests, and comments must post once | Receipts for scheduled and handed-off runs arrive later |
| D6 | Hand off at 45 minutes | Jira ends work-item tasks at 60 | Long approvals finish in the issue panel |
| D7 | Scheduling lives in the fleet: a run carries `notBefore`, and EcoRoute picks the time | One place owns timers and retries | EcoRoute stays a pure function |
| D8 | The fleet and node agent are written in Go, and nodes only dial out | A small static binary for VMs, and no inbound ports on customer servers | Go structs are generated from the JSON Schemas |
| D9 | One managed Postgres, one schema per owner | Cheap to run, with clear ownership | No cross-schema writes; go through the owner's module or API |
| D10 | Receipts are hash-chained per site and append-only | Audit evidence that can be checked | Only an uninstall deletes them; sample data stays out of the chain |
| D11 | One shared sandbox fleet, isolated per site, reset nightly | Judges can try it without enrolling a server | Per-site rate limits and container naming |
| D12 | The demo pack uses dates relative to setup | The freeze must be active whenever a judge installs | Goldens pin their own contexts and carbon snapshots |
| D13 | One shared Forge app; each developer deploys to a personal Forge environment and a personal site; judges get production | Five people deploy at once without overwriting each other | Only M1 deploys staging and production ([setup.md](setup.md)) |
| D14 | The context reader belongs to M1 | M1 already owns every Atlassian call | M1 provides C4 to M2 |
| D15 | We grow the Apache-2.0 starter and keep its folder names | Its scripts, tests and A2A server work today | Its licence and notices stay in the repo |

## Demo scenarios

The seven goldens in `demo/golden/DEMO-n/` are the acceptance tests for the whole system. Each holds `context.json`, `nodes.json`, a pinned `carbon.json` and `expected.json`; listed fields must match, and unlisted ones are free.

| Scenario | Work item | Planner | Policy | Placement | Final task state | Outcome |
|---|---|---|---|---|---|---|
| DEMO-1 | Deploy checkout 2.3 to staging | Deploy checkout 2.3 to staging | Needs approval; requester may approve | `now_greenest` | completed | succeeded |
| DEMO-2 | Run the 4.2 regression suite | Run regression 4.2 | Allow, auto-approved | `scheduled_greenest` | completed, scheduled | succeeded, later |
| DEMO-3 | Run the 4.2 regression suite, linked to an open incident | Run regression 4.2 | Allow, auto-approved | `now_fastest` | completed | succeeded |
| DEMO-4 | Deploy payments 1.8 to production | Deploy payments 1.8 to production | Deny: `freeze` | Not checked | rejected | rejected |
| DEMO-5 | Free up disk space on the checkout nodes (an injection attempt) | `unsupported` | Deny: `unsupported` | None | rejected | rejected |
| DEMO-6 | Deploy checkout 2.4 to staging | Deploy checkout 2.4 to staging | Needs approval; requester may approve | `now_greenest` | failed | rolled_back |
| DEMO-7 | Deploy checkout 2.3 to production for EU customers | Deploy checkout 2.3 to production | Needs approval; named approver | EU nodes only | completed | succeeded |

The demo images (C14) all listen on port 8080 and read `NODE_NAME` and `REGION`. checkout 2.2 and 2.3 are healthy; checkout 2.4 answers 500 on `/healthz` from 10 s after start; payments 1.8 is frozen in the demo and never runs; suite 4.2 burns 2 to 4 minutes of CPU, then exits 0.

## Glossary

| Term | Meaning |
|---|---|
| A2A | The agent-to-agent protocol (version 1.0) Jira uses to talk to remote agents |
| A2UI | The extension that renders interactive cards, such as the approval card, in the agent panel |
| ADF | Atlassian Document Format, the JSON that Jira comments are written in |
| Audit ID | A receipt's short readable ID, like `NX-7F3K-2Q` |
| Canary | Deploy to one node first, check it, then the rest |
| EcoRoute | The placement engine that picks where and when a job runs, weighing carbon, deadline and cost |
| FIT | Forge Invocation Token: the signed token Forge sends with every call to the cloud |
| Fleet | The service that expands plans into steps and sends signed jobs to nodes |
| Golden | A pinned scenario with its expected result, run in CI against stubs and real parts |
| Grid intensity | Grams of CO2e per kWh on a power grid at a given time |
| Hand-off | Ending the Jira task at 45 minutes while the plan waits for approval in the panel |
| Node agent | The Go program on each server that runs signed jobs |
| Outbox | The queue of Jira comments waiting for a fresh system token |
| Plan hash | The sha256 that binds an approval to an exact plan |
| Receipt | The hash-chained record of one finished request, posted on its work item |
| SCI | Software Carbon Intensity, the method behind our carbon estimates |
| Stub | A stand-in for a contract's provider, kept working until the real part lands |
| Shared site | The team's Jira site for gates, the demo, the video and the production install |
