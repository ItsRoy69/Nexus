# NEXUS architecture

**Assign it. Approve it. Prove it.** A Jira work item is assigned to the NEXUS agent. NEXUS reads the
item as the requester, plans one typed action, places it on the greenest suitable servers, checks it
against policy, gets it approved, runs it with signed jobs, health-checks it, rolls it back if needed,
and posts a hash-chained, signed receipt to the work item.

design.md is the architecture of record. This page shows how the built system fits together; the
decisions taken during the build are D16 to D28 in [implementation-plan.md](implementation-plan.md).

## Three tiers

```mermaid
flowchart LR
  subgraph T1["Tier 1 · Atlassian (Forge)"]
    J["Jira work item<br/>assign · @mention · transition"]
    R["Rovo agent panel<br/>(A2A client)"]
    P["NEXUS issue panel<br/>Deployments page · Settings"]
    F["Forge functions<br/>lifecycle · scheduled outbox drain · SQL sync"]
  end

  subgraph T2["Tier 2 · NEXUS Cloud (apps/remote, Node 24)"]
    A2A["A2A 1.0 server (C1)<br/>JSON-RPC + SSE"]
    PAPI["Panel API (C2)"]
    AUTH["AuthN: FIT / test token<br/>AuthZ: approver, admin"]
    ORC["Orchestrator<br/>state machine · work queue · next action"]
    CTX["Context reader (C4)"]
    PLN["Planner (C5)<br/>LLM or rules → typed action"]
    POL["Policy + approvals (C6)"]
    ECO["EcoRoute (C7)"]
    LED["Ledger (C10)<br/>hash chain · Ed25519"]
    JW["Jira writer (C11)<br/>outbox"]
    FC["Fleet client (C8)"]
  end

  subgraph T3["Tier 3 · Fleet and servers (Go)"]
    FL["Fleet service<br/>expansion · runs · locks · signing · CA"]
    N1["Node agent eu-1-a"]
    N2["Node agent eu-1-b"]
    N3["Node agent in-1-a"]
  end

  PG[("PostgreSQL<br/>core · atlassian · ledger · fleet")]

  J --> R
  R -- "FIT + user token" --> A2A
  P -- "invokeRemote (FIT)" --> PAPI
  F -- "FIT" --> PAPI
  A2A --> AUTH
  PAPI --> AUTH
  AUTH --> ORC
  ORC --> CTX & PLN & POL & ECO & LED & JW & FC
  CTX -. "REST as the requester" .-> J
  JW -. "comments as the app" .-> J
  FC -- "C8 bearer token" --> FL
  FL -- "run events, HMAC" --> ORC
  N1 & N2 & N3 -- "C9 mTLS, dial out only" --> FL
  ORC --- PG
  LED --- PG
  JW --- PG
  FL --- PG
```

| Tier | Deployable | Folder | Owns |
|---|---|---|---|
| Atlassian | Forge app (UI Kit) | `apps/forge` | Agent connector, issue panel, Deployments page, Settings and onboarding, triggers |
| NEXUS Cloud | Cloud service (TypeScript, Fastify) | `apps/remote` | Everything that decides: identity, planning, policy, approvals, placement, orchestration, receipts |
| Fleet and servers | Fleet service (Go) | `services/fleet` | Deterministic expansion, run locks and caps, signed jobs, node identity (CA), event delivery |
| Fleet and servers | Node agent (Go) | `node-agent` | Verifies and runs one step at a time on the customer's server; reports facts |
| Shared | Contracts | `packages/contracts` | TypeBox types → JSON Schema → Go structs; canonical JSON, hashes, signatures |

Each service talks to the others only through a contract (C1 to C15), so each is built and tested on
its own with a fake of its neighbours.

## Request to receipt

