// The stub fleet's expansion follows the README table (D17): deterministic IDs, dependencies and
// compensations that undo starts and switches.
import { DEFAULT_HEALTH_CHECK, NexusError } from "@nexus/contracts";
import { planHash } from "@nexus/contracts/crypto";
import { describe, expect, it } from "vitest";
import { expandSteps } from "../../../src/fleet-client/expand.js";
import { canarySteps, NODE_A, NODE_B } from "./fixtures.js";

describe("expandSteps", () => {
  it("expands a canary deploy: pull both, then node by node, then stop the old version", () => {
    const steps = canarySteps();
    const forward = steps.filter((s) => s.phase === "forward");
    expect(
      forward.map(
        (s) => `${s.stepId}:${s.kind}:${s.nodeId === NODE_A ? "A" : "B"}:${s.dependsOn.join("+")}`,
      ),
    ).toEqual([
      "s01:pull:A:",
      "s02:pull:B:",
      "s03:start:A:s01+s02",
      "s04:health_check:A:s03",
      "s05:switch_traffic:A:s04",
      "s06:start:B:s05",
      "s07:health_check:B:s06",
      "s08:switch_traffic:B:s07",
      "s09:stop:A:s05+s08",
      "s10:stop:B:s05+s08",
    ]);
    const comp = steps.filter((s) => s.phase === "compensate");
    expect(comp.map((s) => `${s.stepId}<${s.compensates}:${s.kind}`)).toEqual([
      "c03<s03:stop",
      "c05<s05:switch_traffic",
      "c06<s06:stop",
      "c08<s08:switch_traffic",
    ]);
    expect(comp.find((s) => s.stepId === "c05")?.params).toMatchObject({
      toVersion: "2.2",
      fromVersion: "2.3",
    });
    expect(steps.find((s) => s.stepId === "s03")?.label).toBe(
      `Start checkout 2.3 beside 2.2 on ${NODE_A}.`,
    );
    expect(steps.find((s) => s.stepId === "s04")?.params.path).toBe(
      DEFAULT_HEALTH_CHECK("/healthz").path,
    );
  });

  it("expands blue-green: traffic switches only after every node is healthy", () => {
    const steps = canarySteps("blue_green").filter((s) => s.phase === "forward");
    const checks = steps.filter((s) => s.kind === "health_check").map((s) => s.stepId);
    for (const sw of steps.filter((s) => s.kind === "switch_traffic")) {
      expect(sw.dependsOn).toEqual(checks);
    }
  });

  it("is deterministic, so the plan hash is stable", () => {
    const placement = {
      region: "eu-1",
      nodeIds: [NODE_B, NODE_A],
      notBefore: "2026-12-08T10:00:00Z",
    };
    const a = canarySteps();
    const b = canarySteps();
    expect(
      planHash(
        [
          {
            type: "deploy",
            service: "checkout",
            version: "2.3",
            environment: "staging",
            strategy: "canary",
          },
        ],
        a,
        placement,
      ),
    ).toBe(
      planHash(
        [
          {
            type: "deploy",
            service: "checkout",
            version: "2.3",
            environment: "staging",
            strategy: "canary",
          },
        ],
        b,
        placement,
      ),
    );
  });

  it("refuses more than one action, unknown services and versions without an artifact", () => {
    const base = {
      siteId: "s",
      placement: { region: "eu-1", nodeIds: [NODE_A], notBefore: "2026-12-08T10:00:00Z" },
      services: [],
      healthChecks: [],
    };
    const deploy = {
      type: "deploy" as const,
      service: "checkout",
      version: "9.9",
      environment: "staging",
      strategy: "canary" as const,
    };
    expect(() => expandSteps({ ...base, actions: [deploy, deploy] })).toThrow(NexusError);
    expect(() => expandSteps({ ...base, actions: [deploy] })).toThrow(/No service spec/);
  });
});
