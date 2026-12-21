# NEXUS

**Assign it. Approve it. Prove it.**

NEXUS is a Jira agent for deployments. Assign a work item such as "Deploy checkout 2.3 to staging"
to NEXUS, and it reads the item as you, turns it into one typed, checkable plan, places the work on
the greenest suitable servers, checks it against your policies, gets it approved by the right
person, runs it with signed jobs on your own servers, health-checks it, rolls it back if it fails,
and posts a signed, hash-chained receipt to the work item.

Built for Codegeist 2026 on Atlassian Forge. The product and technical specification is
[NEXUS-handbook.pdf](NEXUS-handbook.pdf) ([design.md](design.md) is its architecture of record).

## What is in this repository

| Folder | What | Language |
|---|---|---|
| [`packages/contracts`](packages/contracts) | Every boundary's types (TypeBox) → JSON Schema → generated Go structs; canonical JSON, plan hashes, signatures; OpenAPI | TypeScript, Go |
| [`apps/remote`](apps/remote) | NEXUS Cloud: A2A server, orchestrator, context reader, planner, policy and approvals, EcoRoute, ledger, Jira writer, panel API | TypeScript (Node 24, Fastify, Postgres) |
| [`services/fleet`](services/fleet) | Fleet service: deterministic expansion, run locks and caps, signed jobs, node CA and enrolment, run events | Go |
| [`node-agent`](node-agent) | Node agent: verifies and runs signed steps on Linux servers; systemd, cron, container and dev runtimes; traffic switching | Go |
| [`apps/forge`](apps/forge) | Forge app: Rovo agent connector, issue panel, Deployments page, Settings and onboarding, triggers | TypeScript (UI Kit) |
| [`demo`](demo) | Demo services in three runtimes, the demo pack, golden scenarios, and the end-to-end harness | Node, Python, shell, TypeScript |
| [`deploy`](deploy) | Compose fragments, Postgres roles, the fleet's sandbox nodes, the customer-managed installer | YAML, SQL, shell |
| [`docs`](docs) | Architecture, APIs, A2A notes, the implementation plan and decisions | Markdown |

## Quick start (local, no Jira needed)

Needs Docker with Compose, Node 22.12+ (24 recommended) and npm 11 (`npx -y npm@11`). Go is
optional: Go tooling runs in the `golang:1.27` container when it is not installed.

On Windows, run these commands from WSL2 with Docker Desktop's WSL integration enabled. The
development stack is started with `npm run dev:up`; there is no `npm run dev` script.

```bash
npx -y npm@11 install
```

```bash
npm run dev:secrets
```

```bash
npm run dev:up
```

```bash
npm run e2e
```

`dev:secrets` writes `.env` with fresh random secrets (git-ignored, mode 600). `dev:up` builds and
starts Postgres, the cloud service, the fleet, an artifact server and three sandbox node agents.
`e2e` plays Jira against the stack over A2A with test tokens and runs the golden scenarios end to
end: approval in chat, scheduled for the greenest window, urgent, freeze refusal, prompt-injection
refusal, health-check failure and rollback, approver rejection, named approval, then security checks.

## Commands

| Command | What it does |
|---|---|
| `npm run build` | Builds the contracts, the cloud service and the harness |
| `npm run typecheck` | Type-checks every workspace |
| `npm run check` | Biome lint and format check |
| `npm test` | Unit and contract tests (TypeScript) |
| `npm run test:integration` | Cloud integration tests against Postgres (needs `TEST_DATABASE_URL`, see setup.md) |
| `npm run go:test`, `go:vet`, `go:fmt` | Go tests, vet and gofmt for the contracts, fleet and node agent |
| `npm run contracts:gen`, `contracts:check` | Regenerate schemas and Go structs; fail on drift |
| `npm run dev:up`, `dev:down` | Start and stop the local stack |
| `npm run e2e -- --only DEMO-6` | Run chosen golden scenarios |

