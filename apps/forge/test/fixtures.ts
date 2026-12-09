// Contract-valid examples for tests. test/fixtures.test.ts checks each one against the contracts'
// full schema, so a contract change that breaks them fails loudly.
import type {
  IssueState,
  NodeInfo,
  OutboxItem,
  Receipt,
  ReceiptSummary,
  SiteSettings,
} from "@nexus/contracts";

export const TASK_ID = "tsk_01JF3Z8Q4M5N6P7R8S9T0VWXYZ";
export const PLAN_ID = "pln_01JF3Z8Q4M5N6P7R8S9T0VWXYZ";
export const RUN_ID = "run_01JF3Z8Q4M5N6P7R8S9T0VWXYZ";
export const RECEIPT_ID = "rcp_01JF3Z8Q4M5N6P7R8S9T0VWXYZ";
export const PLAN_HASH = "3f9a1c0d5e7b2a4c6d8e0f1a2b3c4d5e6f708192a3b4c5d6e7f8091a2b3c4d5e";
export const PREV_HASH = "0a1b2c3d4e5f60718293a4b5c6d7e8f90a1b2c3d4e5f60718293a4b5c6d7e8f9";
export const RECEIPT_HASH = "ffeeddccbbaa99887766554433221100ffeeddccbbaa99887766554433221100";

/** 2026-12-08T10:02:00Z: a fixed "now" for the examples below. */
export const NOW_MS = Date.parse("2026-12-08T10:02:00Z");
export const UTC = { timeZone: "UTC", locale: "en-GB" };

const clone = <T>(v: T): T => JSON.parse(JSON.stringify(v)) as T;

const ISSUE_STATE: IssueState = {
  issueKey: "DEMO-1",
  task: {
    taskId: TASK_ID,
    state: "awaiting_panel",
    jiraState: "working",
    statusLine: "Waiting for an approver.",
    requester: "acc-requester",
    startedAt: "2026-12-08T10:00:00Z",
    updatedAt: "2026-12-08T10:01:00Z",
  },
  plan: {
    planId: PLAN_ID,
    planHash: PLAN_HASH,
    status: "proposed",
    summary: "Deploy checkout 2.3 to production with a canary.",
    actions: [
      {
        type: "deploy",
        service: "checkout",
        version: "2.3",
        environment: "production",
        strategy: "canary",
      },
    ],
    steps: [
      {
        stepId: "s01",
        label: "Pull checkout 2.3",
        kind: "pull",
        phase: "forward",
        nodeId: "eu-1-a",
        status: "pending",
        attempts: 0,
      },
      {
        stepId: "s02",
        label: "Start checkout 2.3",
        kind: "start",
        phase: "forward",
        nodeId: "eu-1-a",
        status: "pending",
        attempts: 0,
      },
      {
        stepId: "s03",
        label: "Check health",
        kind: "health_check",
        phase: "forward",
        nodeId: "eu-1-a",
        status: "pending",
        attempts: 0,
      },
      {
        stepId: "s04",
        label: "Switch traffic to 2.3",
        kind: "switch_traffic",
        phase: "forward",
        nodeId: "eu-1-a",
        status: "pending",
        attempts: 0,
      },
      {
        stepId: "c01",
        label: "Switch traffic back to 2.2",
        kind: "switch_traffic",
        phase: "compensate",
        nodeId: "eu-1-a",
        status: "pending",
        attempts: 0,
      },
    ],
    reasons: [
      {
        text: "Production changes need a named approver.",
        source: {
          kind: "settings",
          title: "Approval policy prod-named",
          url: "https://example.atlassian.net/jira/settings/apps/nexus",
        },
      },
    ],
    verdict: "needs_approval",
    risk: "medium",
    rules: [
      { rule: "freeze", outcome: "pass", detail: "No change freeze covers checkout now." },
      { rule: "prod-named", outcome: "applied", detail: "A named approver must approve." },
    ],
    approvers: ["acc-approver"],
    selfApprovable: false,
    expiresAt: "2026-12-09T10:00:00Z",
    editedAfterPlanning: false,
    placement: {
      mode: "now_greenest",
      region: "eu-1",
      nodeIds: ["eu-1-a"],
      notBefore: "2026-12-08T10:05:00Z",
      reasons: [{ text: "eu-1 has the cleanest power in the next hour." }],
      estimates: {
        wallSec: 180,
        cpuSec: 90,
        energy_kWh: 0.004,
        est_gCO2e: 1.2,
        cost: { amount: 0.0021, currency: "USD" },
      },
      carbon: {
        source: "electricitymaps",
        fetchedAt: "2026-12-08T09:55:00Z",
        replay: true,
        stale: false,
        available: true,
        horizonEnd: "2026-12-09T09:00:00Z",
      },
    },
  },
  run: null,
  approvals: [],
  receipts: [],
  context: {
    sources: [
      { kind: "issue", title: "DEMO-1", url: "https://example.atlassian.net/browse/DEMO-1" },
    ],
    inaccessible: [],
    truncated: false,
    readAt: "2026-12-08T10:00:10Z",
    origin: "jira",
  },
  statusLines: [
    { at: "2026-12-08T10:00:30Z", text: "Plan ready. Waiting for approval.", level: "info" },
  ],
  can: { approve: true, reject: true, runNow: false, cancel: true },
  pollAfterSec: 5,
  updatedAt: "2026-12-08T10:01:00Z",
};

