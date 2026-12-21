# Build guide

The order to build NEXUS in, from setup to submission, as steps rather than dates. [plan.md](plan.md) keeps the deadlines and the owners. This file keeps the order.

How to read it:

- **Stages run in order.** Steps inside a stage run in parallel across lanes, unless a step names what it needs. The one exception is stage 8, which runs alongside stage 7.
- **Most stages end in a gate:** a live run that the whole team watches. The next stage's work waits until the gate passes.
- **Proposed** marks additions from the Dec 7 review that aren't in the scope list yet. In step 0.4 the team accepts or rejects each one, and cuts something for each one it accepts, as [plan.md](plan.md#scope) requires.
- **Edge-case IDs** in brackets, such as (E7.1), point to [edge-cases.md](edge-cases.md). Each fix ships with the test that row names.

The only fixed dates are external: submission by Dec 21 (the deadline is Dec 23 at 01:30 IST), and keeping everything running through judging (Jan 5 – Feb 3, 2027) until the winners are announced.

## Stage 0 · Decide what blocks everyone

| Step | Owner | Do | Done when |
|---|---|---|---|
| 0.1 | M2, M1, M4, M5 | Answer the eight open questions in plan.md. Most were due on Dec 6, so any answer still unknown switches to its fallback now, as plan.md's own rule says | Every row reads Answered or Fallback, and the contracts match |
| 0.2 | Team | Fill in the names, the Representative, the stand-up time and the on-call pair | No `_name_` left in plan.md |
| 0.3 | M2, M4 | Pick the container host, managed Postgres, LLM provider and carbon data provider. Check that the carbon licence allows showing its data in a public video | Written in plan.md's decisions |
| 0.4 | Team | Accept or reject each Proposed item in [stage 8](#stage-8--competitive-additions-proposed). Suggested cuts to make room: move the Ready to deploy transition trigger and the blue-green strategy to P1. Keep @mention if the spike shows that Jira sends it to agents with no extra work | plan.md's scope list is updated |
| 0.5 | M2 | Settle the contract questions the review found: one action per plan or several (E4.4), whether any approver or all must approve (E5.2), how long a plan stays approvable (E1.5), and the missing end states (E1.1 to E1.3) | Contracts v1.1 tagged |
| 0.6 | M5 | Choose the final name, at most 30 characters, after a Marketplace and trademark search | The name is in the manifest |

**Gate 0:** every decision is recorded, and the contracts are tagged.

## Stage 1 · Set up the team (M1, once)

Full detail is in [setup.md](setup.md#one-time-team-setup-m1). M1 first does steps 2.1, 2.2, 2.3 and 2.6 of stage 2.

1.1. Create the team repo from Atlassian's `explore-forge-remote-agent` starter. Keep its `LICENSE`, its notices and its folder names.

1.2. In `secretspec.toml`, rename the project to `nexus`.

1.3. Register the one shared app once only, using the app owner's approved Forge CLI workflow from
`apps/forge`. This checkout has no `scripts/register.sh`. Verify the generated app ARI in
`apps/forge/manifest.yml` and commit that change through a pull request. Never register another app.

1.4. Rename the starter's agent and keys in the manifest. The agent's name is at most 30 characters.

1.5. Share the app ID (the UUID at the end of the manifest's app ARI), and add every teammate as a contributor in the developer console.

1.6. Check `.gitignore`. Turn on branch protection, and add `CODEOWNERS` with real GitHub handles, a pull request template, and CI that runs the build, checks, tests, contract tests and the goldens on stubs.

1.7. Add `CLAUDE.md` (containing `@agent.md`) and `AGENTS.md` (pointing to agent.md).

1.8. Create the build project on the shared Jira site, with these steps as its work items.

**Done when:** a teammate can clone the repo, and CI runs on a one-line pull request.

## Stage 2 · Set up each laptop (everyone)

Full detail, and the reason for each step, is in [setup.md](setup.md#personal-setup-everyone).

2.1. Install the tools: Node 24 (`nvm install` in the repo), npm 11.17.0, the Forge CLI, cloudflared, SecretSpec, yq, git and Docker. M3 also needs Go.

2.2. Sign in to Forge, then check who you are signed in as:

```bash
forge login
```

```bash
forge whoami
```

2.3. Get your own Jira site:

```bash
forge site provision
```

2.4. Ask M1 for contributor access to the shared app.

2.5. Clone into the worktree layout:

```bash
mkdir -p ~/code/nexus-wt && cd ~/code
```

```bash
git clone <team-repo-url> nexus
```

2.6. Keep your values in your system keyring:

```bash
secretspec config global init
```

2.7. Create your personal Forge environment, from `apps/forge`:

```bash
forge environments create
```

Enter `dev-<you>` when prompted.

2.8. Set the personal Jira site, Forge environment and shared app ID only through the app owner's
approved workflow. The documented `scripts/env-var-set.sh` helper is not present in this checkout;
do not guess at deployment configuration or put credentials in `.env`.

2.9. Build and test: `nvm use`, `npm install`, `npm run tools:check`, `npm run build`, `npm test` and `npm run check`. If any of them fail on a fresh `main`, tell the team before you change anything.

2.10. Live Forge/Jira sessions are not currently supported by this checkout. The documented
`session:start` commands, tunnel runner and environment helpers are absent. The local Compose demo
uses test tokens and fixture context; it is not a live Jira integration.

**Done when:** local build and test checks pass. Track live Jira readiness separately until the
app owner provides a reviewed, implemented deployment workflow and verifies it end to end.

From then on, start every task in its own worktree, from `~/code/nexus` ([contribution.md](contribution.md#start-a-task)):

```bash
git worktree add --no-track -b m2/policy-engine ../nexus-wt/m2-policy-engine origin/main
```

## Stage 3 · Stand up the infrastructure (M2 and M3)

None of this is in setup.md yet. Do it alongside stage 2.

| Step | Owner | Do | Done when |
|---|---|---|---|
| 3.1 | M2 | A container host for the cloud service, with a stable HTTPS URL per environment (staging and production), and a managed Postgres with daily backups. The model key, HMAC secret, fleet signing key and carbon key go in the host's secret store. `NEXUS_TEST_MODE` is never set | `GET /healthz` answers over HTTPS in both environments |
| 3.2 | M3 | The sandbox fleet: three small VMs in two regions with clearly different grids (one in the EU), plus a gateway VM. Install Docker, time sync (chrony) and the node agent as a systemd service | Three nodes and the gateway send heartbeats |
| 3.3 | M3 | **Decide how the gateway reaches the app containers (E7.1).** Nodes accept no inbound connections, yet the gateway proxies to them. Use a private network between the gateway and the nodes (WireGuard, or the cloud's private networking), or allow only the gateway's IP to reach a host-port range that the node agent assigns. Write the choice into C9 | From the gateway, a container on every node answers. From anywhere else, nothing does |
| 3.4 | M3, M5 | A container registry without anonymous pull limits. Push checkout 2.2, 2.3 and 2.4, payments 1.8 and suite 4.2, and pre-pull them on every node (E7.5) | Every node starts every image with its outbound network cut |
| 3.5 | M2 | An uptime monitor, error tracking, structured logs, and billing alerts on every paid service (E11.1) | A test alert reaches both on-call people |

**Gate 3:** the hosts and nodes are up, and reachable only in the intended ways.

## Stage 4 · Contracts and stubs

| Step | Owner | Do | Done when |
|---|---|---|---|
| 4.1 | M2 | Scaffold `packages/contracts` from the frozen types: TypeScript types, JSON Schemas generated in CI, Go structs generated from the schemas, and OpenAPI for C2 and C8 | Tagged `contracts/v1.x`, and CI fails when the generated files drift |
| 4.2 | Each provider | A stub of every contract, behind its switch. M1: a fixture `readContext()` (`STUB_CONTEXT=1`). M2: a mock panel API. M3: a fake fleet that replays success, rollback, failure and slow runs (`STUB_FLEET=1`). M4: a fixed `decide()` and an in-memory ledger (`STUB_ECOROUTE=1`, `STUB_LEDGER=1`) | Each stub serves its contract's examples |
| 4.3 | M5 | Goldens DEMO-1 to DEMO-7 (context, nodes, pinned carbon, expected result), and the harness CLI | The harness runs the goldens against the stubs |
| 4.4 | M5, M2 | **Proposed.** A paraphrase set: about 40 ways people might word the seven requests, each with its expected actions (E4.1) | It runs in CI next to the goldens |

**Gate 4:** DEMO-1 walks every hop on stubs, in CI.

## Stage 5 · Build each lane

All five lanes work in parallel against the stubs. Each row is one worktree and one pull request, or a few.

### M2 · Agent core and AI

| Step | Build | Done when |
|---|---|---|
| 5.M2.1 | The A2A server with durable tasks: each transition is committed before its event is sent, and `SubscribeToTask` replays from Postgres | Killing the service mid-task loses nothing |
| 5.M2.2 | The orchestrator, with the full state table including the new end states (E1.1 to E1.3), one active task per work item (E2.1), a queue at the run limits (E2.2), and a Rovo chat start with no work item asking which one (E2.4) | A unit test for every transition, the new ones included |
| 5.M2.3 | The planner: tool calling with the `Action` schema, ticket text inside a marked data block, one retry, then clarify or unsupported. Aliases for environments and versions (E4.1), a check that the version exists (E4.2), a question when a rollback names no version (E4.5), and handling for model failures (E4.7) | DEMO-1 to DEMO-5 and the paraphrase set pass |
| 5.M2.4 | The policy engine: pure, ordered rules. Automation requesters are never self-approvable (E2.3). Production with no approver (E3.8), or with only the requester as approver (E5.1), is denied. An allowlist denial says which services the sandbox runs (E9.3) | Every rule has a passing and a failing test |
| 5.M2.5 | Approvals on the card and in the panel, bound to the plan hash. An approval counts only on a verified call (E12.3), a repeated click is idempotent (E1.7), plans expire (E1.5), and policy runs again before a scheduled start (E6.7) | DEMO-1 and DEMO-7 pass, and approving an expired plan returns 409 |
| 5.M2.6 | The panel API (C2's agent endpoints) and the lifecycle handler (C3), with the JWKS cached and fetched again on an unknown key ID (E10.2), and every lookup scoped to the token's site (E12.2) | Contract tests pass against the OpenAPI |

### M1 · Forge app and Atlassian integration

| Step | Build | Done when |
|---|---|---|
| 5.M1.1 | The manifest: `rovo:agentConnector`, the issue panel, the Deployments project page, the Settings admin page, the scheduled trigger, the lifecycle triggers, the graph connector and the final scopes | Deploys to your environment with no lint errors |
| 5.M1.2 | The context reader: the work item and its ADF description (E3.3), links and incidents, freezes (E3.5, E3.6), runbook health checks as paths only (E12.1), residency, approvers, the inaccessible list, and the numeric issue ID next to the key (E3.1) | `readContext()` matches all seven golden contexts |
| 5.M1.3 | The Jira writer and outbox: dedupe keys, 429 not counted as a failure (E8.4), and no more retries after a 404 (E3.2) | A scheduled run's receipt reaches its work item |
| 5.M1.4 | The issue panel: the plan, Approve and Reject, Run now, Cancel for scheduled and handed-off plans (E7.10), and polling that backs off (E10.1) | Works on the mock panel API, in light and dark themes |
| 5.M1.5 | Settings and Create demo project: safe to run twice, handles a taken project key and missing issue types (E9.2), shows when the sandbox isn't attached (E9.1), and maps a status for the transition trigger (E2.6) | Runs twice on a fresh site with no errors and no duplicates |
| 5.M1.6 | The Deployments page: a Forge SQL sync with idempotent inserts, which moves its cursor only after a page commits (E8.2) | It matches `GET /deployments` after a sync that was forced to fail halfway |

### M3 · Fleet and nodes

| Step | Build | Done when |
|---|---|---|
| 5.M3.1 | The fleet API (C8): nodes, a pure `expand`, runs with the plan-hash check, cancel, start-now, sandbox attach and site delete | Contract tests pass |
| 5.M3.2 | The node agent (C9): enrolment, long-polling for jobs, signature, allowlist and `notAfter` checks with a clock tolerance (E7.8), events with `seq`, and resending them after a reconnect | A node runs a signed job with no inbound port open |
| 5.M3.3 | The steps: pull with retries (E7.5), start beside the old version, health checks on paths only, switch traffic, stop the old version, and roll back. Proposed: a short bake window after the last switch (E7.4) | checkout 2.3 deploys, and 2.4 rolls back on its own |
| 5.M3.4 | Scheduling: `notBefore`, asking the orchestrator to re-place a run whose node is offline (E6.6), and keeping clear of the nightly reset window (E6.8) | Scheduled runs start within a minute of `notBefore` |
| 5.M3.5 | Limits and locks: per-site and fleet-wide caps with a queue position (E7.6), one run at a time per site, service and environment (E7.2), and a clear failure when the gateway is down (E7.3) | Ten sites running two runs each finish with no failures caused by the load |
| 5.M3.6 | The nightly reset, skipping sites that have a run due soon | Every site's baseline comes back |

### M4 · EcoRoute, ledger and graph

| Step | Build | Done when |
|---|---|---|
| 5.M4.1 | The carbon client: live intensity and forecasts for both grid zones, a snapshot cache, a staleness rule (E6.5), and replayed data labelled as replay | Every plan says where its numbers came from and how old they are |
| 5.M4.2 | `decide()`: constraints and modes, normalisation that survives equal values (E6.1), deadlines that have passed or can't be met (E6.2, E6.3), the forecast horizon (E6.4), and CPU estimates from successful runs only (E6.9) | DEMO-2 and DEMO-3 get different decisions, each with reasons a person can check |
| 5.M4.3 | The ledger: SCI estimates and actuals, audit IDs, one chain per site with serialised appends (E8.1), `verifyChain()`, and sample data flagged | Two saves at the same moment still leave one valid chain |
| 5.M4.4 | Receipt rendering as ADF and as Markdown, with a size cap (E8.3) | DEMO-1's receipt renders both ways |
| 5.M4.5 | The roll-up and feed endpoints | They serve the Deployments page |
| 5.M4.6 | The graph connector: Deployment and Test run objects, linked to their work items | They show in the Teamwork Graph once an admin turns the connector on |

### M5 · Demo, quality and story

| Step | Build | Done when |
|---|---|---|
| 5.M5.1 | The demo images, behaving as design.md describes | checkout 2.4 fails `/healthz` from 10 seconds after it starts |
| 5.M5.2 | The demo pack (C13), with dates relative to setup (E11.3) | A site installed late in judging still has an active freeze |
| 5.M5.3 | The harness against a real site, with switches that inject the P0 faults from edge-cases.md | Each P0 edge case has a run that proves it |
| 5.M5.4 | A first draft of the testing instructions, written for a stranger, including how to check that Rovo and agents are turned on (E2.7) | A teammate from another lane follows it without help |

## Stage 6 · Join the parts, one seam at a time

Each step replaces one stub with its real part. When a seam fails, fix its contract first, then the code.

| Step | Seam | Done when |
|---|---|---|
| 6.1 | M2 and M3: runs and run events | A real run streams into the agent panel |
| 6.2 | M1 and M2: the panel and approvals | Approving in the issue panel resumes the task |
| 6.3 | M3 and M5: demo images on the nodes | 2.3 deploys through the gateway, and 2.4 fails and rolls back |
| 6.4 | M2 and M4: placement and receipts | A real `decide()`, a chained receipt and its comment |
| 6.5 | M1 and M2: the real context reader | DEMO-1 to DEMO-3 match their goldens |

**Gate 6:** DEMO-1 runs end to end on the shared site with no stubs left. Scopes are final after this gate.

## Stage 7 · Finish P0 and harden

| Step | Owner | Do | Done when |
|---|---|---|---|
| 7.1 | M2, with each owner | DEMO-2 to DEMO-7 on the real parts: scheduled, urgent, frozen, injection, rollback, and named approver with the hand-off | Each golden passes on the shared site |
| 7.2 | M2, M5 | Cancel, clarify, reject and expiry, including a new DEMO-8 in which the approver rejects (E1.1) | Their goldens pass |
| 7.3 | M4, M1 | The Teamwork Graph connector live, and the Rovo chat question answered with links | Seen in Atlassian Search and in Rovo on the shared site |
| 7.4 | Each owner | Every P0 row in edge-cases.md, each with its test | The harness's fault runs pass |
| 7.5 | M2 | Timeouts and retries everywhere, and model budgets per site per day as well as per month (E10.4) | 50 runs in a row with no stuck task |

**Gate 7:** all goldens and the paraphrase set pass 3 runs out of 3 on a fresh site, and a teammate who didn't build it uses every surface without help.

## Stage 8 · Competitive additions (Proposed)

These start after Gate 6, alongside stage 7, for anyone whose stage 7 work is done. When the two compete for time, stage 7 wins. They're ordered by value for the effort, and each one stands alone, so stop wherever time runs out.

| Step | Addition | Owner | Scores on | Done when |
|---|---|---|---|---|
| 8.1 | **EcoRoute modes.** Green, Balanced and Fast presets, taken from the idea doc's weights, and a table in the plan showing what each mode would pick and why | M4 | Innovation, Design, Presentation | DEMO-2 shows a different choice per mode, with reasons a person can check |
| 8.2 | **Rovo actions that other agents can call:** get a receipt, check a freeze, what changed, and a dry-run plan. They also answer the P0 Rovo chat question, so they replace work rather than add it | M2, M1 | Best Agents bonus, Technological implementation | Another Rovo agent calls each action and gets the same answer the issue panel shows |
| 8.3 | **Dry run.** "What would NEXUS do?" reads, plans, places and checks policy, then stops before approval | M2 | Technological implementation, Design | A judge can try a freeze, a residency rule and an urgent incident without running anything |
| 8.4 | **Change brief from the Teamwork Graph.** What's in this version (linked pull requests and commits), who owns the service, its recent incidents and its last deploy's outcome, shown on the plan and feeding the risk level | M1, M4 | The theme, Innovation, Teamwork Graph bonus | DEMO-1's plan lists the changes and owners, with links, read through the Teamwork Graph API. Depends on open question 8 |
| 8.5 | **Audit export.** A CSV of receipts with their chain status, and a Verify chain button on the Deployments page | M4, M1 | Potential impact: change-management evidence for SOC 2 and ISO 27001 audits | The export opens in a spreadsheet, and editing a stored receipt makes Verify fail |
| 8.6 | **A measured baseline.** Flexible runs placed by EcoRoute, compared with "run now on the nearest node": grams saved and deadlines missed | M4, M5 | Presentation, Potential impact | A chart and a method note for the video and the Devpost page |
| 8.7 | **MCP tools** through `rovo:mcp` (in Preview), with an open-source skill.md: the read actions, plus a "request a deploy" tool that creates a work item assigned to NEXUS, so coding agents go through the same approvals as people | M2 | MCP bonus, Innovation | A request from Claude Code or Cursor lands in Jira, is approved there, and the receipt comes back |
| 8.8 | Bitbucket Pipelines as a typed action (already P1) | M1, M2 | Potential impact | A pipeline run is planned, approved and receipted like a deploy |
| 8.9 | Bring your own server (already P1) | M3 | Technological implementation, Potential impact | A one-line install enrols a VM with a short-lived token |

Leave out a Marketplace listing: it stops install-link sharing during judging, and an entry wins one bonus at most. Also leave out mesh networking, multi-hop paths, Windows nodes and billing.

## Stage 9 · Freeze and go to production

9.1. Feature freeze. After this, only fixes, the video and the Devpost page.

9.2. M1 deploys production from `main`. From `apps/forge`:

```bash
REMOTE_BASE_URL=https://<production-cloud-host> forge deploy --environment production
```

```bash
forge install --upgrade --site <shared-site>.atlassian.net --product jira --environment production --non-interactive
```

9.3. M1 makes the production install link in the developer console, and someone outside the team tests it on a clean site.

9.4. M5 runs a fresh-install test using only the testing instructions. The first deploy lands within 5 minutes of installing.

9.5. M2 sets budgets and alerts that cover the whole judging window (E11.1).

**Gate 9:** two fresh-install tests pass on the frozen build.

## Stage 10 · Story and submission

10.1. M4 measures the video's three numbers on the demo fleet, each with a method note: time from assignment to a verified deploy, the share of changes with complete evidence, and carbon saved on flexible jobs compared with the baseline (8.6).

10.2. M5 writes the script around the five judging criteria, which count 20% each:

| Beat | Shows | Criterion |
|---|---|---|
| The problem: small teams with no platform team, approving changes in chat with no evidence | Who it's for and why it matters | Potential impact |
| Install, Create demo project, Settings | A complete product | Design |
| DEMO-1: assign, plan, approve, run, receipt | A real system, not a slideshow | Technological implementation |
| DEMO-4's freeze and DEMO-5's injection, both refused | Shipping with confidence | Technological implementation |
| DEMO-2 with the modes table (8.1) | Something new | Innovation |
| DEMO-6's rollback, then the receipt in Rovo, the graph and the Deployments page | Proof where the work lives | Design |
| The three numbers | Evidence | Presentation |

Keep it under 4:45, with no third-party trademarks and no copyrighted music. Word the scheduling beat so live carbon data can't contradict it later (E11.2).

10.3. Record on the frozen build, and publish it on YouTube as public.

10.4. The Devpost page:

- Category: Apps for Software Teams.
- Bonus prizes: Best Agents, plus Teamwork Graph if 8.4 shipped and Atlassian MCP if 8.7 shipped. An entry wins one bonus at most, but entering every prize it qualifies for gives it more chances.
- The tech explanation: which Forge modules it uses, what runs outside Atlassian and why, and what data leaves Atlassian.
- The install link and the testing instructions.

10.5. The Representative submits a complete draft early, then the final entry, with every teammate on it.

## Stage 11 · During judging

- Production stays frozen. Fix in staging, and if production breaks, restore the submitted version.
- Run a fresh-install test every week, watch the alerts, and answer judges' questions on Devpost within a day.
- Keep the cloud service, database, fleet, model credits and carbon data running until the winners are announced, around Feb 15, 2027.
- Add no licensing to the manifest and no Marketplace listing until judging ends.
