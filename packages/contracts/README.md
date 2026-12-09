# @nexus/contracts v1.2

The exact shapes every NEXUS part passes to another. design.md describes them; this package **is** them (design.md: "the contracts win"). v1.1 = v1 plus the decisions D16 to D27 in [docs/implementation-plan.md](../../docs/implementation-plan.md). v1.2 tightens one rule (D28): `EnrolmentTokenRequest.environments` names exactly one environment, because a node's inventory (`NodeService`) doesn't say which environment an instance serves.

| What | Where |
|---|---|
| TypeBox source of truth | `src/*.ts` |
| JSON Schema 2020-12, generated | `schemas/<Name>.schema.json` (`npm run contracts:gen`) |
| Go structs, generated | `go/types_gen.go`, module `nexus.local/contracts` |
| Canonical JSON (RFC 8785), plan hash, Ed25519, HMAC | `src/canonical.ts`, `src/crypto.ts`, `go/jcs.go`, `go/hash.go`, `go/sign.go` |
| Cross-language vectors | `testdata/jcs/vectors.json`, checked by the TS and Go tests |
| OpenAPI | `openapi/c2-panel.yaml` (M2), `openapi/c8-fleet.yaml` and `openapi/c9-node.yaml` (M3) |

`npm run contracts:check` fails when a generated file drifts. Never edit `schemas/` or `types_gen.go` by hand.

## Rules every contract follows

- **IDs:** `<prefix>_<ULID>`: `tsk ctx pln apr run job nod rcp exe dsp evt obx enr`. `newId()` in TS, `NewID()` in Go.
- **Site and actor** come only from the verified token: the Forge Invocation Token (FIT), or a test token when `NEXUS_TEST_MODE=1`. Never from a body or a path.
- **Time:** ISO 8601 UTC strings; durations in integer seconds.
- **Errors:** HTTP status + `ErrorBody` `{error: {code, message, retryable, details?}}` with the nine shared codes. Step failures use `StepErrorCode` inside a `ToolResult`, never HTTP codes.
- **Idempotency:** creates take a caller ID (`runId`, `dispatchId`) or `Idempotency-Key`; a repeat returns the first result with the same status.
- **Paging:** `limit` (default 50, max 200) and `cursor` in; `{items, nextCursor}` out.
- **Hashing and signing** use canonical JSON only. Anything the fleet hashes or signs (actions, steps, chosen placement, jobs) has **no fractional numbers** (D27); Go's canonicaliser refuses them.
- **Webhook HMAC (strengthened from design.md):** `X-Nexus-Timestamp: <unix seconds>` and `X-Nexus-Signature: sha256=<hex HMAC-SHA256 of "<timestamp>.<raw body>">`, rejected when more than 300 s old. Binding the timestamp stops replays with a fresh timestamp.
- **Untrusted text:** `Request.text`, `WorkItem.summary`, `descriptionText`, `triggerText` and link summaries are data. They reach the model only inside a marked data block and are never logged.

## C8 · Fleet API (cloud → fleet), `/fleet/v1`, `Authorization: Bearer $FLEET_SERVICE_TOKEN`

| Method and path | In | Out | Rules |
|---|---|---|---|
| `GET /healthz` | | `{ok:true}` | No auth |
| `GET /nodes?siteId=` | | `{items: NodeInfo[]}` | Sandbox nodes plus the site's enrolled nodes; `status` is `offline` 30 s after the last heartbeat |
| `POST /expand` | `ExpandRequest` | `ExpandResponse` | **Pure** and deterministic (see Expansion). 400 `INVALID` when a version has no artifact |
| `POST /runs` | `CreateRunRequest` | 201 `Run` (200 on a repeat) | Re-expands, recomputes `planHash` with `PlanHash(actions, steps, chosen)`, 409 `CONFLICT` `details.reason="plan_hash_mismatch"` on a mismatch. Starts `queued` (waiting on a lock or cap), `scheduled` (before `notBefore`) or `ready` |
| `GET /runs/{runId}` | | `Run` | 404 for another site's run is not possible: the cloud always passes its own runs |
| `POST /runs/{runId}/dispatch` | `DispatchRequest` | 202 `DispatchResponse` | D16. Signs one job per step and queues it for its node. Only when the run is `ready`, `active` or `canceling` (compensate steps only while canceling). Idempotent by `dispatchId`. 409 when a step is unknown, already running, or its attempt is not the next one |
| `POST /runs/{runId}/start-now` | | `Run` | Only when `scheduled`; sets `notBefore` to now. 409 otherwise |
| `POST /runs/{runId}/cancel` | `CancelRunRequest` | `Run` | Status `canceling`: no new forward dispatches; nodes are told to stop in-flight jobs (finish or undo the step, then report `canceled`). The orchestrator then dispatches compensations and closes |
| `POST /runs/{runId}/close` | `CloseRunRequest` | `Run` | The orchestrator's decided outcome. Releases the lock and the caps. Idempotent |
| `POST /sites/{siteId}/sandbox` | `SandboxRequest` | `{nodes: NodeInfo[]}` | Attaches the shared sandbox; safe to repeat; 409 retryable while a delete still runs (E7.7) |
| `POST /sites/{siteId}/enrolment-tokens` | `EnrolmentTokenRequest` | `EnrolmentTokenResponse` | One-time token, at most 24 h; exactly one environment per node (v1.2, D28); returns the CA fingerprint and the install command |
| `DELETE /sites/{siteId}` | | 204 | Cancels queued jobs, revokes the site's node certificates, deletes its runs and nodes |

