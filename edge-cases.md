# Edge cases not yet covered

What [design.md](design.md) and [plan.md](plan.md) don't handle yet. These were found by walking every path in [workflow.md](workflow.md) with judges in mind: people who word things their own way, on their own sites, for six weeks after we submit.

Each row says what should happen and which test proves it. [build.md](build.md) points to these IDs from the step that fixes them.

| Priority | Meaning |
|---|---|
| P0 | Fix before the freeze: a judge can hit it, or it breaks the evidence |
| P1 | Fix if there's time |
| Decide | A contract question to settle in build step 0.5 |
| Doc | Accept it, and say so in the design or the testing instructions |

Tests: **Unit** runs in the owner's package. **Golden** adds a scenario under `demo/golden/`. **Harness** runs end to end against a site (C15), with fault switches where needed.

## Fix these first

The ten most likely to cost points with judges:

1. **E7.1** The gateway can't reach app containers if nodes accept no inbound connections. Deploys can't work until this is designed.
2. **E2.1** One work item started twice runs two tasks.
3. **E1.1 to E1.3** The state machine has no reject, cancel or failure end.
4. **E8.1** Two receipts saved at once fork the hash chain, which breaks the evidence story.
5. **E4.1** Judges' own wording. This is what separates a product from "a single hardcoded demo path".
6. **E7.6** Many judges at once, on three small VMs.
7. **E6.7** A freeze that starts after approval but before a scheduled run.
8. **E12.1** A runbook page can point health checks at any URL.
9. **E9.1 and E9.2** Fresh-site installs that fail on the first click.
10. **E11.1** Staying up, and paid for, until Feb 15, 2027.

## Already handled in design.md

Don't redo these: stream drops and replay, the 60-minute task limit through the 45-minute hand-off, tokens that arrive only with requests (the outbox), duplicate comments (`dedupeKey`), repeated run events (`(runId, seq)`), idempotent creates, plans that change after approval (`planHash` and 409), a node losing the fleet mid-step, offline nodes, failed canaries, blue-green deploys and rollbacks, per-site run limits, the monthly model cap, planner output that fails its schema, the context reader's budget, sources the user can't see, freezes beating urgency, residency with no allowed node, deploys with no last good version, new scopes, uninstall cleanup, sample data kept out of totals, prompt injection (DEMO-5), test mode in production, and site isolation.

## 1. Task states

