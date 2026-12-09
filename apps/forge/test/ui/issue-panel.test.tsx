// The issue panel rendered with the real @forge/react reconciler, the real C2 client and a
// scripted transport, so paths, bodies and error mapping are the ones the app sends.
import type { IssueState, TaskSummary } from "@nexus/contracts";
import { describe, expect, it } from "vitest";
import { IssuePanel } from "../../src/frontend/issue-panel/IssuePanel";
import { createC2Client } from "../../src/shared/c2-client";
import { issueState, PLAN_HASH, PLAN_ID, RUN_ID, TASK_ID, UTC } from "../fixtures";
import { type Answer, errorBody, fakeTransport, json } from "../helpers/fake-transport";
import {
  button,
  buttonLabels,
  byType,
  click,
  type ForgeNode,
  findAll,
  manualScheduler,
  render,
  settle,
  textOf,
  type,
} from "./render";

const ISSUE_PATH = "/panel/v1/issues/DEMO-1";
const OTHER_HASH = "9".repeat(64);

function approval(decision: "approved" | "rejected", note: string | null = null) {
  return {
    approvalId: "apr_1",
    siteId: "site-1",
    taskId: TASK_ID,
    planId: PLAN_ID,
    planHash: PLAN_HASH,
    decision,
    by: "acc-approver",
    via: "panel",
    note,
    at: "2026-12-08T10:02:30Z",
  };
}

const canceled: TaskSummary = {
  taskId: TASK_ID,
  issueKey: "DEMO-1",
  state: "canceled",
  outcome: "canceled",
  action: "deploy",
  service: "checkout",
  environment: "production",
  version: "2.3",
  requester: "acc-requester",
  statusLine: "Canceled.",
  createdAt: "2026-12-08T10:00:00Z",
  updatedAt: "2026-12-08T10:02:40Z",
};

function withPlan(patch: Partial<NonNullable<IssueState["plan"]>>, state = issueState()) {
  const plan = state.plan;
  if (!plan) throw new Error("fixture has a plan");
  return { ...state, plan: { ...plan, ...patch } };
}

async function mount(...answers: Answer[]) {
  const fake = fakeTransport(...answers);
  const client = createC2Client({ transport: fake.transport });
  const clock = manualScheduler();
  let keys = 0;
  const root = await render(
    <IssuePanel
      issueKey="DEMO-1"
      client={client}
      scheduler={clock.scheduler}
      viewer={UTC}
      newKey={() => {
        keys += 1;
        return `key-${keys}`;
      }}
    />,
  );
  await settle();
  return { root, fake, clock };
}

const modal = (root: ForgeNode): ForgeNode => {
  const found = byType(root, "Modal")[0];
  if (!found) throw new Error("no modal is open");
  return found;
};

const sectionTitles = (root: ForgeNode) =>
  byType(root, "SectionMessage").map((s) => String(s.props.title ?? ""));