### Run lifecycle (fleet facts only, D16)

`queued` → `scheduled` → `ready` → `active` → (`canceling`) → `closed`.

- **Locks and caps:** one open run per `lockKey = siteId/service/environment` (E7.2); at most `runsConcurrent` open runs per site and `FLEET_MAX_CONCURRENT_RUNS` fleet-wide (E7.6). Past them the run is `queued` with `queuePosition`; the fleet emits `run.queued` when the position changes.
- At `notBefore` (or at once), when the lock and caps allow, the run becomes `ready` and the fleet emits `run.ready`. **The fleet never dispatches on its own;** the orchestrator dispatches every step.
- A run `closed` by the orchestrator frees its lock; the next queued run moves on.

### Run events (fleet → cloud), `POST {callbackUrl}`

Body: one `RunEvent`. `seq` starts at 1 per run and never repeats. Delivered at least once, in `seq` order per run, retried with backoff (1 s doubling to 60 s) for up to an hour until the cloud answers 2xx. The cloud stores, then drops repeats by `(runId, seq)`.

| `type` | Carries | When |
|---|---|---|
| `run.queued` | `position` | Created behind a lock or a cap, or the position changed |
| `run.scheduled` | `message` | Created with a future `notBefore` |
| `run.ready` | | The orchestrator may dispatch |
| `step.dispatched` | `stepId`, `nodeId` | A job was signed and queued |
| `step.started` | `stepId`, `nodeId` | The node accepted it and began |
| `step.log` | `stepId`, `lines` (redacted, at most 50 per event) | Output |
| `step.result` | `stepId`, `result: ToolResult` | **After every attempt,** including rejections, timeouts and unknown outcomes |
| `node.offline` | `nodeId` | A node with an outstanding job missed heartbeats for 30 s |
| `run.canceling`, `run.closed` | `message` | Cancel accepted; close accepted |

### ToolResult (D16): how the fleet classifies a step attempt

| Node report | `status` | `classification` | `retryable` |
|---|---|---|---|
| `succeeded` | succeeded | success | false |
| failed: `PULL_FAILED`, `START_FAILED`, `STOP_FAILED`, `SWITCH_FAILED`, `INTERNAL` | failed | transient_failure | true |
| failed: `HEALTH_CHECK_FAILED`, `SUITE_FAILED`, `DIGEST_MISMATCH`, `UNSUPPORTED_RUNTIME` | failed | permanent_failure | false |
| failed: `TRAFFIC_STATE_UNKNOWN` | unknown | uncertain | false |
| rejected: `SIGNATURE_INVALID`, `WRONG_NODE`, `REPLAYED`, `NOT_ALLOWED` | rejected | policy_violation | false |
| rejected: `JOB_EXPIRED` | rejected | transient_failure | true |
| `canceled` | canceled | permanent_failure | false |
| No final event by `notAfter` + 30 s, node online | timed_out | uncertain | `step.idempotent` |
| Node offline with the job outstanding | unknown | uncertain | false |

`sideEffects.applied` is `unknown` for every uncertain result. Nothing ever reports `succeeded` without the node saying so.

### Expansion (`POST /expand`, D17): deterministic steps

Nodes are taken in ascending `nodeId` order. Forward steps are numbered `s01`, `s02`, … in the order below; each compensate step takes the number of the step it undoes with a `c` (`s05` → `c05`). Labels are short sentences that use the node's name.

