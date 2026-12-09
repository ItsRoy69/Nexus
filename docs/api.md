# NEXUS APIs

Every boundary has one contract in `packages/contracts`. The TypeBox sources in `src/` are the single
source of truth; `npm run contracts:gen` writes the JSON Schemas (`schemas/*.schema.json`, 2020-12)
and the Go structs (`go/types_gen.go`), and `npm run contracts:check` fails when either drifts.
The OpenAPI 3.1 files in `packages/contracts/openapi/` reference those schemas.

| Contract | Caller → callee | Transport and auth | Spec |
|---|---|---|---|
| C1 Agent (A2A 1.0) | Jira / Rovo → cloud | JSON-RPC 2.0 + SSE at `/a2a/json-rpc`; Forge Invocation Token, `x-forge-oauth-user` | [a2a-notes.md](a2a-notes.md) |
| C2 Panel API | Forge UI and functions → cloud | REST under `/panel/v1`; Forge Invocation Token (test token in test mode) | [c2-panel.yaml](../packages/contracts/openapi/c2-panel.yaml), [README § C2](../packages/contracts/README.md#c2--panel-api-forge--cloud-panelv1) |
| C3 Lifecycle | Forge triggers → cloud | `POST /forge/v1/lifecycle`; Forge Invocation Token | `LifecycleEvent` schema |
| C8 Fleet API | cloud → fleet | REST under `/fleet/v1`; `Authorization: Bearer $FLEET_SERVICE_TOKEN` | [c8-fleet.yaml](../packages/contracts/openapi/c8-fleet.yaml), [README § C8](../packages/contracts/README.md#c8--fleet-api-cloud--fleet-fleetv1-authorization-bearer-fleet_service_token) |
| Run events | fleet → cloud | `POST /internal/v1/run-events`; HMAC-SHA256 over `"<timestamp>.<body>"` in `X-Nexus-Signature`, `X-Nexus-Timestamp` within 300 s | [README § Run events](../packages/contracts/README.md#run-events-fleet--cloud-post-callbackurl) |
| C9 Node protocol | node agent → fleet | `/node/v1` over mTLS (enrolment over TLS with a pinned CA and a one-time token) | [c9-node.yaml](../packages/contracts/openapi/c9-node.yaml), [README § C9](../packages/contracts/README.md#c9--node-protocol-node--fleet-nodev1-on-fleet_node_api_url) |
| Signed jobs | fleet → node (inside C9) | `SignedJob {job, sig}`: Ed25519 over RFC 8785 canonical JSON of `job` | `Job`, `SignedJob` schemas; `packages/contracts/go/sign.go` |
| Receipts | cloud → Jira, panel, auditors | Hash-chained per site, Ed25519-signed; ADF comment, Markdown, JSON | `Receipt` schema; `GET /panel/v1/receipts/{id}`, `GET /panel/v1/ledger/verify` |

## Conventions

- **IDs** are prefixed ULIDs: `tsk_`, `ctx_`, `pln_`, `apr_`, `run_`, `job_`, `nod_`, `rcp_`, `exe_`,
  `dsp_`, `evt_`, `obx_`, `enr_`. Audit IDs on receipts look like `NX-7K2M-4Q`.
- **Times** are ISO 8601 in UTC (`2026-12-08T20:30:00Z`).
- **Errors** have one shape everywhere: `{"error": {"code", "message", "retryable", "details?"}}`.
  Codes map to HTTP statuses: `INVALID` 400, `UNAUTHENTICATED` 401, `FORBIDDEN` 403,
  `POLICY_DENIED` 403, `NOT_FOUND` 404, `CONFLICT` 409, `RATE_LIMITED` 429, `UPSTREAM` 502,
  `UNAVAILABLE` 503. A 409 carries `details.reason` (`plan_changed`, `plan_expired`,
  `already_decided`, `plan_hash_mismatch`, …).
- **Pages** are `{items, nextCursor}`; `limit` defaults to 50 and is capped at 200.
- **Canonical JSON** (RFC 8785) is used for every hash and signature. Objects the fleet hashes or
  signs contain integers only (D27). Shared vectors in `packages/contracts/testdata/jcs/vectors.json`
  prove the TypeScript and Go implementations agree.
- **Plan hash** = SHA-256 hex of canonical `{actions, steps, chosen}`; approvals bind to it and the
  fleet recomputes it before accepting a run.

## C2 at a glance

| Method and path | Purpose |
|---|---|
| `GET /issues/{issueKey}` | Everything the issue panel shows: task, plan, steps, approvals, run, receipts, what the caller may do |
| `POST /approvals` | Approve or reject a plan, bound to its plan hash; idempotent per person and decision |
| `POST /runs/{runId}/start-now` | Start a scheduled run now |
| `POST /tasks/{taskId}/cancel` | Cancel (requester or approver) |
| `GET /tasks` | Task list with filters |
| `GET /settings`, `PUT /settings` | Site settings (admins); optimistic `version` |
| `GET /nodes` | Node health |
| `POST /nodes/enrolment-tokens` | One-time enrolment token, CA fingerprint and install command (admins) |
| `POST /sandbox/attach`, `POST /demo/attach` | Use the shared sandbox nodes; create the demo project's settings |
| `GET /receipts/{receiptId}` | One receipt (404 for another site's ID) |
| `GET /deployments`, `GET /rollup`, `GET /feed` | Deployment history, release roll-up, receipt feed |
| `GET /ledger/verify` | Re-verify the site's whole receipt chain |
| `GET /outbox`, `POST /outbox/ack` | Fallback comment delivery by the Forge scheduled trigger |
| `GET /test/comments?issueKey=` | **Test mode only:** comments the local Jira sink recorded |

## Trying it locally

With the stack running (`npm run dev:up`, test mode), the harness mints test tokens and drives every
API the way Jira and the Forge UI would:

```bash
npm run e2e
```

To call an endpoint by hand, mint a token for a site and account (the secret is read from `.env`
and never printed):

```bash
npx tsx -e 'import {mintTestToken} from "@nexus/contracts/crypto"; import {loadDotEnv} from "./demo/harness/src/env.ts"; const s=loadDotEnv(".env").NEXUS_TEST_TOKEN_SECRET; console.log(mintTestToken(s,{siteId:"local-site",accountId:"acc-admin",accountType:"atlassian",exp:Math.floor(Date.now()/1000)+3600,admin:true}))'
```

```bash
curl -s -H "Authorization: Bearer $TOKEN" http://localhost:8080/panel/v1/nodes
```