describe("IssuePanel", () => {
  it("loads the work item's state from C2 and shows the plan", async () => {
    const { root, fake } = await mount(json(200, issueState()));
    expect(fake.requests[0]).toMatchObject({ method: "GET", path: ISSUE_PATH });
    const text = textOf(root);
    expect(text).toContain("Deploy checkout 2.3 to production (canary)");
    expect(text).toContain("Awaiting approval");
    expect(text).toContain("Replayed carbon data");
    const hash = byType(root, "Tooltip").find((t) => t.props.content === PLAN_HASH);
    expect(hash && textOf(hash)).toBe(PLAN_HASH.slice(0, 8));
  });

  it("offers only the actions the cloud allows", async () => {
    const { root } = await mount(json(200, issueState()));
    expect(buttonLabels(root)).toEqual(
      expect.arrayContaining(["Approve", "Reject", "Cancel task"]),
    );
    expect(buttonLabels(root)).not.toContain("Run now");

    const none = { approve: false, reject: false, runNow: false, cancel: false };
    const { root: viewer } = await mount(json(200, issueState({ can: none })));
    for (const label of ["Approve", "Reject", "Run now", "Cancel task"]) {
      expect(buttonLabels(viewer)).not.toContain(label);
    }
  });

  it("approves the plan hash that is on screen, then reloads", async () => {
    const { root, fake } = await mount(
      json(200, issueState()),
      json(200, approval("approved")),
      json(200, issueState()),
    );
    await click(button(root, "Approve"));
    expect(textOf(modal(root))).toContain(PLAN_HASH.slice(0, 8));
    await click(button(modal(root), "Approve plan"));

    const post = fake.requests[1];
    expect(post).toMatchObject({ method: "POST", path: "/panel/v1/approvals" });
    expect(post?.body).toEqual({ planId: PLAN_ID, planHash: PLAN_HASH, decision: "approved" });
    expect(post?.headers["idempotency-key"]).toBe("key-1");
    expect(fake.requests[2]).toMatchObject({ method: "GET", path: ISSUE_PATH });
    expect(textOf(root)).toContain("You approved the plan.");
    expect(byType(root, "Modal")).toHaveLength(0);
  });

  it.each([
    ["plan_changed", "The plan changed"],
    ["plan_expired", "This plan expired"],
    ["already_decided", "Already decided"],
  ])("explains a 409 %s and shows the reloaded plan", async (reason, title) => {
    const { root, fake } = await mount(
      json(200, issueState()),
      errorBody(409, "CONFLICT", "Conflict.", { reason }),
      json(200, withPlan({ planHash: OTHER_HASH })),
    );
    await click(button(root, "Approve"));
    await click(button(modal(root), "Approve plan"));
    expect(sectionTitles(root)).toContain(title);
    expect(textOf(root)).not.toContain("You approved the plan.");
    expect(fake.requests[2]).toMatchObject({ method: "GET", path: ISSUE_PATH });
    expect(byType(root, "Tooltip").some((t) => t.props.content === OTHER_HASH)).toBe(true);
  });

  it("says so when the cloud refuses the approver", async () => {
    const { root } = await mount(
      json(200, issueState()),
      errorBody(403, "FORBIDDEN", "Not an approver."),
      json(200, issueState()),
    );
    await click(button(root, "Approve"));
    await click(button(modal(root), "Approve plan"));
    expect(textOf(root)).toContain("You aren't an approver for this plan.");
  });

  it("needs a reason to reject and sends it trimmed", async () => {
    const { root, fake } = await mount(
      json(200, issueState()),
      json(200, approval("rejected", "Wrong build")),
      json(200, issueState()),
    );
    await click(button(root, "Reject"));
    const confirm = () => button(modal(root), "Reject plan");
    expect(confirm()?.props.isDisabled).toBe(true);
    await type(byType(modal(root), "TextArea")[0], "  Wrong build  ");
    expect(confirm()?.props.isDisabled).toBe(false);
    await click(confirm());
    expect(fake.requests[1]?.body).toEqual({
      planId: PLAN_ID,
      planHash: PLAN_HASH,
      decision: "rejected",
      note: "Wrong build",
    });
    expect(textOf(root)).toContain("You rejected the plan.");
  });

  it("starts a scheduled run now and shows the state the cloud returns", async () => {
    const can = { approve: false, reject: false, runNow: true, cancel: true };
    const scheduled = issueState({
      can,
      run: {
        runId: RUN_ID,
        status: "scheduled",
        queuePosition: null,
        notBefore: "2026-12-08T11:00:00Z",
      },
    });
    const running = issueState({
      can: { ...can, runNow: false },
      run: { runId: RUN_ID, status: "active", queuePosition: null, notBefore: null },
    });
    const { root, fake } = await mount(json(200, scheduled), json(200, running));
    expect(sectionTitles(root)).toContain("Scheduled");
    await click(button(root, "Run now"));
    expect(fake.requests[1]).toMatchObject({
      method: "POST",
      path: `/panel/v1/runs/${RUN_ID}/start-now`,
    });
    expect(fake.requests[1]?.body).toBeUndefined();
    expect(buttonLabels(root)).not.toContain("Run now");
    expect(textOf(root)).toContain("Starting now");
  });

  it("cancels with the reason given", async () => {
    const { root, fake } = await mount(
      json(200, issueState()),
      json(200, canceled),
      json(200, issueState()),
    );
    await click(button(root, "Cancel task"));
    await type(byType(modal(root), "TextArea")[0], "Not needed any more");
    await click(button(modal(root), "Cancel the task"));
    expect(fake.requests[1]).toMatchObject({
      method: "POST",
      path: `/panel/v1/tasks/${TASK_ID}/cancel`,
      body: { reason: "Not needed any more" },
    });
    expect(textOf(root)).toContain("You canceled this task.");
  });

  it("polls at the pace the cloud asks for", async () => {
    const { fake, clock } = await mount(
      json(200, issueState({ pollAfterSec: 5 })),
      json(200, issueState({ pollAfterSec: 20 })),
    );
    expect(clock.pending()).toEqual([5000]);
    await clock.advance(4999);
    expect(fake.requests).toHaveLength(1);
    await clock.advance(1);
    expect(fake.requests).toHaveLength(2);
    expect(clock.pending()).toEqual([20_000]);
  });

  it("shows an empty state for a work item NEXUS hasn't seen, and looks again slowly", async () => {
    const { root, clock } = await mount(errorBody(404, "NOT_FOUND", "Never seen."));
    const empty = byType(root, "EmptyState")[0];
    expect(empty?.props.header).toBe("NEXUS hasn't worked on this yet");
    expect(buttonLabels(root)).toEqual([]);
    expect(clock.pending()).toEqual([30_000]);
  });

  it("backs off while the cloud can't be reached, then recovers", async () => {
    const { root, clock } = await mount(
      new Error("socket hang up"),
      new Error("socket hang up"),
      json(200, issueState()),
    );
    expect(sectionTitles(root)).toContain("NEXUS can't be reached");
    expect(clock.pending()).toEqual([5000]);
    await clock.advance(5000);
    expect(clock.pending()).toEqual([10_000]);
    await clock.advance(10_000);
    expect(sectionTitles(root)).not.toContain("NEXUS can't be reached");
    expect(textOf(root)).toContain("Deploy checkout 2.3 to production (canary)");
    expect(clock.pending()).toEqual([5000]);
  });

  it("renders ticket text as plain text and drops unsafe links", async () => {
    const evil = '<img src=x onerror="alert(1)"> **bold** [click](javascript:alert(1))';
    const base = issueState();
    const context = base.context;
    if (!context) throw new Error("fixture has context");
    const state = withPlan(
      { summary: evil },
      issueState({
        statusLines: [{ at: "2026-12-08T10:01:00Z", text: evil, level: "info" }],
        context: {
          ...context,
          sources: [{ kind: "page", title: evil, url: "javascript:alert(1)" }],
        },
      }),
    );
    const { root } = await mount(json(200, state));
    const strings = findAll(root, (n) => n.type === "String" && n.props.text === evil);
    expect(strings.length).toBeGreaterThanOrEqual(3);
    const links = byType(root, "Link").map((l) => String(l.props.href));
    expect(links.some((href) => href.toLowerCase().startsWith("javascript"))).toBe(false);
    const interpreting = findAll(root, (n) => /markdown|adf|html/i.test(n.type));
    expect(interpreting).toHaveLength(0);
  });
});
