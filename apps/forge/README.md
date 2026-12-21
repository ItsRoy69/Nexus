# NEXUS Forge app (`apps/forge`)

The Jira side of NEXUS: a Rovo agent (A2A), an issue panel, a Deployments project page, an admin
page and three Forge functions. The UI decides nothing. Every action goes to the NEXUS cloud's C2
panel API, which checks the Forge invocation token and authorises the action.

**Status: not deployed.** This app has not been deployed to, or installed on, any Jira site. Its
screens have only been rendered in tests, through the real `@forge/react` reconciler with a fake
host bridge, never inside a Forge host.

## Modules

| Module | Key | What it does |
| --- | --- | --- |
| `rovo:agentConnector` | `nexus-agent` | NEXUS as a Rovo agent over A2A 1.0 JSON-RPC with streaming. The cloud serves it at `/a2a/json-rpc` (`a2a-endpoint`). |
| `jira:issuePanel` | `nexus-issue-panel` | Live progress for the work item (polls C2 every `pollAfterSec`), the plan and its steps, risk, blast radius and plan hash. Approve and reject appear only when the cloud says the viewer may. Also run now, cancel, status lines, placement, carbon and receipts. |
| `jira:projectPage` | `nexus-deployments` | Receipts from C2 `/deployments` with filters and cursor paging, a roll-up by fix version, the ledger check and the receipt viewer. |
| `jira:adminPage` | `nexus-admin` | Settings, saved with an optimistic version. Infrastructure: node health, enrolment tokens, the sandbox and the demo project. Integrations. |
| `scheduledTrigger` | `nexus-sync` | Every five minutes it posts, as the app, any outbox comments the cloud couldn't post, then copies new receipts into Forge SQL. |
| `trigger` | `nexus-lifecycle` | Tells the cloud (C3 `POST /forge/v1/lifecycle`) when the app is installed or upgraded. |
| `preUninstall` | `nexus-pre-uninstall` | Tells the cloud the app is being uninstalled. |
| `sql` | `main` | Forge SQL (MySQL) tables `receipts`, `sync_state` and `outbox_posted`. The migrations are in `src/backend/sql-store.ts`. |

## Placeholders and sign-off

- **`app.id`** is still a zero-UUID placeholder in this checkout. The app owner may have registered
  the shared app elsewhere; merge its approved ARI from the owner into this manifest before any
  deployment. Never run `forge register` from this work.
- **`REMOTE_BASE_URL`** is a manifest environment variable that sets the remote's `baseUrl` at
  deploy time. Its default, `https://unconfigured.invalid`, never resolves. It must be set to a
  reachable HTTPS NEXUS cloud URL before deployment. This checkout has no session/tunnel runner to
  set it. For customer-managed mode, it must be the customer's own NEXUS URL.
- **Scopes, egress and the remote need the team's sign-off before any deploy.** The proposed
  scopes are `read:jira-work`, `write:jira-work`, `read:jira-user`,
  `read:confluence-content.all` and `search:confluence`. Egress is the `nexus-cloud` remote only,
  for both backend and client.

## Layout

- `src/shared`: the typed C2 client (every route in the C2 table), the transport interface, error
  mapping to the contracts' `ErrorBody`, and query and path helpers.
- `src/viewmodels`: pure state-to-view logic, such as labels, formatting, filters, settings
  validation and edits, and error messages.
- `src/frontend`: the UI Kit screens (`issue-panel`, `deployments`, `admin`) and the
  `@forge/bridge` transport.
- `src/backend`: the Forge functions, which are:
  - the `@forge/api` `invokeRemote` transport with the contracts' full response check
  - the outbox drain and the Jira comment poster
  - the SQL store and the receipt feed sync
  - the lifecycle handlers
- `static/assets`: the app icon.
- `test`: vitest. The UI tests render the real screens with the real C2 client over a scripted
  transport.

## Commands

From the repo root, build the contracts first (the app imports `@nexus/contracts` from its
`dist`):

```bash
npm run build -w @nexus/contracts
```

```bash
npx tsc -p apps/forge/tsconfig.json --noEmit
```

```bash
npx biome check apps/forge
```

```bash
cd apps/forge && npx vitest run
```

Never run `forge register`, `forge deploy` or `forge tunnel` from this work (`agent.md`). Deploys
follow `setup.md`, after the sign-off above.

## Local implementations are labelled

The UI marks anything that isn't a production integration:

- fixture context
- replayed, stale or missing carbon data
- local planner, context or carbon engines named in a receipt
- the shared sandbox, which is for development only
- the demo project

The Integrations tab lists them all together.

## Known gaps

- The Deployments page reads C2 `/deployments` live, so the cloud applies project permissions and
  cursor paging. `design.md` says it reads Forge SQL. The SQL copy is synced, but no screen reads
  it yet.
- `from` and `to` on `/deployments` are sent as UTC timestamps: the start of the first day,
  inclusive, and the start of the day after the last, exclusive, both in the viewer's zone. The
  contracts don't specify this format.
- The demo project action only attaches an existing Jira project and approver (`POST
  /panel/v1/demo/attach`). It doesn't create the project, sample work items or Confluence pages.
- There is no Teamwork Graph connector module. The Integrations tab says so.