The 13 states in [design.md](design.md#orchestrator-states) have no path for the first three rows. Fix the state table first, because later rows depend on it.

| ID | Case | What should happen | Test | Owner | Priority |
|---|---|---|---|---|---|
| E1.1 | An approver rejects, on the card or in the issue panel | `awaiting_card`, `awaiting_panel` and `handed_off` can move to `rejected`. The receipt names who rejected and their note | Golden: a new DEMO-8 | M2 | P0 |
| E1.2 | Someone cancels | An explicit `canceled` end state. Today cancel "ends the task as canceled", but no state holds that | Unit, from every state | M2 | P0 |
| E1.3 | Reading or planning fails: the model is down, Jira answers 5xx, or there's a bug | A `failed` end with a plain reason and "try again". No half-made plan is left waiting for approval | Unit with fault injection | M2 | P0 |
| E1.4 | The requester never answers the clarifying question | When Jira ends the task, the row moves to `expired`. A later answer starts a new task | Harness | M2 | P1 |
| E1.5 | A handed-off plan is approved days later | Plans expire after a set time, such as 24 hours. Approving an expired plan returns 409 with "This plan expired. Assign the work item again." | Unit | M2 | Decide, then P0 |
| E1.6 | The requester's approval card waits more than 45 minutes | Hand off the same way as named approvals; the requester can then approve in the issue panel | Harness | M2 | P1 |
| E1.7 | The same person clicks Approve twice | The same decision by the same person returns the first result, not 409 | Unit | M2 | P0 |
| E1.8 | A card is clicked after its task finished | Reply "This plan already ran", with the audit ID, not an error | Harness | M2 | P1 |
| E1.9 | Plans that are never approved, or never run | They expire with a receipt whose outcome is `expired`, so the Deployments page has no ghosts | Unit | M2, M4 | P1 |

## 2. Starting a task

| ID | Case | What should happen | Test | Owner | Priority |
|---|---|---|---|---|---|
| E2.1 | The same work item is started twice: assigned and then @mentioned, or moved while a task runs | One active task per work item. The second start answers "Already working on this", with a link to the first task | Harness | M2 | P0 |
| E2.2 | Thirty work items start at once, through a bulk edit or an automation | Past the per-site limit, queue with a visible "Queued, 2 ahead" status, and refuse only past a queue cap. The limit exists today, but not what happens when it's reached | Harness | M2, M3 | P0 |
| E2.3 | The requester is an automation or app account, not a person | Never self-approvable: a named approver decides | Unit (policy) | M2 | P0 |
| E2.4 | A Rovo chat request names no work item | Ask which work item, or answer read-only. Never deploy without a work item to hold the receipt | Golden | M2 | P0 |
| E2.5 | The @mention comment disagrees with the description, such as "use 2.4 instead" | The triggering message wins. When they conflict, ask | Golden | M2 | P1 |
| E2.6 | The judge's project has no Ready to deploy status | That trigger stays off until an admin maps a status in Settings. Assigning still works | Fresh-site test | M1 | P0 |
| E2.7 | Rovo or agents are turned off on the judge's site | The testing instructions say how to check and turn them on. Settings warns when the agent can't be reached | Fresh-site test | M1, M5 | P0 |
| E2.8 | The work item has nothing to do with deploys, such as "Fix the login bug" | A friendly reply listing what NEXUS can do, with an example. The rejected receipt is still saved | Golden | M2 | P1 |

## 3. Reading context

| ID | Case | What should happen | Test | Owner | Priority |
|---|---|---|---|---|---|
| E3.1 | The work item moves to another project, so its key changes | Store the numeric issue ID next to the key, and post comments by ID | Unit | M1 | P0 |
| E3.2 | The work item is deleted, or the requester loses access, mid-task | The outbox stops on a 404 instead of retrying 10 times. The task ends `failed`, and the receipt is kept | Unit | M1 | P1 |
| E3.3 | A long or rich description: tables, code blocks, images, tens of thousands of characters | Converting ADF to text keeps tables and code, drops images, and truncates to a fixed budget. The context artifact says it was truncated | Unit with ADF fixtures | M1 | P0 |
| E3.4 | The ticket isn't in English | Planning still works. Questions and reasons stay in English | Golden | M2 | Doc |
| E3.5 | A freeze table row can't be read: a bad date, or an unknown service | For production, fail closed: deny with "Couldn't read row 3 of the freeze page", linking it. For staging, warn and go on | Unit | M1, M2 | P0 |
| E3.6 | Freeze From and To times have no time zone | Read them in the site's time zone, as due dates are, and show the zone in the reason | Unit | M1 | P0 |
| E3.7 | Two freeze pages overlap or disagree | Any matching freeze denies, and the reason names every page | Unit | M2 | P1 |
| E3.8 | Production has no approver in Settings and no component lead | Deny with "No approver is set for production", linking Settings | Unit | M2 | P0 |
| E3.9 | Jira or Confluence answers 429 | Respect Retry-After inside the 3-second budget, then go on with what was read and list the rest as unread | Unit | M1 | P1 |

## 4. Planning

| ID | Case | What should happen | Test | Owner | Priority |
|---|---|---|---|---|---|
| E4.1 | People word things their own way: "ship checkout v2.3 to stg pls", "push the latest checkout to prod" | Aliases for environments (`stg`, `prod`) and versions (`v2.3`, `latest`), proved by a paraphrase set of about 40 phrasings run in CI | Golden set | M2, M5 | P0 |
| E4.2 | The version doesn't exist | Check the catalog or registry while planning, and ask "checkout has 2.2, 2.3 and 2.4. Which one?" instead of failing at the pull | Golden | M2, M3 | P0 |
| E4.3 | The version is already running | A no-op plan with outcome `noop` and a short receipt, with no approval asked | Golden | M2, M4 | P1 |
| E4.4 | Two actions in one ticket: "deploy checkout 2.3 and payments 1.9" | Either one action per plan, asking to split the work item, or an ordered plan that stops at the first failure and reports each action | Golden | M2 | Decide |
| E4.5 | A rollback with no `toVersion` and no history | Ask which version, or deny with the reason | Unit | M2 | P0 |
| E4.6 | A misspelled service, such as "chekout" | Ask "Did you mean checkout?" | Golden | M2 | P1 |
| E4.7 | The model times out, or answers 429 or 5xx | One retry with backoff, then `failed` with "Planning is unavailable. Try again in a minute." (see E1.3) | Unit | M2 | P0 |

## 5. Approvals

| ID | Case | What should happen | Test | Owner | Priority |
|---|---|---|---|---|---|
| E5.1 | The only production approver is the requester | Deny with "Add a second approver for production", because nobody approves their own production change | Unit | M2 | P0 |
| E5.2 | Several approvers are listed | Decide whether any one or all must approve, and write it into the contract. Any one is simpler; the comment mentions everyone | Unit | M2 | Decide |
| E5.3 | The approver loses access or leaves before deciding | Approval rights are checked when the decision arrives, from the verified token. A 403 says "You're no longer an approver for production" | Unit | M2 | P1 |
| E5.4 | The ticket is edited after approval, for example to a new version | The approved plan runs as approved. The receipt records the work item's last-updated time that the plan was built from, and the panel shows "Edited after planning" | Unit | M2, M1 | P1 |

## 6. Scheduling and EcoRoute

| ID | Case | What should happen | Test | Owner | Priority |
|---|---|---|---|---|---|
| E6.1 | Every candidate has the same carbon or the same finish time | Normalising by the range divides by zero. Treat a zero range as 0 for everyone | Unit | M4 | P0 |
| E6.2 | The due date has already passed | Treat it as urgent (`now_fastest`), with the reason "The due date has passed" | Unit | M4 | P0 |
| E6.3 | Even starting now misses the deadline | `now_fastest`, with "Finishes after the deadline even if started now" | Unit | M4 | P0 |
| E6.4 | The deadline is beyond the carbon forecast | Search only inside the forecast, and say how far ahead it looked | Unit | M4 | P0 |
| E6.5 | Carbon data is stale, or the provider is down | Use a snapshot up to a set age. Past that, decide on time and cost only, and say "carbon data unavailable" on the plan and the receipt | Unit with fault injection | M4 | P0 |
| E6.6 | The chosen node is offline at `notBefore` | Re-place within the same constraints. The new placement changes `planHash`, so auto-approved runs approve again on their own and the others go back to the approver | Harness | M3, M2 | P0 |
| E6.7 | A freeze starts between approval and a scheduled start | Run policy again before starting. No user token exists at 02:00, so keep a freeze list that the 5-minute trigger refreshes as the app, and check against it. If policy now denies, skip the run and say why | Golden: a DEMO-2 variant | M2, M1 | P0 |
| E6.8 | The greenest slot falls inside the nightly reset | Leave the reset window out of EcoRoute's search, or skip resetting sites with a run due within 30 minutes | Unit | M4, M3 | P0 |
| E6.9 | Run history includes failed or rolled-back runs | `estCpuSeconds` uses successful runs only | Unit | M4 | P1 |
| E6.10 | Times shown to people | Use the site's time zone with its abbreviation, not always IST, and UTC in the details | Unit | M2 | P1 |

## 7. Running on the fleet

| ID | Case | What should happen | Test | Owner | Priority |
|---|---|---|---|---|---|
| E7.1 | The gateway must reach app containers on other VMs, but nodes accept no inbound connections | A design gap. Use a private network between the gateway and the nodes, or allow only the gateway's IP to reach a host-port range that the node agent assigns. Write the choice into C9 | Harness | M3 | P0 |
| E7.2 | Two plans deploy the same service to the same environment at once | One run at a time per site, service and environment. The second waits ("Waiting for DEMO-1's deploy to finish"), or is refused before approval | Harness | M3, M2 | P0 |
| E7.3 | The gateway is down during `switch_traffic` | The run ends `failed` with "traffic state unknown", the panel says so, and an alert fires. Nothing claims success | Harness with fault injection | M3 | P0 |
| E7.4 | A deploy passes its health checks, then fails a minute after taking all the traffic | Watch for a short bake window after the last switch, such as 60 seconds. A failure rolls back like a failed canary | Golden: a DEMO-6 variant | M3 | P1 |
| E7.5 | An image pull fails: registry limits, a full disk, the network | Retry the pull twice, pre-pull the demo images after every reset, and use a registry without anonymous pull limits | Harness | M3, M5 | P0 |
| E7.6 | Many judges at once | A fleet-wide cap on concurrent runs, with a queue and a visible position, so per-site limits can't add up to more than three small VMs can run | Load test: ten sites with two runs each | M3 | P0 |
| E7.7 | A site is uninstalled and reinstalled while cleanup still runs | Attaching the sandbox waits for cleanup (409, retryable). Containers are named with the run ID, so names never clash | Harness | M3 | P1 |
| E7.8 | A node's clock is off, so `notAfter` checks fail | Nodes run time sync, heartbeat replies carry the fleet's time, and nodes allow a small tolerance | Unit | M3 | P1 |
| E7.9 | Cancel arrives after the run finished but before the receipt | Ignore the cancel, finish the receipt, and say "Already finished" | Unit | M2 | P1 |
| E7.10 | Someone wants to cancel a scheduled or handed-off plan, whose Jira task is already closed | A Cancel button in the issue panel, for the requester and the approvers | Harness | M1, M2 | P0 |

## 8. Receipts, ledger and sync

| ID | Case | What should happen | Test | Owner | Priority |
|---|---|---|---|---|---|
| E8.1 | Two receipts are saved at the same moment for one site | Serialise appends per site with a row or advisory lock. Otherwise both point at the same `prevHash` and the chain forks. `verifyChain()` must catch a fork | Unit with concurrency | M4 | P0 |
| E8.2 | The Forge SQL sync fails halfway through a feed page | Insert by receipt ID, ignoring duplicates, and move the cursor only after the page commits | Unit | M1 | P0 |
| E8.3 | A receipt is too big for one Jira comment | Keep logs out of the comment, link to the panel, and cap the size | Unit | M4 | P1 |
| E8.4 | Jira answers 429 to the outbox | Not a failure: wait for Retry-After, and don't count it toward the 10 failures | Unit | M1 | P1 |
| E8.5 | Teamwork Graph objects after an uninstall | Find out what the connector supports, then delete or mark them on uninstall, and say so in the privacy notice | Spike | M4 | P1 |

## 9. Installs and judges' sites

| ID | Case | What should happen | Test | Owner | Priority |
|---|---|---|---|---|---|
| E9.1 | The fleet is down when the install trigger runs, so no sandbox is attached | Settings shows "Sandbox not attached" with a Retry button, and the agent says "Your sandbox isn't ready yet" instead of failing a plan | Fresh-site test with the fleet stopped | M1, M2 | P0 |
| E9.2 | Create demo project meets a taken project key, or a missing Incident issue type | Pick a free key, and create the missing issue type and status, or say exactly what's missing | Fresh-site test | M1 | P0 |
| E9.3 | A judge uses their own project and service names | The allowlist denial explains: "The sandbox runs checkout and payments. Add yours in Settings, or use the demo project." | Golden | M2 | P0 |
| E9.4 | The admin who installs isn't the judge who assigns | The demo approver defaults to the installing admin, and any admin can change it in Settings | Fresh-site test | M1 | P1 |
| E9.5 | The cloud service is upgraded while tasks run | Database migrations stay backward compatible, and a deploy drains the requests in flight | One drill | M2 | P1 |

## 10. Platform and dependencies

| ID | Case | What should happen | Test | Owner | Priority |
|---|---|---|---|---|---|
| E10.1 | The issue panel polls every 5 seconds while open, for many judges | Back off to 15–30 seconds when nothing changes, stop while the tab is hidden, and cache responses | Load test | M1 | P0 |
| E10.2 | Atlassian rotates its signing keys | Cache the JWKS, and fetch it again on an unknown key ID | Unit | M2 | P0 |
| E10.3 | A call has a valid Forge token but no user token, such as one from a trigger | Read as the app only where policy allows it; otherwise ask a person to start the task | Unit | M1, M2 | P1 |
| E10.4 | One site uses up the model budget | A daily cap per site as well as the monthly cap, and an alert to on-call at 80% | Unit, and an alert test | M2 | P0 |

## 11. The judging window

| ID | Case | What should happen | Test | Owner | Priority |
|---|---|---|---|---|---|
| E11.1 | Judges try it weeks after we submit | Budget the VMs, database, model and carbon data through Feb 15, 2027, set billing alerts, and run a fresh-install test every week | Weekly check | M1, M5 | P0 |
| E11.2 | Live carbon data makes the video's story differ from what judges see | Word the script so any slot is right ("NEXUS waited for a cleaner hour"), or label a pinned snapshot as replay | Script review | M5, M4 | P0 |
| E11.3 | A judge installs late in the window | Demo-pack dates are relative (D12). Also check that an install near the end of judging still gets an active freeze and sensible due dates | Fresh-site test with a shifted clock | M5 | P0 |

## 12. Security

| ID | Case | What should happen | Test | Owner | Priority |
|---|---|---|---|---|---|
| E12.1 | A runbook page sets the health check to a full URL, such as a cloud metadata address | Accept only a path, probed against the service's own container. Reject hosts, schemes and ports | Unit | M3, M1 | P0 |
| E12.2 | Someone uses another site's receipt or run ID | Every lookup filters by the site from the verified token. A test proves that site B gets 404 for site A's IDs | Unit | M4, M2 | P0 |
| E12.3 | A crafted A2A message tries to approve a plan | An approval counts only on a verified call from the requester or a named approver, with a matching plan hash | Unit | M2 | P0 |
| E12.4 | A test suite prints secrets in its output | Redact known secret patterns before output reaches the logs artifact or a receipt | Unit | M3 | P1 |
