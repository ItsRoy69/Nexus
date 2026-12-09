// E4.1: the paraphrase set (demo/golden/paraphrases.json) through the rule-based planner.
import { readFileSync } from "node:fs";
import path from "node:path";
import { type Action, check, PlannerResult, type Request } from "@nexus/contracts";
import { describe, expect, it } from "vitest";
import { createPlanner } from "../../../src/planner/index.js";
import type { ServiceHistory } from "../../../src/ports.js";
import { ANCHOR, demoSettings, GOLDEN_DIR, GOLDEN_NOW, REQUESTER } from "../goldens/fixtures.js";

interface Case {
  text: string;
  expect: { kind: PlannerResult["kind"]; action?: Action; missing?: string[] };
  history?: Record<string, ServiceHistory>;
}
const SET = JSON.parse(readFileSync(path.join(GOLDEN_DIR, "paraphrases.json"), "utf8")) as {
  cases: Case[];
};

const request = (text: string): Request => ({
  taskId: "tsk_01KEQ0000000000000000000T1",
  siteId: ANCHOR.siteId,
  issueKey: "DEMO-1",
  issueId: "10001",
  text,
  invocation: "chat",
  requester: { accountId: REQUESTER, accountType: "atlassian" },
  receivedAt: GOLDEN_NOW,
});

describe("paraphrase set (rule-based planner)", () => {
  const planner = createPlanner({
    llm: null,
    db: null,
    limits: { monthlyCalls: 0, dailyCallsPerSite: 0 },
  });
  const settings = demoSettings();

  it("has about 40 phrasings", () => {
    expect(SET.cases.length).toBeGreaterThanOrEqual(40);
  });

  it.each(SET.cases.map((c) => [c.text, c] as const))("%s", async (_text, c) => {
    const result = await planner.plan({
      request: request(c.text),
      context: null,
      settings,
      history: c.history ?? {},
      now: new Date(GOLDEN_NOW),
    });
    expect(check(PlannerResult, result)).toBe(true);
    expect(result.meta.engine).toBe("rules");
    expect(result.kind).toBe(c.expect.kind);
    if (result.kind === "plan") expect(result.actions).toEqual([c.expect.action]);
    if (result.kind === "clarify") expect(result.missing).toEqual(c.expect.missing);
  });
});
