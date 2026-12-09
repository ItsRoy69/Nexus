# C1: how Jira talks to NEXUS (A2A 1.0 and Forge)

Checked on Dec 8, 2026 against the A2A 1.0 specification (a2a-protocol.org, a2aproject/A2A v1.0.0), Atlassian's "remote agents in Jira" guide and the `rovo:agentConnector`, endpoint, remotes, trigger and SQL manifest references. **Unconfirmed** marks anything with no official source; each such point sits behind one function in `apps/remote/src/a2a` so a correction stays local.

## Transport

- JSON-RPC 2.0 over HTTPS at the Forge `endpoint` route (`/a2a/json-rpc`), with `streaming: true` in the manifest.
- Methods: `SendMessage`, `SendStreamingMessage`, `GetTask`, `CancelTask`, `SubscribeToTask` (Jira also polls `GetTask` for active tasks). Slash names (`message/send`) are A2A 0.3, which Jira no longer accepts.
- Every call carries `Authorization: Bearer <Forge Invocation Token>`, plus `x-forge-oauth-system`, and on message and task calls `x-forge-oauth-user`. Tokens are opaque, used only within the request, never stored or logged.
- `A2A-Version` may be missing; don't reject on it (unconfirmed whether Jira sends `1.0`).

## Shapes

- Message: `{messageId, role: "ROLE_USER" | "ROLE_AGENT", parts, contextId?, taskId?, metadata?}`. A part has exactly one of `text`, `data`, `url`, `raw`; **no `kind`**.
- Task: `{id, contextId, status: {state, message?, timestamp?}, artifacts?, history?}`; every Task NEXUS returns has a `status.message` (Jira shows it).
- States: `TASK_STATE_SUBMITTED`, `_WORKING`, `_INPUT_REQUIRED`, `_AUTH_REQUIRED`, `_COMPLETED`, `_FAILED`, `_CANCELED`, `_REJECTED`.
- `SendMessage` returns `result: {task}` (or `{message}`); `GetTask` and `CancelTask` return the Task itself.
- SSE: each `data:` line is a JSON-RPC response whose `result` has exactly one of `task`, `message`, `statusUpdate {taskId, contextId, status}`, `artifactUpdate {taskId, contextId, artifact, append, lastChunk}`. The first event is the `task`. There is no `final` flag: close the stream once the task is terminal or interrupted (input or auth required).
- Errors: `-32001` task not found, `-32002` not cancelable, `-32004` unsupported operation, plus the standard JSON-RPC codes.

## What arrives from Jira

A Jira-triggered message has `parts: [{text}, {data}]`; `data` holds `userAccountId`, `agentAccountId` (may be `"UNKNOWN"`), `invocationType` (`ISSUE_ASSIGNMENT`, `ISSUE_COMMENT_MENTION`, `ISSUE_WORKFLOW_ASSIGNMENT`, `ISSUE_MANUAL_TRIGGER`, `AUTOMATION`), `issue: {id, fields: {key, summary, description}}`, and `comment: {id, body}` for a mention. Rovo chat sends one text part and no data part. The site is the FIT's `app.installationId` (NEXUS's `siteId`), and `app.apiBaseUrl` is where Jira REST calls go.

| NEXUS invocation | From |
|---|---|
| `assign` | `ISSUE_ASSIGNMENT`, `ISSUE_MANUAL_TRIGGER` |
| `mention` | `ISSUE_COMMENT_MENTION` (the comment body is the trigger text, E2.5) |
| `transition` | `ISSUE_WORKFLOW_ASSIGNMENT`, `AUTOMATION` |
| `chat` | no data part |

Context rules: a new request has no `contextId`, so NEXUS creates one and a new task. A chat follow-up carries the `contextId` and no `taskId`, and goes to that context's active task. After a rejected, canceled or failed task, Jira reuses the `contextId`, and NEXUS starts a new task. Jira doesn't poll `INPUT_REQUIRED` tasks.

## Approvals in the agent panel

A2UI cards in Jira are **unconfirmed** (announced, not documented for `rovo:agentConnector`). NEXUS therefore:

1. Sends an A2UI approval surface (`https://a2ui.org/a2a-extension/a2ui/v1.0`, a `data` part with `metadata.mimeType: "application/a2ui+json"`) **only** when the incoming message advertises `metadata.a2uiRendererCapabilities`. The button event carries `{planId, planHash}`.
2. Otherwise asks in text, with the task `INPUT_REQUIRED`: "Reply **approve** to run plan `1a2b3c4d`, or **reject** with a reason."
3. Always offers Approve and Reject in the NEXUS issue panel (C2), which is where named approvers decide.

A reply counts as an approval only from a verified account: the user token's `/rest/api/3/myself`, or the test token's account in test mode. It must be the requester (when policy allows self-approval) or a listed approver, for the plan hash that was shown (E12.3).

## Forge manifest pieces

```yaml
modules:
  rovo:agentConnector:
    - key: nexus-agent
      name: NEXUS
      description: Plans, approves, runs and receipts deploys.
      icon: resource:assets;icons/nexus.svg
      productContexts: [jira]
      protocols:
        agent2Agent:
          version: "1.0"
          jsonRpcTransport: { endpoint: a2a-endpoint, streaming: true }
  endpoint:
    - key: a2a-endpoint
      remote: nexus-cloud
      route: { path: /a2a/json-rpc }
      auth: { appSystemToken: { enabled: true }, appUserToken: { enabled: true } }
remotes:
  - key: nexus-cloud
    baseUrl: https://nexus.example.com
    operations: [compute]
```

FIT checks: JWKS `https://forge.cdn.prod.atlassian-dev.net/.well-known/jwks.json` (cached; refetched on an unknown `kid`, E10.2), `iss = "forge/invocation-token"`, `aud = "ari:cloud:ecosystem::app/<FORGE_APP_ID>"`, plus `exp`. Forge SQL can't be reached from the remote, so the Deployments page's SQL sync runs in a Forge function.
