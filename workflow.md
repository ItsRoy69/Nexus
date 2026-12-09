# User workflows

How people use NEXUS, from install to proof. [design.md](design.md#one-request-end-to-end) shows the same request as messages between system parts. This file shows what each person does and sees, for the UI, the testing instructions and the video.

## Who uses it

| Person | Wants | Touches |
|---|---|---|
| Admin | To install it safely and see it work on sample data within minutes | Settings page, Create demo project, Atlassian Administration (graph connector) |
| Requester, usually a developer | To ship a change without writing a runbook or chasing approvals | The work item, Jira's agent panel, Rovo chat |
| Approver, such as a lead or release manager | To approve exactly what will run, seeing the risk and the reasons | The approval card, or the NEXUS issue panel |
| Team and auditors | To know what changed, who approved it, and the evidence | Receipt comments, the Deployments page, Rovo chat, the Teamwork Graph |
| Judge | To try all of the above on a fresh site in about 10 minutes | The install link and the testing instructions |

## The main flow

```mermaid
flowchart TD
  A["Admin installs NEXUS<br/>and creates the demo project"] --> S
  S["Requester starts a task<br/>assign, @mention, transition or Rovo chat"] --> R
  R["NEXUS reads context as the requester<br/>work item, links, incidents, freezes, runbook, goals"] --> P
  P["NEXUS plans typed actions<br/>EcoRoute picks where and when"]
  P -->|"a fact is missing"| Q["NEXUS asks one question"]
  Q -->|"requester answers"| P
  P --> POL{"Policy engine"}
  POL -->|"deny: freeze, unsupported,<br/>no allowed node"| D["Rejected, with the rule<br/>and how to get unblocked"]
  POL -->|"needs approval, staging"| C["Requester approves<br/>on the agent's card"]
  POL -->|"needs approval, production"| N["Named approver approves<br/>in the NEXUS issue panel"]
  POL -->|"allow: auto-approved test run"| T{"Urgent?"}
  T -->|"yes"| NOW["Run now on the fastest node"]
  T -->|"no"| LATER["Schedule the greenest slot<br/>that meets the deadline"]
  C --> RUN
  N --> RUN
  NOW --> RUN
  LATER --> RUN
  RUN["Fleet runs signed jobs<br/>canary, health checks, traffic switch"] --> H{"Healthy?"}
  H -->|"yes"| OK["Succeeded"]
  H -->|"no"| RB["Rolled back automatically"]
  D --> REC
  OK --> REC
  RB --> REC
  REC["Hash-chained receipt<br/>comment, issue panel, Deployments page, Teamwork Graph"] --> ASK
  ASK["Team asks Rovo<br/>what changed, who approved it, what it cost"]
```

Every path ends in a receipt, rejected requests and rollbacks included. That is the product's promise: nothing changes without evidence on the work item.

## Journeys

### 1. Admin: install to first deploy

Target: a first deploy within 5 minutes of installing.

1. Install from the install link on a Jira site. The install trigger registers the site and attaches the shared sandbox fleet.
2. Open Settings. It shows the sandbox nodes, the default environments and approvers, and whether the graph connector is on.
3. Click Create demo project and choose a key. NEXUS makes a project with seven ready work items, a freeze page, a runbook and sample history labelled Sample.
4. Optionally, turn on the Teamwork Graph connector in Atlassian Administration.

### 2. Requester: request to receipt

1. Assign DEMO-1, "Deploy checkout 2.3 to staging", to NEXUS. The agent panel shows "Reading DEMO-1…", then the context it used, with links.
2. Read the plan: steps, where and when, reasons, estimates and the ranked alternatives.
3. Approve on the card. One status line appears per step.
4. Get the receipt, as a comment and in the issue panel: audit ID, approver, versions, node, health checks, carbon and cost.

What can go differently:

- A fact is missing, such as the version: NEXUS asks one question.
- A freeze covers the service: the request is rejected, with a link to the freeze page.
- The health check fails: NEXUS rolls back, and the receipt says why.
- A flexible test run: NEXUS schedules it for a cleaner hour, and the receipt arrives later. Run now in the issue panel skips the wait.

### 3. Approver: a production change

1. A comment on the work item mentions the approver, who opens the NEXUS issue panel.
2. The panel shows the plan, its risk, residency limits, recent failures for the service, and the plan hash.
3. The approver approves, or rejects with a note. The run starts, and the decision goes on the receipt.

If the decision takes longer than 45 minutes, the Jira task closes as "Plan ready, waiting for approval", and the issue panel still works.

### 4. Team and auditors: after the fact

- **Deployments page:** every change, filtered by service, environment and outcome, with a release roll-up per fix version.
- **Rovo chat:** "What changed on checkout today, and who approved it?" gets an answer with links.
- **Teamwork Graph:** deployments and test runs, linked to their work items, show up in Atlassian Search and Rovo.

### 5. Judge: the 10-minute path

1. Install, then Create demo project.
2. DEMO-1: approve, then read the receipt.
3. DEMO-4: see the freeze reject it.
4. DEMO-6: see the failed health check roll it back.
5. DEMO-2: see it scheduled, then press Run now.
6. A new work item in the judge's own words.
7. Ask a question in Rovo chat.
8. Open the Deployments page.

Step 6 is the one that shows NEXUS isn't a hardcoded demo. [edge-cases.md](edge-cases.md#4-planning) lists what it has to handle.
