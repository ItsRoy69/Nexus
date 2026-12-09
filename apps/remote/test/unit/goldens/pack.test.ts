// demo/pack.json is the settings the demo installs (D23). With {{approver}} filled in and the
// services from demo/services/catalog.json (the node-agent build writes that file), it must be valid
// SiteSettings, and the catalog must hold every service, environment and version the goldens use.
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import {
  type Action,
  actionTarget,
  type CatalogEntry,
  check,
  errors,
  SiteSettings,
} from "@nexus/contracts";
import { describe, expect, it } from "vitest";
import { APPROVER, loadScenario, REPO_ROOT, SCENARIOS } from "./fixtures.js";

const PACK = path.join(REPO_ROOT, "demo", "pack.json");
const SERVICES = path.join(REPO_ROOT, "demo", "services", "catalog.json");
const hasCatalog = existsSync(SERVICES);
const MISSING =
  "SKIPPED: demo/services/catalog.json doesn't exist yet (the node-agent build writes it)";

const services = () => JSON.parse(readFileSync(SERVICES, "utf8")) as CatalogEntry[];

describe("demo pack", () => {
  it("uses the {{approver}} placeholder and no other", () => {
    const raw = readFileSync(PACK, "utf8");
    expect(raw).toContain("{{approver}}");
    expect(raw.replaceAll("{{approver}}", "").match(/\{\{[^}]*\}\}/g)).toBeNull();
  });

  it.skipIf(!hasCatalog)(
    hasCatalog ? "is valid SiteSettings with demo/services/catalog.json" : MISSING,
    () => {
      const pack = JSON.parse(readFileSync(PACK, "utf8").replaceAll("{{approver}}", APPROVER)) as {
        settings: Record<string, unknown>;
      };
      const settings = { ...pack.settings, services: services() };
      expect(errors(SiteSettings, settings, 10)).toEqual([]);
      expect(check(SiteSettings, settings)).toBe(true);
    },
  );

  it.skipIf(!hasCatalog)(
    hasCatalog ? "has every service, environment and version the goldens ask for" : MISSING,
    () => {
      const catalog = services();
      for (const key of SCENARIOS) {
        const action = loadScenario(key).expected.planner.action as Action | undefined;
        if (!action) continue;
        const entry = catalog.find((e) => e.name === actionTarget(action));
        expect(entry, `${key}: ${actionTarget(action)} isn't in the catalog`).toBeDefined();
        expect(entry?.environments, key).toContain(action.environment);
        const version = action.type === "rollback" ? action.toVersion : action.version;
        if (version)
          expect(
            entry?.versions.map((v) => v.version),
            key,
          ).toContain(version);
      }
    },
  );
});
