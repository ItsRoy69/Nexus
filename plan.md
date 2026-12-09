# NEXUS plan

> **Assign it. Approve it. Prove it.**
> NEXUS is a working name. Sonatype Nexus already exists, so we pick a new name before anything is recorded (see [Decisions still to make](#decisions-still-to-make)).

This is the build plan for our Codegeist 2026 entry: dates, gates, owners, what each owner ships and by when, open questions, risks and how the team runs. Change it through a `docs/` pull request whenever a date, owner or answer changes, and tick a box only when the work is on `main` and passes on the shared site.

| Read next | For |
|---|---|
| [design.md](design.md) | How the system works: architecture, contracts, states, security, decisions |
| [setup.md](setup.md) | Getting a laptop, a Forge environment and a Jira site ready |
| [contribution.md](contribution.md) | Worktrees, branches, commits, pull requests, contract changes, freeze rules |
| [agent.md](agent.md) | Rules for AI coding agents working in this repo |

Source documents: the [build contracts](https://claude.ai/artifact/3osKv8RKNAdCoNgPPUzUt2) (they win on build details), the [product guide](https://claude.ai/artifact/RQ9oRPj7Kvq7C3T2koPQNJ) and the [review and win plan](https://claude.ai/artifact/WbSHZNDgFswqhFPKjaU42Y).

## The entry

| | |
|---|---|
| Hackathon | Codegeist 2026 |
| Category | Apps for Software Teams |
| Bonus prize | Best Agents, for the assignable agent (`rovo:agentConnector`). One entry can win one bonus only. |
| Deadline | Tue Dec 22, 2026 at 12:00 PT, which is Wed Dec 23 at 01:30 IST. **We submit on Mon Dec 21.** |
| Judging | Jan 5 – Feb 3, 2027. Winners around Feb 15, 2027. |
| Judges get | A production install link, a Create demo project button, a shared sandbox fleet and a video under 5 minutes (we script 4:30) |
| Hard rules | It must be a Forge app. The video is public on YouTube and under 5 minutes. No third-party trademarks or copyrighted music. |

## Key dates

All times are IST unless marked.

| Date | What happens |
|---|---|
| Wed Dec 2 – Fri Dec 4 | Spike. Gate: a work item reaches the agent in production on the shared site. |
| Sun Dec 6, 18:00 | Contracts v1 frozen: types, OpenAPI and the first goldens tagged |
| Mon Dec 7 | Every contract has a working stub. DEMO-1 walks every hop on stubs. |
| Tue Dec 8 | First hookups: runs (M2 + M3), panel approvals (M1 + M2), demo images on nodes (M3 + M5) |
| Wed Dec 9 | Placement and receipts (M2 + M4); real context reader (M1 + M2) |
| **Thu Dec 10** | **Gate: DEMO-1 end to end on the shared site, no stubs.** Scopes final. P1 work may start only after this passes. |
| Fri Dec 11 – Wed Dec 16 | Context and polish: DEMO-2 to DEMO-7, Teamwork Graph, demo setup, hardening |
| **Wed Dec 16** | **Gate: all seven scenarios pass 3 runs out of 3 on a fresh site.** First fresh-install test. Rough cut of the video. |
| Fri Dec 18 | Feature freeze. After this: bug fixes, the video and the Devpost page only. |
| Sun Dec 20 | Complete draft submitted on Devpost. Second fresh-install test. |
| **Mon Dec 21** | **Submit** (the Representative) |
| Tue Dec 22, 12:00 PT | Deadline (Wed Dec 23, 01:30 IST). Devpost allows edits until then. |
| Jan 5 – Feb 3, 2027 | Judging. Production stays frozen. Fresh-install test every week. |
| Mon Feb 1, 2027 | Forge starts applying a time to live to staging and development deployments. The judged build lives on production. |
| About Feb 15, 2027 | Winners announced. Only then do we turn things off. |
| About Mar 3, 2027 | Sites made with `forge site provision` on Dec 3 expire (they last 90 days). |

## Team

Write each person's name next to their lane. The rest of the repo uses the lane numbers.

| Lane | Name | Owns | Provides | Pairs with |
|---|---|---|---|---|
| M1 | _name_ | Forge app and Atlassian integration: manifest, scopes and triggers, issue panel, Deployments page, settings and Create demo project, Forge SQL, context reader, Jira writer and outbox, production deploys and the install link | C4, C11, the outbox endpoints of C2 | M2, on panel approvals |
| M2 | _name_ | Agent core and AI: A2A server with durable tasks, orchestrator, LLM planner, policy engine, approvals, panel API, lifecycle handler, Rovo chat answers. Merges every change to `packages/contracts`. | C1, C3, C5, C6, the agent endpoints of C2 | M1 on approvals; M4 on placement and receipts |
| M3 | _name_ | Fleet and nodes: fleet service, Go node agent, gateway switching, sandbox fleet of 3 VMs in 2 regions plus a gateway, per-site isolation, nightly reset, bring-your-own-server enrolment (P1) | C8, C9 | M5, on rollback |
| M4 | _name_ | EcoRoute, ledger and graph: carbon data, `decide()`, SCI estimates, hash-chained ledger, receipt rendering, roll-ups and feed, Teamwork Graph connector | C7, C10, C12, the ledger endpoints of C2 | M2 |
| M5 | _name_ | Demo, quality and story: demo images, demo pack, golden scenarios, end-to-end harness, testing instructions, measured numbers, video, Devpost page, QA | C13, C14, C15 | M3 |

| Role | Who |
|---|---|
| Representative: submits on Devpost and owns the rules checklist | _name_ (proposed: M5) |
| Merges `packages/contracts` | M2 |
| Deploys staging and production, owns the install link | M1 |
| On call during judging (two people get every alert) | _name_, _name_ |
| Participation swag (at most four people per submission) | _names_ |

## Scope

The scope list is the contract. Anything new needs a P0 item cut first.

**P0, must work for judges**

- Start from Jira: assign, @mention, move to Ready to deploy, or ask in Rovo chat.
- Read context as the invoking user: fields and links, incidents, Confluence freeze and runbook pages, Teamwork Graph goals.
- Plan with typed actions only, checked by the policy engine, with EcoRoute's choice of node and time, its reasons and its estimates.
- Approve on the agent's approval card, or in the NEXUS issue panel when a named approver is needed.
- Run on the sandbox fleet: deploy, run a test suite, schedule a flexible job, health-check and roll back.
- Prove it: a receipt on the work item, the issue panel, a Deployments project page and records in the Teamwork Graph.
- Settings, Create demo project, and a shared sandbox fleet attached to every install.

**P1, only after the Dec 10 gate passes**

- Bring your own servers, with a one-line install and a short-lived enrolment token.
- Typed actions that call existing pipelines, such as Bitbucket Pipelines or GitHub Actions.
- Path failover on latency or loss.

**Out of scope**

Mesh networking, Windows nodes, billing beyond the cost estimate on each receipt, a dashboard outside Jira, carbon numbers on network paths, and every other module from the original idea doc.

## Phases and gates

Each gate is a live run on the shared site that the whole team watches, not a status report. Record every gate run. A task that doesn't move the next gate waits.

A feature is **done** when its contract tests and the goldens that touch it pass in CI, it runs on the shared Jira site, and its owner has shown it at a gate.

### 1 · Spike · Dec 2–4

- [ ] Gate: a work item assigned by someone who isn't an app contributor reaches the agent in production on the shared site
- [ ] Spike answers written down in the repo (they feed the [open questions](#open-questions))

### 2 · Skeleton · Dec 5–10

Real parts replace stubs one pair at a time, so a failure points at a single contract. A seam that fails is fixed in its contract first, then in code.

| Date | Hookup | The check that proves it | Done |
|---|---|---|---|
| Dec 6, 18:00 | Contracts v1 frozen | Types, OpenAPI and the first goldens tagged | [ ] |
| Dec 7 | Stubs live for every contract | DEMO-1 walks every hop on stubs | [ ] |
| Dec 8 | M2 + M3: runs and run events | A real run streams into the agent panel | [ ] |
| Dec 8 | M1 + M2: panel and approvals | Approving in the panel resumes the task | [ ] |
| Dec 8 | M3 + M5: demo images on nodes | 2.3 deploys; 2.4 fails and rolls back | [ ] |
| Dec 9 | M2 + M4: placement and receipts | Real `decide()`, a chained receipt and its comment | [ ] |
| Dec 9 | M1 + M2: real context reader | DEMO-1 to DEMO-3 match their goldens | [ ] |
| **Dec 10** | **Gate: DEMO-1 end to end** | **On the shared site, with no stubs left** | [ ] |

Team setup, due Dec 7:

- [ ] Team repo forked from the starter, with its licence and notices kept (M1)
- [ ] One shared NEXUS app registered, its app ID committed on `main`, every teammate added as a contributor (M1)
- [ ] Everyone has a personal Forge environment and a personal Jira site, and has run a session on it ([setup.md](setup.md)) (everyone)
- [ ] Branch protection on `main`, `CODEOWNERS`, a pull request template and CI running build, check and test (M1, M2)
- [ ] `packages/contracts` v1 scaffolded from the frozen types and tagged `contracts/v1.0.0` (M2)
- [ ] Cloud service on a container host with a stable HTTPS URL, and a managed Postgres (M2)
- [ ] A Jira project for the build on the shared site, with the work below as work items (M5)

### 3 · Context and polish · Dec 11–16

| Date | Work | The check that proves it | Done |
|---|---|---|---|
| Dec 11–16 | DEMO-2 to DEMO-7, Teamwork Graph, Create demo project | Every golden passes on the real parts | [ ] |
| Dec 11–16 | Hardening: timeouts and retries, capped model budget, structured logs, error tracking, uptime monitor | 50 runs in a row finish with no stuck task, and a test alert reaches both on-call people | [ ] |
| Dec 11–16 | Design pass and Rovo chat entry | A teammate who didn't build it uses every surface without help | [ ] |
| Dec 16 | Script and rough cut | The cut is under 4:45 and the whole team has commented on it | [ ] |
| Dec 16 | Fresh-install test | A teammate's new site, following only the testing instructions; first deploy in under five minutes | [ ] |
| **Dec 16** | **Gate: all seven scenarios** | **3 runs out of 3 on a fresh site** | [ ] |

### 4 · Freeze and ship · Dec 17–22

- [ ] Dec 18: feature freeze. Only bug fixes, the video and the Devpost page after this. (everyone)
- [ ] Every fix runs the starter's scenario tests and all seven goldens, and they pass on the frozen build (M2)
- [ ] The video's three numbers are measured on the demo fleet, each with a method note and a source: time from assignment to a verified deploy, the share of changes with complete evidence, and estimated carbon saved on flexible jobs (M4)
- [ ] Final video recorded on the frozen build, public on YouTube, under 5 minutes (M5)
- [ ] Frozen build deployed to production; the install link tested on a clean site (M1)
- [ ] Devpost page complete, checked by a second teammate against the rules checklist (M5)
- [ ] Dec 20: second fresh-install test passes (M5)
- [ ] Dec 20: complete draft submitted (the Representative)
- [ ] Dec 21: entry submitted, with all five teammates on it (the Representative)

## What each owner ships

From the cards in the build contracts. Each owner keeps a stub of every contract they provide working until the real part lands.

### M1 · Forge app and Atlassian integration

By Dec 7:

- [ ] Fixture `readContext()` serving M5's golden contexts
- [ ] Issue panel and settings page running on M2's mock panel API

By Dec 10:

- [ ] The issue panel shows DEMO-1's plan, approval and receipt from the real API
- [ ] `readContext()` matches the goldens for DEMO-1 to DEMO-3
- [ ] Install, upgrade and uninstall reach the lifecycle endpoint
- [ ] Scopes final

By Dec 16:

- [ ] All three surfaces work in light and dark themes
- [ ] Create demo project runs twice on a fresh site with no errors and no duplicates
- [ ] `readContext()` matches all seven golden contexts
- [ ] A scheduled run's receipt reaches its work item through the outbox
- [ ] The production install link works for someone outside the team

### M2 · Agent core and AI

By Dec 7:

- [ ] Mock panel API generated from the OpenAPI examples
- [ ] DEMO-1 walks through every A2A state on stubs

By Dec 10:

- [ ] DEMO-1 runs end to end on the shared site
- [ ] Killing the service mid-task loses nothing; the task resumes from Postgres

By Dec 16:

- [ ] All seven goldens pass three runs out of three
- [ ] Named approval in the panel and the 45-minute hand-off both work
- [ ] Every policy rule has a passing and a failing test
- [ ] Rovo chat answers "What changed on checkout today, and who approved it?" with links

### M3 · Fleet and nodes

By Dec 7:

- [ ] Fake fleet on the C8 API, replaying success, rollback, failure and slow runs
- [ ] A node agent on one VM runs a signed job with no inbound port open

By Dec 10:

- [ ] A signed run deploys checkout 2.3, and a curl through the gateway shows the new version and its node
- [ ] checkout 2.4 fails its health check and rolls back on its own

By Dec 16:

- [ ] Three nodes in two regions plus the gateway, all sending heartbeats
- [ ] Two sites deploy at the same time without seeing each other's runs or containers
- [ ] Cancel works mid-run
- [ ] The nightly reset restores every site's baseline
- [ ] Scheduled runs start within a minute of `notBefore`

### M4 · EcoRoute, ledger and graph

By Dec 7:

- [ ] Fixed `decide()` and an in-memory ledger behind the real interfaces

By Dec 10:

- [ ] Live intensity for both sandbox grid zones, or replay labelled as replay
- [ ] DEMO-1's receipt renders as a Jira comment and as Markdown

By Dec 16:

- [ ] DEMO-2 and DEMO-3 get different decisions, each with checkable reasons
- [ ] `verifyChain()` passes, and fails when any stored receipt is edited
- [ ] Roll-up and feed serve the Deployments page
- [ ] Deployments and test runs show in the Teamwork Graph

### M5 · Demo, quality and story

By Dec 8:

- [ ] Goldens for DEMO-1 to DEMO-3, frozen with the contracts on Dec 6
- [ ] The four images in the registry, by Dec 7
- [ ] Goldens for DEMO-4 to DEMO-7

By Dec 10:

- [ ] The harness passes DEMO-1 on the shared site

By Dec 16:

- [ ] All seven scenarios pass three times in a row on a fresh site
- [ ] Someone outside the team follows the testing instructions without help
- [ ] A rough cut of the video

## Open questions

Each of these can still change a contract. The owner settles it by the date shown. **If the answer is no, or still unknown on that date, the fallback becomes the contract.** Write the answer here and in the build contracts, then change the status.

| # | Question | Owner | By | Fallback | Status |
|---|---|---|---|---|---|
| 1 | Which Forge token claims carry the site and the account ID? | M2 | Dec 6 | None: every endpoint depends on it, so it is settled first | Open |
| 2 | Which A2A message fields carry the invocation type and the issue key? | M2 | Dec 6 | Read the key from the message text and treat every start as an assignment | Open |
| 3 | Does the A2UI approval card render in the agent panel, and what message arrives when it is clicked? | M2 | Dec 6 | The requester replies "approve" or "reject" | Open |
| 4 | Can the app read Confluence with the user's token on a Jira-only install? | M1 | Dec 6 | Freezes from `nexus-freeze` work items; health checks from the catalog | Open |
| 5 | Does a scheduled trigger reach the cloud with a fresh system token? | M1 | Dec 6 | The Forge function drains the outbox through `/outbox` and `/outbox/ack` | Open |
| 6 | Does the carbon provider's free tier cover both sandbox grid zones, one in the EU and one outside it with a clearly different grid? | M4 with M3 | Dec 6 | Replay of historical data, labelled as replay | Open |
| 7 | Does assigning a work item through the REST API start the agent? | M5 | Dec 7 | The harness runs locally; site runs are done by hand | Open |
| 8 | Can apps read Teamwork Graph goals, and which fields does a Deployment object take? | M4 | Dec 8 | Goals from settings; send only the required fields | Open |

## Decisions still to make

| Decision | Owner | By |
|---|---|---|
| The product's final name, checked against the Atlassian Marketplace and a trademark search | M5 | Was due with the spike; at the latest before the rough cut on Dec 16 |
| The Representative | Team | Dec 7 |
| The daily stand-up time (IST) | Team | Dec 7 |
| Container host, managed Postgres and LLM provider | M2 | Dec 7 |
| Carbon data provider and its licence terms (answer to question 6) | M4 | Dec 7 |
| Who gets the participation swag (at most four people) | Team | Dec 10 |
| The two people on call during judging | Team | Dec 16 |

## Risks and fallbacks

| Risk | Likelihood | Fallback |
|---|---|---|
| Scope creeps back toward ten modules | High | The scope list above is the contract. Anything new needs a P0 item cut first. Freeze on Dec 18. |
| Submission-day crunch | High | Submit a complete draft on Dec 20; Devpost allows edits until the deadline. |
| The remote-agent integration takes longer than planned | Medium | The spike's job. The decision point was Dec 6: if blocked, fall back to a Rovo agent with an action that calls the NEXUS API, behind the same issue panel. |
| The approval card doesn't render, or only the requester sees it | Medium | A typed "approve" reply for the requester, and the issue panel for named approvers, which the design already has. |
| Long waits hit Jira's 60-minute task limit | Medium | Hand off at about 45 minutes: complete the task as waiting for approval and carry on from the issue panel. |
| A judge's run fails | Medium | Production deploy, fresh-site tests, written steps with expected results, and a backup capture of every step. |
| The LLM plans badly on camera | Medium | Typed actions with JSON schemas, low temperature, tested prompts for the seven demo tickets. The policy engine, not the model, decides what runs. |
| Reading Confluence needs a Confluence install too | Medium | Read freeze and runbook rules from Jira labels and settings (open question 4). |
| Carbon data coverage or licence terms block live data | Medium | Replay labelled historical data, and keep live data for one region if a free tier covers it. |
| `main` breaks and blocks five people | Medium | Required CI, small pull requests, stubs that keep `main` runnable. Revert first, fix after ([contribution.md](contribution.md)). |
| Two people deploy to the same Forge environment or site | Medium | Personal Forge environments and personal sites; only M1 deploys staging and production ([setup.md](setup.md)). |
| Strangers abuse the public sandbox or run up costs | Low | Typed actions only, per-site rate limits (two runs at a time, 20 an hour), a capped model budget with a clear message, and a nightly reset. |
| Prompt injection through ticket text or linked pages | Low | All of it is untrusted, and there is no free-form command to inject. DEMO-5 shows one being refused. |
| The backend goes down during judging | Low | Uptime monitor, alerts to two people on call, and a one-command restart. |
| New scopes after submission force every site to upgrade | Low | Settle scopes by Dec 10 and add none after the freeze. |
| Staging and development deployments expire during judging | Certain, from Feb 1, 2027 | The judged build is on production. Redeploy staging before using it for a fix. |

## How the team runs

- **Stand-up:** 15 minutes every day at a fixed IST time: what moved toward the next gate, and what is blocked.
- **Gates:** Dec 4, 10 and 16, then submission on Dec 21. Each is a live run on the shared site.
- **Use the product on itself:** track the build in Jira on the shared site, and once NEXUS works, ship the sandbox fleet's own updates through it. It's our best test and a good line for the video.
- **Pair on the riskiest paths:** the A2A server and approvals (M2 with M1), and the node agent's rollback (M3 with M5).
- **Contracts first:** a contract changes only through a pull request to `packages/contracts` ([contribution.md](contribution.md#contract-changes)).
- **Worktrees:** one worktree per task, one person or one AI agent per worktree ([contribution.md](contribution.md)).
- **Your own environment:** everyone deploys only to their personal Forge environment and their own site ([setup.md](setup.md)).

## After we submit

- Freeze production. Fix in staging, and if production breaks, restore the submitted version.
- Keep the NEXUS cloud, database, sandbox fleet, model credits and carbon data running until the winners are announced, around Feb 15, 2027.
- Watch it: uptime checks, alerts to two people, and a fresh-install test every week of judging (Jan 5 – Feb 3).
- Answer judge questions on Devpost within a day.
- Don't add licensing to the manifest or submit a Marketplace listing before judging ends: apps with either can't be shared by installation link.