export const issueState = (patch: Partial<IssueState> = {}): IssueState => ({
  ...clone(ISSUE_STATE),
  ...patch,
});

const RECEIPT: Receipt = {
  receiptId: RECEIPT_ID,
  auditId: "NX-7F3K-2Q",
  siteId: "site-1",
  taskId: TASK_ID,
  issueKey: "DEMO-1",
  issueId: "10001",
  projectKey: "DEMO",
  outcome: "succeeded",
  outcomeCertain: true,
  reason: "Deployed checkout 2.3 to production.",
  requester: { accountId: "acc-requester", accountType: "atlassian" },
  invocation: "assign",
  plan: {
    planId: PLAN_ID,
    planHash: PLAN_HASH,
    actions: [
      {
        type: "deploy",
        service: "checkout",
        version: "2.3",
        environment: "production",
        strategy: "canary",
      },
    ],
    summary: "Deploy checkout 2.3 to production with a canary.",
  },
  policy: {
    verdict: "needs_approval",
    rule: "prod-named",
    risk: "medium",
    reasons: [{ text: "Production changes need a named approver." }],
  },
  approvals: [
    {
      by: "acc-approver",
      decision: "approved",
      via: "panel",
      at: "2026-12-08T10:03:00Z",
      note: null,
    },
  ],
  placement: {
    mode: "now_greenest",
    region: "eu-1",
    nodeIds: ["eu-1-a"],
    notBefore: "2026-12-08T10:05:00Z",
    reasons: [{ text: "eu-1 has the cleanest power in the next hour." }],
    carbon: {
      source: "electricitymaps",
      fetchedAt: "2026-12-08T09:55:00Z",
      replay: true,
      stale: false,
      available: true,
      horizonEnd: null,
    },
  },
  run: {
    runId: RUN_ID,
    steps: [
      {
        stepId: "s01",
        kind: "pull",
        phase: "forward",
        nodeId: "eu-1-a",
        label: "Pull checkout 2.3",
        status: "succeeded",
        attempts: 1,
        errorCode: null,
      },
      {
        stepId: "s02",
        kind: "start",
        phase: "forward",
        nodeId: "eu-1-a",
        label: "Start checkout 2.3",
        status: "succeeded",
        attempts: 2,
        errorCode: null,
      },
    ],
    startedAt: "2026-12-08T10:05:00Z",
    finishedAt: "2026-12-08T10:08:00Z",
  },
  estimates: {
    energy_kWh: 0.004,
    est_gCO2e: 1.2,
    cost: { amount: 0.0021, currency: "USD" },
    wallSec: 180,
  },
  actuals: { cpuSec: 85, wallSec: 170, energy_kWh: 0.0038, gCO2e: 1.1 },
  sources: [{ kind: "issue", title: "DEMO-1", url: "https://example.atlassian.net/browse/DEMO-1" }],
  engines: { planner: "claude-opus", context: "jira", carbon: "replay" },
  sample: false,
  createdAt: "2026-12-08T10:08:05Z",
  chainIndex: 4,
  prevHash: PREV_HASH,
  hash: RECEIPT_HASH,
  signature: {
    alg: "Ed25519",
    keyId: "ledger-2026-12",
    sig: "c2lnbmF0dXJlLWJ5dGVzLWZvci10ZXN0cy1vbmx5",
  },
};

export const receipt = (patch: Partial<Receipt> = {}): Receipt => ({ ...clone(RECEIPT), ...patch });

const SUMMARY: ReceiptSummary = {
  receiptId: RECEIPT_ID,
  auditId: "NX-7F3K-2Q",
  taskId: TASK_ID,
  issueKey: "DEMO-1",
  projectKey: "DEMO",
  action: "deploy",
  service: "checkout",
  environment: "production",
  version: "2.3",
  outcome: "succeeded",
  approvedBy: "acc-approver",
  region: "eu-1",
  gCO2e: 1.1,
  createdAt: "2026-12-08T10:08:05Z",
  sample: false,
};

export const receiptSummary = (patch: Partial<ReceiptSummary> = {}): ReceiptSummary => ({
  ...clone(SUMMARY),
  ...patch,
});