## Documentation

- [docs/architecture.md](docs/architecture.md): the three tiers, request-to-receipt sequence, task
  states, security model.
- [docs/api.md](docs/api.md): every API and where its contract lives.
- [setup.md](setup.md): local development, managed deployment and customer-managed (on-prem) install.
- [docs/implementation-plan.md](docs/implementation-plan.md): what this build added and the
  decisions (D16 to D28) it took.
- [docs/build-report.md](docs/build-report.md): what was built and verified, with test results.
- [docs/a2a-notes.md](docs/a2a-notes.md): how Jira's agent connector talks A2A 1.0.
- [packages/contracts/README.md](packages/contracts/README.md): contract rules, the fleet and node
  protocols, expansion and ToolResult tables.
- [edge-cases.md](edge-cases.md), [agent.md](agent.md), [contribution.md](contribution.md),
  [plan.md](plan.md), [build.md](build.md): the team's edge cases, coding-agent rules, workflow and plan.

## Local implementations (clearly labelled)

Where a real integration needs credentials or infrastructure that a laptop does not have, NEXUS
ships an adapter for the real thing and a labelled local implementation. Each is named on every plan
and receipt that used it. The fixture context reader, the local Jira sink, test tokens and every
`STUB_*` switch are refused in production; the rule planner and replayed carbon data may run there,
and stay labelled.

| Integration | Real adapter | Local implementation | Switch |
|---|---|---|---|
| Jira and Confluence context | REST as the requester | Fixtures from `demo/golden` (`origin: fixture`) | `STUB_CONTEXT=1` |
| Planner | Anthropic Claude via tool use | Rule-based planner (`engine: rules`) | empty `ANTHROPIC_API_KEY` |
| Carbon intensity | An adapter interface only: no live provider is bundled yet, and `CARBON_SOURCE=live` is refused | Replayed profiles from `demo/carbon` (`source: replay`) | `CARBON_SOURCE=replay` |
| Jira comments | REST as the app, with an outbox | Local sink, readable at `/panel/v1/test/comments` | `NEXUS_TEST_MODE=1` |
| Forge identity | Forge Invocation Token (JWKS) | HMAC test tokens | `NEXUS_TEST_MODE=1` (refused in production) |

## Status and known limitations

The local stack runs every golden scenario end to end on real signed jobs: approval in chat,
scheduling for the greenest window, urgent deploys, freeze and prompt-injection refusals,
health-check failure with rollback, named approval, rejection, and the security checks.
[docs/build-report.md](docs/build-report.md) records the test runs and their results.

Not done or not verified yet:

- **Forge app.** It is built, manifest-validated and render-tested, but this checkout's manifest
  still has the placeholder app ID and the app has not been deployed to a Jira site. The owner may
  have registered the shared app elsewhere; merge its approved ARI into this checkout before any
  deployment. The local console stands in for its surfaces.
- **Claude planner, Jira and Confluence REST.** These are tested against fake clients only. End-to-end
  runs use the rule planner, the fixture context reader and the local comment sink.
- **Carbon data.** No live provider is bundled; plans use replayed profiles.
- **One environment per node (D28).** Jobs and the node inventory carry no environment yet, so each
  node is enrolled for exactly one environment. Carrying the environment through jobs is the next
  contract change.
- **Node removal.** There is no API to remove one node. Re-enrolling under the same name replaces
  it, and deleting a site revokes all its nodes.
- **Sandbox baseline.** The fleet records a site's sandbox baseline but never deploys it (D16).
- **Node runtimes.** The systemd, cron and container managers are unit-tested. The end-to-end nodes
  use the development-only supervised runtime inside containers.
- **Customer-managed install.** The node installer is tested in a container with systemd stubbed,
  not on a real systemd host. The cloud service and fleet ship as container images; there is no
  packaged installer for them.

## Licence

Apache-2.0.
