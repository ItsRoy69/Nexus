// serviceSpec (D28): a node's running version counts as "current" only on a node that serves the
// action's one environment, so a change is never called "already done" from another environment.
import { readFileSync } from "node:fs";
import type { CatalogEntry, NodeInfo } from "@nexus/contracts";
import { describe, expect, it } from "vitest";
import { serviceSpec } from "../../../src/orchestrator/engine.js";

const ROOT = new URL("../../../../../", import.meta.url);
const catalog = JSON.parse(readFileSync(new URL("demo/services/catalog.json", ROOT), "utf8")) as
  | CatalogEntry[]
  | { services: CatalogEntry[] };
const checkout = (Array.isArray(catalog) ? catalog : catalog.services).find(
  (e) => e.name === "checkout",
) as CatalogEntry;
const golden = JSON.parse(readFileSync(new URL("demo/golden/DEMO-7/nodes.json", ROOT), "utf8")) as
  | NodeInfo[]
  | { nodes: NodeInfo[] };
const base = (Array.isArray(golden) ? golden : golden.nodes)[0] as NodeInfo;

function node(environments: string[], version: string, siteId: string | null = "site-1"): NodeInfo {
  return {
    ...base,
    environments,
    services: [{ siteId, service: "checkout", version, active: true }],
  };
}

describe("serviceSpec current versions (D28)", () => {
  it("reports what a single-environment node runs for that environment", () => {
    const spec = serviceSpec(checkout, [node(["production"], "2.3")], "site-1", "production");
    expect(spec.current).toEqual([{ nodeId: base.nodeId, version: "2.3" }]);
  });

  it("never reads another environment's instance on a shared node", () => {
    // Staging runs 2.3 on a node that serves both: production's version there is unknown.
    const spec = serviceSpec(
      checkout,
      [node(["staging", "production"], "2.3")],
      "site-1",
      "production",
    );
    expect(spec.current).toEqual([{ nodeId: base.nodeId, version: null }]);
  });

  it("ignores a node of another environment and another site's instances", () => {
    expect(
      serviceSpec(checkout, [node(["staging"], "2.3")], "site-1", "production").current[0]?.version,
    ).toBeNull();
    expect(
      serviceSpec(checkout, [node(["production"], "2.3", "site-2")], "site-1", "production")
        .current[0]?.version,
    ).toBeNull();
  });

  it("has no current versions without an environment (the sandbox attach)", () => {
    expect(serviceSpec(checkout, [], "site-1", null).current).toEqual([]);
  });
});