const ARTIFACT_SHA = "1111111111111111111111111111111111111111111111111111111111111111";

const SETTINGS: SiteSettings = {
  version: 3,
  timeZone: "Europe/Berlin",
  environments: [
    {
      name: "staging",
      aliases: ["stage"],
      production: false,
      approvers: [],
      requireNamedApprover: false,
      allowSelfApproval: true,
    },
    {
      name: "production",
      aliases: ["prod", "live"],
      production: true,
      approvers: ["acc-approver"],
      requireNamedApprover: true,
      allowSelfApproval: false,
    },
  ],
  regions: [
    { name: "eu-1", gridZone: "DE", residencyLabels: ["eu"] },
    { name: "in-1", gridZone: "IN-SO", residencyLabels: [] },
  ],
  services: [
    {
      name: "checkout",
      kind: "service",
      displayName: "Checkout",
      runtime: { type: "node", manager: "supervised" },
      port: 8080,
      healthPath: "/healthz",
      environments: ["staging", "production"],
      tier: "critical",
      dependencies: ["payments"],
      configurationItems: [],
      versions: [
        {
          version: "2.2",
          artifact: {
            type: "tarball",
            ref: "http://artifacts:8090/checkout-2.2.tgz",
            sha256: ARTIFACT_SHA,
          },
        },
        {
          version: "2.3",
          artifact: {
            type: "tarball",
            ref: "http://artifacts:8090/checkout-2.3.tgz",
            sha256: ARTIFACT_SHA,
          },
        },
      ],
      owner: "acc-owner",
    },
    {
      name: "regression",
      kind: "suite",
      runtime: { type: "binary", manager: "supervised" },
      healthPath: "/healthz",
      environments: ["staging"],
      tier: "low",
      dependencies: [],
      configurationItems: [],
      versions: [],
    },
  ],
  approvalPolicies: [
    {
      id: "prod-named",
      description: "Production deploys",
      match: { environments: ["production"], actionTypes: ["deploy"] },
      effect: "named",
      approvers: ["acc-approver"],
      reason: "Production changes need a named approver.",
    },
    {
      id: "staging-suites",
      description: "Test runs on staging",
      match: { environments: ["staging"], actionTypes: ["run_suite"] },
      effect: "auto_approve",
      reason: "Test runs on staging change nothing people use.",
    },
  ],
  autoApprove: { actionTypes: ["run_suite"], environments: ["staging"] },
  ecoMode: "balanced",
  carbonWeight: 0.5,
  goals: [],
  sources: { freezeLabel: "nexus-freeze", runbookLabel: "nexus-runbook", confluenceSpaces: [] },
  transitionStatus: null,
  planTtlSec: 86_400,
  handoffAfterSec: 600,
  limits: { runsConcurrent: 2, runsPerHour: 20, queueCap: 10 },
  sandbox: { attached: true, attachedAt: "2026-12-08T09:00:00Z", lastError: null },
  demo: { projectKey: null, approverAccountId: null },
};

export const siteSettings = (patch: Partial<SiteSettings> = {}): SiteSettings => ({
  ...clone(SETTINGS),
  ...patch,
});

const NODE: NodeInfo = {
  nodeId: "nod_01JF3Z8Q4M5N6P7R8S9T0VWXYZ",
  name: "eu-1-a",
  kind: "sandbox",
  siteId: null,
  region: "eu-1",
  gridZone: "DE",
  environments: ["staging", "production"],
  status: "online",
  lastHeartbeatAt: "2026-12-08T10:01:55Z",
  load1: 0.42,
  running: 1,
  power: { idleW: 20, maxW: 65 },
  costPerHour: { amount: 0.05, currency: "USD" },
  capabilities: {
    managers: ["supervised"],
    runtimes: ["node", "python"],
    traffic: "embedded",
    os: "linux",
    arch: "amd64",
  },
  agentVersion: "0.1.0",
  services: [{ siteId: "site-1", service: "checkout", version: "2.2", active: true }],
};

export const nodeInfo = (patch: Partial<NodeInfo> = {}): NodeInfo => ({ ...clone(NODE), ...patch });

export const outboxItem = (patch: Partial<OutboxItem> = {}): OutboxItem => ({
  outboxId: "obx_01JF3Z8Q4M5N6P7R8S9T0VWXYZ",
  issueKey: "DEMO-1",
  issueId: "10001",
  kind: "receipt",
  body: {
    type: "doc",
    version: 1,
    content: [{ type: "paragraph", content: [{ type: "text", text: "Receipt NX-7F3K-2Q" }] }],
  },
  dedupeKey: "receipt:rcp_01JF3Z8Q4M5N6P7R8S9T0VWXYZ",
  attempts: 3,
  createdAt: "2026-12-08T10:08:06Z",
  ...patch,
});