```mermaid
sequenceDiagram
  autonumber
  actor U as Requester
  participant J as Jira + Rovo
  participant C as NEXUS Cloud
  participant DB as Postgres
  participant L as LLM / rule planner
  participant F as Fleet
  participant N as Node agent
  actor A as Approver

  U->>J: Assign DEMO-1 to NEXUS
  J->>C: SendMessage (A2A, FIT + user token)
  C->>C: Verify FIT · siteId from token · actor from /myself
  C->>DB: task received (idempotent per issue)
  C-->>J: Task WORKING "Reading DEMO-1…"
  C->>J: Read the item, links, freezes as the requester (C4)
  C->>L: Ticket text as untrusted data → typed action (C5)
  L-->>C: deploy checkout 2.3 → staging (or a question, or unsupported)
  C->>F: GET /nodes, POST /expand (C8)
  F-->>C: Deterministic steps incl. compensations
  C->>C: EcoRoute placement (C7) · planHash = sha256(JCS{actions, steps, chosen})
  C->>C: Policy (C6): guardrails, then ordered approval rules
  C->>DB: plan + verdict committed
  C-->>J: INPUT_REQUIRED "Reply approve to run plan 1a2b3c4d…"
  U->>J: "approve"  (or A approves in the issue panel, C2)
  J->>C: SendMessage (same context)
  C->>DB: approval bound to planHash (idempotent)
  C->>C: Revalidate: policy, freezes, plan unchanged, not expired
  C->>F: POST /runs (fleet re-expands and re-checks planHash)
  F-->>C: run.ready (HMAC webhook) at notBefore
  loop every step, decided by the orchestrator (D16)
    C->>F: POST /runs/{id}/dispatch
    F->>F: Sign job (Ed25519, notBefore/notAfter, nodeId, planHash)
    N->>F: GET /jobs/next (mTLS long-poll)
    N->>N: Check signature, node ID, window, replay, allowlist
    N->>N: pull · start · health_check · switch_traffic · stop
    N->>F: events (spooled until acknowledged)
    F-->>C: step.result ToolResult (facts only)
    C->>C: Next action: continue · retry · roll back · stop
  end
  C->>F: POST /runs/{id}/close (outcome)
  C->>DB: task done → receipt appended to the site's chain, signed
  C->>DB: receipt comment queued in the outbox (after the commit)
  C->>J: Comment with the receipt (as the app)
  C-->>J: Task COMPLETED "Deployed checkout 2.3 to staging…"
```

Every terminal outcome gets a receipt: succeeded, failed, rolled back, rejected (policy or approver),
canceled and expired. A task that waits longer than the hand-off time (45 minutes) completes in the
chat as "Plan ready, waiting for approval", and the work carries on and is receipted outside it.

## Task states

```mermaid
stateDiagram-v2
  [*] --> received
  received --> reading
  reading --> planning
  planning --> clarifying: missing version or environment
  clarifying --> planning: answer
  planning --> rejected: policy deny / unsupported
  planning --> awaiting_card: requester may approve
  planning --> awaiting_panel: named approver
  planning --> approved: auto-approve rule
  awaiting_card --> approved
  awaiting_panel --> approved
  awaiting_card --> handed_off: hand-off time
  awaiting_panel --> handed_off
  handed_off --> approved
  awaiting_card --> rejected
  awaiting_panel --> rejected
  handed_off --> rejected
  planning --> done: nothing to change (noop)
  approved --> scheduled: notBefore in the future
  approved --> running
  approved --> rejected: revalidation fails
  approved --> planning: node lost before any step applied (re-place)
  scheduled --> running: notBefore or Run now
  running --> finalizing
  finalizing --> done
  finalizing --> failed
  awaiting_card --> expired: plan TTL
  awaiting_panel --> expired
  handed_off --> expired
  clarifying --> expired
  running --> canceled
  done --> [*]
  rejected --> [*]
  failed --> [*]
  canceled --> [*]
  expired --> [*]
```

The diagram shows the main paths (any active state can also end `failed` or `canceled`). The full
table is `TRANSITIONS` in `packages/contracts/src/task.ts`; the orchestrator refuses any transition
that is not in it.

## Where each decision is made

