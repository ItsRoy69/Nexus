// Loads the goldens (demo/golden) and the demo pack for the module tests. Everything is pinned to
// demo/golden/golden.json's `now`; nothing here reads the clock or the network.
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  type CarbonSnapshot,
  type CatalogEntry,
  type NodeInfo,
  type PlannerResult,
  parse,
  type Request,
  SiteSettings,
  type SiteSettings as SiteSettingsT,
  type WorkContext,
} from "@nexus/contracts";
import type { ServiceHistory } from "../../../src/ports.js";

export const REPO_ROOT = fileURLToPath(new URL("../../../../../", import.meta.url));
export const GOLDEN_DIR = path.join(REPO_ROOT, "demo", "golden");
export const CARBON_DIR = path.join(REPO_ROOT, "demo", "carbon");

const readJson = <T>(file: string): T => JSON.parse(readFileSync(file, "utf8")) as T;

export interface GoldenAnchor {
  now: string;
  siteId: string;
  timeZone: string;
  accounts: { requester: string; approver: string };
}
export const ANCHOR = readJson<GoldenAnchor>(path.join(GOLDEN_DIR, "golden.json"));
export const GOLDEN_NOW = ANCHOR.now;
export const REQUESTER = ANCHOR.accounts.requester;
export const APPROVER = ANCHOR.accounts.approver;

export const CATALOG = readJson<CatalogEntry[]>(path.join(GOLDEN_DIR, "catalog.json"));

/** The demo pack's settings with the golden approver and the golden catalog filled in. */
export function demoSettings(): SiteSettingsT {
  const raw = readFileSync(path.join(REPO_ROOT, "demo", "pack.json"), "utf8").replaceAll(
    "{{approver}}",
    APPROVER,
  );
  const pack = JSON.parse(raw) as { settings: SiteSettingsT };
  return parse(SiteSettings, { ...pack.settings, services: CATALOG }, "demo settings");
}

export interface GoldenIssue {
  key: string;
  id: string;
  projectKey: string;
  invocation: Request["invocation"];
  summary: string;
  description: string;
  comment: string | null;
  requester: "requester" | "approver";
  approval: { by: string; decision: string; note: string | null } | null;
}

export interface GoldenExpected {
  planner: { kind: PlannerResult["kind"]; action?: Record<string, unknown> };
  policy: {
    verdict: string;
    rule: string;
    approvers?: string[];
    selfApprovable?: boolean;
    risk?: string;
  };
  placement: {
    feasible: boolean;
    mode: string;
    region: string;
    nodes: string[];
    notBefore?: string;
    excludedRegions?: string[];
  } | null;
}

export interface Scenario {
  key: string;
  issue: GoldenIssue;
  context: WorkContext;
  nodes: NodeInfo[];
  carbon: CarbonSnapshot;
  history: Record<string, ServiceHistory>;
  expected: GoldenExpected;
}

export const SCENARIOS = [
  "DEMO-1",
  "DEMO-2",
  "DEMO-3",
  "DEMO-4",
  "DEMO-5",
  "DEMO-6",
  "DEMO-7",
  "DEMO-8",
];

export function loadScenario(key: string): Scenario {
  const dir = path.join(GOLDEN_DIR, key);
  return {
    key,
    issue: readJson(path.join(dir, "issue.json")),
    context: readJson(path.join(dir, "context.json")),
    nodes: readJson(path.join(dir, "nodes.json")),
    carbon: readJson(path.join(dir, "carbon.json")),
    history: readJson(path.join(dir, "history.json")),
    expected: readJson(path.join(dir, "expected.json")),
  };
}

export const accountFor = (role: string): string =>
  role === "approver" ? APPROVER : role === "requester" ? REQUESTER : role;

/** The request the orchestrator would build from what Jira sends on assignment. */
export function requestFor(s: Scenario, over: Partial<Request> = {}): Request {
  return {
    taskId: "tsk_01KEQ0000000000000000000T1",
    siteId: ANCHOR.siteId,
    issueKey: s.issue.key,
    issueId: s.issue.id,
    text: `${s.issue.summary}\n\n${s.issue.description}`,
    invocation: s.issue.invocation,
    requester: { accountId: accountFor(s.issue.requester), accountType: "atlassian" },
    receivedAt: GOLDEN_NOW,
    ...over,
  };
}

export const nodeName = (nodes: NodeInfo[], id: string): string =>
  nodes.find((n) => n.nodeId === id)?.name ?? id;