| Action | Forward steps | Compensations |
|---|---|---|
| `deploy` canary | pull V on every node → on the first node: start V, health_check, switch_traffic C→V → on each other node (in parallel): start V, health_check, switch_traffic → stop C on every node where C ≠ V and C ≠ null | start → stop V; switch → switch back to C (none when C is null) |
| `deploy` blue_green | pull V everywhere → start V everywhere → health_check everywhere → switch_traffic everywhere (each after all health checks) → stop C | same |
| `run_suite` | on the first node: pull V → run_suite | none |
| `rollback` (`toVersion` required) | pull T everywhere → start T → health_check → switch_traffic C→T → stop C | start → stop T; switch → switch back to C |

`dependsOn` encodes the order. Defaults: pull timeout 300 s, 3 attempts (E7.5); start 60 s, 2; health_check `probes×(interval+timeout)+10` s, 1; switch_traffic 30 s, 2; stop 60 s, 2; run_suite 900 s, 1. Every kind is idempotent except run_suite. Stop steps after the last switch are **cleanup**: a failure there is a warning, not a rollback.

| Kind | `params` used | Node behaviour (idempotent) | `output` |
|---|---|---|---|
| `pull` | `artifact` | Fetch, verify `sha256`, unpack to the release dir; a cached, verified release is a no-op | `{cached, bytes, digest}` |
| `start` | `artifact`, `runtime`, `port`, `env` | Start V beside any running version on an internal port; already running → no-op | `{instance, internalPort, runtime, manager}` |
| `health_check` | `path`, `expectStatus`, `probes`, `intervalSec`, `probeTimeoutSec` | GET `http://127.0.0.1:<internalPort><path>`; **every** probe must return `expectStatus`. Paths only (E12.1) | `{probes:[{status, latencyMs}], passed}` |
| `switch_traffic` | `toVersion`, `fromVersion`, `port` | Point the node's proxy for the service at V; already there → no-op. Unconfirmed → `TRAFFIC_STATE_UNKNOWN` | `{from, to, adapter}` |
| `stop` | `stopVersion` | Stop that version; not running → no-op | `{stopped}` |
| `run_suite` | `artifact`, `runtime`, `args` | Run to completion within `timeoutSec`; exit 0 passes | `{exitCode, outputTail}` (redacted, E12.4) |
| `bake` | `path`, `expectStatus`, `durationSec`, `intervalSec` | Probe until the duration ends (E7.4, P1) | `{probes, passed}` |

## C9 · Node protocol (node → fleet), `/node/v1` on `FLEET_NODE_API_URL`

| Method and path | Auth | In | Out |
|---|---|---|---|
| `POST /enrol` | TLS (server only); the node pins the fleet CA by `caFingerprint`; one-time token in the body | `EnrolRequest` | `EnrolResponse` |
| `GET /jobs/next?wait=25` | mTLS | | 200 `SignedJob`, or 204 after `wait` seconds |
| `POST /jobs/{jobId}/events` | mTLS | `NodeEventBatch` | 204; repeats dropped by `(jobId, seq)` |
| `POST /heartbeat` (every 10 s) | mTLS | `HeartbeatRequest` | `HeartbeatResponse` |

- **Identity:** the client certificate's CN is the `nodeId`, URI SAN `spiffe://nexus/node/<nodeId>`; ECDSA P-256; 30-day validity; revoked on site delete. The node keeps its private key (mode 0600) and never sends it.
- **Before running any job, the node checks, and refuses with the matching code:** the Ed25519 signature against the pinned fleet keys over canonical JSON of the job as received, with unknown fields refused (`SIGNATURE_INVALID`); `job.nodeId` is its own (`WRONG_NODE`); `notBefore − 30 s ≤ now ≤ notAfter + 30 s` (`JOB_EXPIRED`, E7.8); `jobId` never seen before (`REPLAYED`, persisted); the local allowlist `/etc/nexus/allow.yaml` (`NodeAllowList`) permits the kind, service, artifact source, manager and runtime, and the timeout is within `maxTimeoutSec` (`NOT_ALLOWED`).
- **Events** are numbered per job and kept on disk until the fleet answers 204, so a node that loses the fleet mid-step finishes or undoes that step and resends on reconnect.
- **No inbound ports.** The agent only dials out. Service ports are reachable only on the private network (D19).

### Node runtimes (D18) and traffic (D19)