| Decision | Made by | Never made by |
|---|---|---|
| Who is asking, on which site | Cloud auth, from the verified token | The request body or the ticket |
| What to do | Planner, as one of three typed actions | Free text; there is no command field to inject into |
| Whether it may run, and who approves | Policy engine (pure, ordered rules after mandatory guardrails) | The model, urgency, or auto-approve (guardrails come first) |
| Where and when | EcoRoute (deterministic for a given snapshot) | |
| Exactly which steps | Fleet expansion (deterministic, covered by the plan hash) | The model |
| What happens after each step | Orchestrator, from the ToolResult table | The fleet (it reports facts) |
| Whether a job runs on a server | The node: signature, node ID, time window, replay, local allowlist | The cloud or the fleet alone |

## Security model

- **Identity.** Forge Invocation Tokens are verified against Atlassian's JWKS (issuer, audience = the
  app ID, expiry). The site comes from the token, the actor from `/rest/api/3/myself` with the user
  token. Test tokens exist only with `NEXUS_TEST_MODE=1`, which the service refuses in production.
- **Authorisation** is separate from authentication and from execution: approvers, requesters and
  admins are checked per action; another site's IDs answer 404.
- **No arbitrary commands.** The action allowlist is three typed actions. The fleet expands them into
  step kinds from a fixed table. Commands on the node come from the node's own runtime profiles and
  the admin's catalog (argv, no shell). Ticket text and model output are data.
- **Signed, bound execution.** An approval binds to the plan hash (RFC 8785 canonical JSON, SHA-256)
  that covers actions, steps (including rollback steps) and placement. The fleet recomputes the hash
  before it accepts a run. Every job is Ed25519-signed with a short validity window; the node checks
  the signature, its own ID, the window, replay and its local allowlist before running anything.
- **Transport.** Nodes dial out over mTLS (client certificates from the fleet's CA, pinned by
  fingerprint at enrolment); they open no inbound port. The cloud calls the fleet with a bearer
  token; the fleet signs run events with HMAC-SHA256 and a timestamp.
- **Evidence.** Receipts are append-only, chained by hash per site under an advisory lock, and signed
  with the ledger's Ed25519 key. `GET /panel/v1/ledger/verify` re-checks the whole chain.
- **Secrets** live in the environment (generated by `npm run dev:secrets` locally, a secret manager in
  production), never in source control, logs or database rows; enrolment tokens are stored hashed.
- **Fail closed.** A failed signature, identity, policy or freeze check stops the work; an unknown
  step outcome is reported as unknown, never as success.

## Reliability

- **Persist, then publish.** State changes commit before any event, comment or webhook goes out
  (transactional outbox in the cloud and in the fleet).
- **Durable work queue.** The orchestrator's work and timers (retries, hand-off, expiry, scheduled
  starts) are rows in `core.work`, claimed with `FOR UPDATE SKIP LOCKED`, so a restart loses nothing
  and several instances can share the load.
- **Idempotency.** Duplicate Jira triggers, approvals, run creations, dispatches and events are
  detected by key and answered with the first result.
- **Bounded everything.** Retries back off (2^attempt s, at most 30 s) with per-step attempt limits;
  every step has a timeout; locks allow one open run per service and environment; per-site and
  fleet-wide caps queue the rest.

## Data ownership

One Postgres database, one schema per owner, enforced by roles: `core`, `atlassian` and `ledger`
belong to `nexus_cloud`; `fleet` belongs to `nexus_fleet`. Neither role can write the other's schema.

## Deployment modes

| Mode | Who runs tiers 2 and 3 | How |
|---|---|---|
| Local development | The developer | `docker compose` (Postgres, cloud, fleet, three sandbox nodes, artifact server); setup.md |
| Managed | The NEXUS team | The same containers on a managed platform; Forge app points at the managed URL |
| Customer-managed (on-prem) | The customer | Cloud and fleet containers in their network; node agents installed on Linux servers with `deploy/onprem/install.sh`; their own Forge deployment pointed at their URL |
