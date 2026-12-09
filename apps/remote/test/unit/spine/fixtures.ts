// Shared fixtures for the spine's unit tests: realistic steps from the stub expansion table.
import type { Step, ToolResult } from "@nexus/contracts";
import { expandSteps } from "../../../src/fleet-client/expand.js";
import type { RunRow, RunStepRow, TaskRow, TaskSnapshot } from "../../../src/orchestrator/types.js";

export const NODE_A = "nod_01JZ0000000000000000000EU1";
export const NODE_B = "nod_01JZ0000000000000000000EU2";
const art = (v: string) => ({
  type: "tarball" as const,
  ref: `http://artifacts/${v}.tgz`,
  sha256: "a".repeat(64),
});

export function canarySteps(strategy: "canary" | "blue_green" = "canary"): Step[] {
  return expandSteps({
    siteId: "site-1",
    actions: [
      { type: "deploy", service: "checkout", version: "2.3", environment: "staging", strategy },
    ],
    placement: { region: "eu-1", nodeIds: [NODE_A, NODE_B], notBefore: "2026-12-08T10:00:00Z" },
    services: [
      {
        name: "checkout",
        kind: "service",
        runtime: { type: "node", manager: "supervised" },
        port: 8080,
        artifacts: [
          { version: "2.2", artifact: art("2.2") },
          { version: "2.3", artifact: art("2.3") },
        ],
        current: [
          { nodeId: NODE_A, version: "2.2" },
          { nodeId: NODE_B, version: "2.2" },
        ],
      },
    ],
    healthChecks: [],
  });
}

export function pendingRows(steps: Step[], runId = "run_1"): Map<string, RunStepRow> {
  return new Map(
    steps.map((s) => [
      s.stepId,
      {
        runId,
        stepId: s.stepId,
        status: "pending",
        attempts: 0,
        uncertainRetries: 0,
        applied: "no",
        final: false,
        warning: false,
        retryAt: null,
        dispatchId: null,
        executionId: null,
        errorCode: null,
        classification: null,
        startedAt: null,
        finishedAt: null,
      },
    ]),
  );
}

export function runRow(over: Partial<RunRow> = {}): RunRow {
  return {
    runId: "run_1",
    siteId: "site-1",
    taskId: "tsk_1",
    planId: "pln_1",
    fleetStatus: "ready",
    phase: "forward",
    compensationReason: null,
    failureReason: null,
    queuePosition: null,
    notBefore: null,
    outcome: null,
    outcomeCertain: true,
    closeReason: null,
    warnings: [],
    offlineNodes: [],
    lastSeq: 0,
    cpuMs: 0,
    startedAt: null,
    finishedAt: null,
    createdAt: "2026-12-08T10:00:00Z",
    updatedAt: "2026-12-08T10:00:00Z",
    ...over,
  };
}

export type Kind = "success" | "transient" | "permanent" | "uncertain" | "policy" | "canceled";

export function toolResult(
  step: Step,
  attempt: number,
  kind: Kind,
  opts: { applied?: "yes" | "no" | "unknown"; code?: string; at?: string } = {},
): ToolResult {
  const status = {
    success: "succeeded",
    transient: "failed",
    permanent: "failed",
    uncertain: "unknown",
    policy: "rejected",
    canceled: "canceled",
  }[kind] as ToolResult["status"];
  const classification = {
    success: "success",
    transient: "transient_failure",
    permanent: "permanent_failure",
    uncertain: "uncertain",
    policy: "policy_violation",
    canceled: "permanent_failure",
  }[kind] as ToolResult["classification"];
  const applied =
    opts.applied ?? (kind === "success" ? "yes" : kind === "uncertain" ? "unknown" : "no");
  return {
    executionId: `exe_${step.stepId}_${attempt}`,
    correlation: {
      siteId: "site-1",
      taskId: "tsk_1",
      runId: "run_1",
      stepId: step.stepId,
      attempt,
      dispatchId: "dsp_1",
    },
    tool: "fleet.step",
    action: step.kind,
    nodeId: step.nodeId,
    status,
    classification,
    retryable: kind === "transient",
    output: {},
    error:
      kind === "success"
        ? null
        : {
            code: (opts.code ??
              (kind === "policy"
                ? "NOT_ALLOWED"
                : kind === "canceled"
                  ? "CANCELED"
                  : kind === "uncertain"
                    ? "TIMEOUT"
                    : "START_FAILED")) as NonNullable<ToolResult["error"]>["code"],
            message: "step result",
          },
    sideEffects: { applied, reversible: true, resources: [] },
    metrics: { cpuMs: 100, wallMs: 200 },
    startedAt: opts.at ?? "2026-12-08T10:00:01Z",
    finishedAt: opts.at ?? "2026-12-08T10:00:02Z",
  };
}

export function taskRow(over: Partial<TaskRow> = {}): TaskRow {
  return {
    taskId: "tsk_01JZ00000000000000000000T1",
    siteId: "site-1",
    contextId: "ctx_01JZ00000000000000000000C1",
    messageId: "m-1",
    issueKey: "OPS-142",
    issueId: "10042",
    state: "received",
    invocation: "assign",
    requesterId: "acc-requester",
    requesterType: "atlassian",
    request: {
      taskId: "tsk_01JZ00000000000000000000T1",
      siteId: "site-1",
      issueKey: "OPS-142",
      issueId: "10042",
      text: "Deploy checkout 2.3 to staging",
      invocation: "assign",
      requester: { accountId: "acc-requester", accountType: "atlassian" },
      receivedAt: "2026-12-08T10:00:00.000Z",
    },
    statusLine: "Received. Reading OPS-142.",
    a2ui: false,
    planId: null,
    runId: null,
    plannerResult: null,
    clarify: null,
    pendingTerminal: null,
    cancelRequested: false,
    cancelReason: null,
    outcome: null,
    receiptId: null,
    createdAt: "2026-12-08T10:00:00.000Z",
    updatedAt: "2026-12-08T10:00:00.000Z",
    finishedAt: null,
    ...over,
  };
}

export function snapshotOf(
  task: Partial<TaskRow> = {},
  over: Partial<TaskSnapshot> = {},
): TaskSnapshot {
  return {
    task: taskRow(task),
    plan: null,
    approvals: [],
    receipt: null,
    context: null,
    statusLines: [],
    ...over,
  };
}