| `runtime.manager` | Used for | How |
|---|---|---|
| `systemd` | Long-running Linux services (default) | Template unit `nexus-<service>@.service`, one instance per version, hardened (`NoNewPrivileges`, `ProtectSystem=strict`, dedicated user); PM2 (`pm2-runtime`) or Uvicorn/Gunicorn run under it |
| `cron` | `kind: scheduled` only | A `/etc/cron.d/nexus-<service>` entry pointing at the active release; switch = atomic file swap |
| `container` | Container images | `docker run` with the image pinned by digest, published on 127.0.0.1 only |
| `supervised` | **Development only** (`--dev`) | The agent runs and restarts the process itself; refused otherwise |

`runtime.type: auto` detects the runtime from the release: `package.json` → node; `pyproject.toml`, `requirements.txt` or `app.py` → python; `*.jar` → java; an executable `bin/<service>` → binary. The command comes from `runtime.entrypoint` (argv, no shell; tokens `{port}`, `{releaseDir}`, `{version}`) or the node's built-in profile for that runtime. Traffic adapters: `embedded` (the agent's reverse proxy on the service's public port) and `caddy` (admin API on localhost).

## C2 · Panel API (Forge → cloud), `/panel/v1`

Auth: `Authorization: Bearer <FIT>` plus `x-forge-oauth-system` and `x-forge-oauth-user`; in test mode, `Authorization: Bearer nexus-test.…`. The site and the acting account come from the token.

| Method and path | In | Out | Errors |
|---|---|---|---|
| `GET /issues/{issueKey}` | | `IssueState` | 404 when NEXUS never saw the item |
| `POST /approvals` | `ApprovalRequest` | `Approval` | 403 not an approver (or the requester on production); 409 `plan_changed`, `plan_expired`, `already_decided` (the same decision by the same person returns the first result, E1.7) |
| `POST /runs/{runId}/start-now` | | `IssueState` | 409 when not scheduled |
| `POST /tasks/{taskId}/cancel` | `{reason?}` | `TaskSummary` | 403 when not the requester or an approver; 409 when already finished (E7.9, E7.10) |
| `GET /tasks?state&issueKey&limit&cursor` | | `{items: TaskSummary[], nextCursor}` | |
| `GET /settings`, `PUT /settings` | `SiteSettings` | `SiteSettings` | 403 not a Jira admin; 409 when `version` is stale |
| `GET /nodes` | | `{items: NodeInfo[]}` | 502 when the fleet is down |
| `POST /nodes/enrolment-tokens` | `EnrolmentTokenRequest` | `EnrolmentTokenResponse` | 403 not an admin |
| `POST /sandbox/attach` | | `{settings, nodes}` | Retry for E9.1; safe to repeat |
| `POST /demo/attach` | `DemoAttachRequest` | `{settings, nodes}` | Safe to repeat |
| `GET /receipts/{receiptId}` | | `Receipt` | 404, including another site's ID (E12.2) |
| `GET /deployments?projectKey&service&environment&outcome&from&to&limit&cursor` | | `{items: ReceiptSummary[], nextCursor}` | |
| `GET /rollup?projectKey&fixVersion` | | `Rollup` | |
| `GET /feed?cursor&limit` | | `{items: Receipt[], nextCursor}`, oldest first | |
| `GET /ledger/verify` | | `ChainVerification` | |
| `GET /outbox?limit=20`, `POST /outbox/ack` | `OutboxAck` | `{items: OutboxItem[]}`, 204 | Fallback path only |

Also on the cloud: `POST /forge/v1/lifecycle` (`LifecycleEvent`, C3), `POST /internal/v1/run-events` (HMAC, C8 webhook), the A2A endpoint (C1, see `docs/a2a-notes.md`), `GET /healthz`, `GET /readyz`.

## What the orchestrator does with each ToolResult (D16)

| Result | Next action |
|---|---|
| success | Mark the step done; dispatch every forward step whose `dependsOn` are all done; when none are left, close the run `succeeded` |
| transient, retryable, attempts left | Retry the same step with the next attempt after `2^attempt` s (at most 30 s) |
| permanent, or retries used up, in a forward step | **Roll back:** dispatch the compensations of every forward step that applied, newest first, one at a time; then close `rolled_back` (or `failed` when nothing had applied) |
| uncertain | Retry once when the step is idempotent and its node is online; otherwise roll back, treating the step as applied. If a compensation is also uncertain, close `failed` with `outcomeCertain: false` ("traffic state unknown", E7.3) |
| policy_violation | Stop: close `failed`, alert, and say a node refused the job |
| canceled, or the task was canceled | Compensate what applied, close `canceled` |
| A chosen node went offline before any forward step applied | Re-place (E6.6): a new placement and plan hash, approved again by the same policy |
| A cleanup stop failed | Warn, and keep the outcome `succeeded` |
