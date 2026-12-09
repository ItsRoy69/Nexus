// Panel read models: poll intervals (E10.1), run status, task summaries, and who may do what.
import type { Approval } from "@nexus/contracts";
import { describe, expect, it } from "vitest";
import type { PlanRow } from "../../../src/orchestrator/types.js";
import {
  panelRunStatus,
  permissions,
  pollAfterSec,
  taskSummary,
} from "../../../src/orchestrator/views.js";
import { runRow, taskRow } from "./fixtures.js";

const HASH = "ab".repeat(32);
const plan = (over: Partial<PlanRow["plan"]> = {}): PlanRow =>
  ({
    plan: {
      planId: "pln_1",
      planHash: HASH,
      status: "proposed",
      actions: [
        { type: "rollback", service: "checkout", environment: "production", toVersion: "2.2" },
      ],
      policy: { approvers: ["acc-approver"], selfApprovable: false },
      ...over,
    },
    extras: {},
  }) as unknown as PlanRow;

describe("views", () => {
  it("polls quickly while working, slower while waiting, slowly when done", () => {
    expect(pollAfterSec("planning")).toBe(2);
    expect(pollAfterSec("running")).toBe(2);
    expect(pollAfterSec("awaiting_panel")).toBe(5);
    expect(pollAfterSec("scheduled")).toBe(5);
    expect(pollAfterSec("done")).toBe(30);
    expect(pollAfterSec(null)).toBe(30);
  });

  it("shows a run still being created as queued", () => {
    expect(panelRunStatus(runRow({ fleetStatus: "creating" }))).toBe("queued");
    expect(panelRunStatus(runRow({ fleetStatus: "scheduled" }))).toBe("scheduled");
  });

  it("summarises a rollback task with its target version", () => {
    const s = taskSummary(taskRow({ state: "awaiting_panel" }), plan());
    expect(s).toMatchObject({
      action: "rollback",
      service: "checkout",
      environment: "production",
      version: "2.2",
    });
  });

  it("lets a listed approver decide, never the requester under a no-self-approval policy", () => {
    const task = taskRow({ state: "awaiting_panel", planId: "pln_1" });
    const base = { task, plan: plan(), run: null, approvals: [] as Approval[], admin: false };
    expect(
      permissions({ ...base, actor: { accountId: "acc-approver", accountType: "atlassian" } }),
    ).toMatchObject({
      approve: true,
      reject: true,
      cancel: true,
    });
    expect(
      permissions({ ...base, actor: { accountId: "acc-requester", accountType: "atlassian" } }),
    ).toMatchObject({
      approve: false,
      cancel: true,
    });
    expect(
      permissions({ ...base, actor: { accountId: "acc-stranger", accountType: "atlassian" } }),
    ).toEqual({
      approve: false,
      reject: false,
      runNow: false,
      cancel: false,
    });
    expect(permissions({ ...base, actor: null })).toMatchObject({ approve: false, cancel: false });
  });

  it("offers run-now only for scheduled runs, and nothing after a decision or a cancel", () => {
    const actor = { accountId: "acc-approver", accountType: "atlassian" as const };
    const scheduled = permissions({
      task: taskRow({ state: "scheduled", planId: "pln_1" }),
      plan: plan({ status: "approved" }),
      run: runRow({ fleetStatus: "scheduled" }),
      approvals: [],
      actor,
      admin: false,
    });
    expect(scheduled).toMatchObject({ runNow: true, approve: false });
    const decided = permissions({
      task: taskRow({ state: "awaiting_panel", planId: "pln_1" }),
      plan: plan(),
      run: null,
      approvals: [{ planId: "pln_1", by: "acc-approver" } as Approval],
      actor,
      admin: false,
    });
    expect(decided.approve).toBe(false);
    const canceling = permissions({
      task: taskRow({ state: "awaiting_panel", planId: "pln_1", cancelRequested: true }),
      plan: plan(),
      run: null,
      approvals: [],
      actor,
      admin: true,
    });
    expect(canceling).toEqual({ approve: false, reject: false, runNow: false, cancel: false });
  });
});
