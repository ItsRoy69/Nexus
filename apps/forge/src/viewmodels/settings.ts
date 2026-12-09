// Settings tab: checks a SiteSettings draft before PUT and edits it immutably. The checks only catch
// mistakes early; the cloud validates and authorises every save (403 not admin, 409 stale version).
import {
  ACTION_TYPES,
  type ActionType,
  type ApprovalPolicyRule,
  type CatalogEntry,
  ECO_MODE_WEIGHTS,
  type EcoMode,
  type EnvironmentSettings,
  type RegionSettings,
  type SiteSettings,
} from "@nexus/contracts";
import { DASH, joinParts, plural } from "./format";

export interface SettingsProblem {
  /** Where the problem is, e.g. "environments[1].name", so the form can mark the field. */
  path: string;
  message: string;
}

const ENV_NAME = /^[a-z][a-z0-9-]{1,31}$/;
const SERVICE_NAME = /^[a-z][a-z0-9-]{1,39}$/;
const POLICY_ID = /^[a-z0-9][a-z0-9_-]{0,63}$/;

export const ECO_MODES: readonly EcoMode[] = ["green", "balanced", "fast"];
export const ECO_MODE_TEXT: Record<EcoMode, string> = {
  green: "Greenest: wait for cleaner power when the work can wait",
  balanced: "Balanced: weigh carbon and speed equally",
  fast: "Fastest: start as soon as possible",
};

export const POLICY_EFFECTS: readonly ApprovalPolicyRule["effect"][] = [
  "auto_approve",
  "requester",
  "named",
  "deny",
];
export const POLICY_EFFECT_TEXT: Record<ApprovalPolicyRule["effect"], string> = {
  auto_approve: "Approve automatically",
  requester: "The requester may approve",
  named: "A named approver must approve",
  deny: "Refuse",
};

export const ACTION_TYPE_TEXT: Record<ActionType, string> = {
  deploy: "Deploy",
  run_suite: "Run a test suite",
  rollback: "Roll back",
};

export function isValidTimeZone(zone: string): boolean {
  if (!zone) return false;
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: zone });
    return true;
  } catch {
    return false;
  }
}

function isInt(n: unknown, min: number, max: number): boolean {
  return typeof n === "number" && Number.isInteger(n) && n >= min && n <= max;
}

function duplicates(values: string[]): Set<string> {
  const seen = new Set<string>();
  const dup = new Set<string>();
  for (const v of values) {
    if (seen.has(v)) dup.add(v);
    seen.add(v);
  }
  return dup;
}

export function validateSettings(s: SiteSettings): SettingsProblem[] {
  const problems: SettingsProblem[] = [];
  const add = (path: string, message: string) => problems.push({ path, message });

  if (!isValidTimeZone(s.timeZone)) {
    add("timeZone", "Use a time zone name like Europe/Berlin or Asia/Kolkata.");
  }

  // Environments
  if (s.environments.length === 0) add("environments", "Add at least one environment.");
  const envNames = s.environments.map((e) => e.name);
  const dupEnv = duplicates(envNames);
  const allAliases = new Map<string, number>();
  s.environments.forEach((env, i) => {
    const at = `environments[${i}]`;
    if (!ENV_NAME.test(env.name)) {
      add(`${at}.name`, "Use 2 to 32 lowercase letters, digits or dashes, starting with a letter.");
    } else if (dupEnv.has(env.name)) {
      add(`${at}.name`, `There's more than one environment called ${env.name}.`);
    }
    env.aliases.forEach((alias, j) => {
      const a = alias.trim().toLowerCase();
      if (a.length === 0 || a.length > 32) {
        add(`${at}.aliases[${j}]`, "An alias is 1 to 32 characters.");
      } else if (envNames.includes(a) && a !== env.name) {
        add(`${at}.aliases[${j}]`, `${alias} is already the name of another environment.`);
      } else if (allAliases.has(a) && allAliases.get(a) !== i) {
        add(`${at}.aliases[${j}]`, `${alias} is used by more than one environment.`);
      }
      allAliases.set(a, i);
    });
    if (env.approvers.some((id) => id.trim().length === 0 || id.length > 128)) {
      add(`${at}.approvers`, "Every approver must be a person picked from the list.");
    }
    if (env.requireNamedApprover && env.approvers.length === 0) {
      add(
        `${at}.approvers`,
        `${env.name || "This environment"} needs at least one named approver.`,
      );
    }
  });

  // Regions
  const dupRegion = duplicates(s.regions.map((r) => r.name));
  s.regions.forEach((region, i) => {
    const at = `regions[${i}]`;
    if (region.name.trim().length === 0 || region.name.length > 32) {
      add(`${at}.name`, "A region name is 1 to 32 characters.");
    } else if (dupRegion.has(region.name)) {
      add(`${at}.name`, `There's more than one region called ${region.name}.`);
    }
    if (region.gridZone.trim().length === 0 || region.gridZone.length > 32) {
      add(`${at}.gridZone`, "A grid zone is 1 to 32 characters, like DE or IN-SO.");
    }
  });

  // Approval policies
  const serviceNames = new Set(s.services.map((c) => c.name));
  const dupPolicy = duplicates(s.approvalPolicies.map((p) => p.id));
  s.approvalPolicies.forEach((rule, i) => {
    const at = `approvalPolicies[${i}]`;
    if (!POLICY_ID.test(rule.id)) {
      add(`${at}.id`, "Use up to 64 lowercase letters, digits, dashes or underscores.");
    } else if (dupPolicy.has(rule.id)) {
      add(`${at}.id`, `There's more than one rule called ${rule.id}.`);
    }
    if (rule.reason.trim().length === 0) {
      add(`${at}.reason`, "Say why, in a sentence people will see on the plan.");
    }
    if (rule.effect === "named" && (rule.approvers ?? []).length === 0) {
      add(`${at}.approvers`, "A named-approver rule needs at least one approver.");
    }
    for (const env of rule.match.environments ?? []) {
      if (!envNames.includes(env)) add(`${at}.match.environments`, `${env} isn't an environment.`);
    }
    for (const svc of rule.match.services ?? []) {
      if (!SERVICE_NAME.test(svc)) {
        add(`${at}.match.services`, `${svc} isn't a valid service name.`);
      } else if (serviceNames.size > 0 && !serviceNames.has(svc)) {
        add(`${at}.match.services`, `${svc} isn't in the service catalog.`);
      }
    }
    const blast = rule.match.minBlastRadius;
    if (blast !== undefined && !isInt(blast, 0, 10_000)) {
      add(`${at}.match.minBlastRadius`, "The smallest blast radius is a whole number, 0 or more.");
    }
  });

  // Auto-approve
  for (const env of s.autoApprove.environments) {
    if (!envNames.includes(env)) add("autoApprove.environments", `${env} isn't an environment.`);
  }
  for (const t of s.autoApprove.actionTypes) {
    if (!ACTION_TYPES.includes(t)) add("autoApprove.actionTypes", `${t} isn't an action type.`);
  }

  // Numbers
  if (!(s.carbonWeight >= 0 && s.carbonWeight <= 1)) {
    add("carbonWeight", "The carbon weight is between 0 and 1.");
  }
  if (!isInt(s.planTtlSec, 300, 604_800)) {
    add("planTtlSec", "Plans expire after 5 minutes to 7 days.");
  }
  if (!isInt(s.handoffAfterSec, 60, 3300)) {
    add("handoffAfterSec", "Hand-off happens after 1 to 55 minutes.");
  }
  if (!isInt(s.limits.runsConcurrent, 1, 20)) {
    add("limits.runsConcurrent", "Runs at the same time: 1 to 20.");
  }
  if (!isInt(s.limits.runsPerHour, 1, 500)) {
    add("limits.runsPerHour", "Runs an hour: 1 to 500.");
  }
  if (!isInt(s.limits.queueCap, 0, 200)) {
    add("limits.queueCap", "Queue size: 0 to 200.");
  }
  return problems;
}

/** Problems for one field and the fields under it, for showing next to the input. */
export function problemsAt(problems: SettingsProblem[], path: string): string[] {
  return problems
    .filter(
      (p) => p.path === path || p.path.startsWith(`${path}.`) || p.path.startsWith(`${path}[`),
    )
    .map((p) => p.message);
}

// ---------------------------------------------------------------- draft edits (immutable)

export function parseList(text: string): string[] {
  const out: string[] = [];
  for (const part of text.split(/[,\n]/)) {
    const v = part.trim();
    if (v && !out.includes(v)) out.push(v);
  }
  return out;
}

export const formatList = (values: readonly string[] | undefined): string =>
  (values ?? []).join(", ");

/** A whole number from a text field, or null when it isn't one. */
export function parseWhole(text: string): number | null {
  const t = text.trim();
  if (!/^-?\d{1,9}$/.test(t)) return null;
  return Number(t);
}

export function newEnvironment(): EnvironmentSettings {
  return {
    name: "",
    aliases: [],
    production: false,
    approvers: [],
    requireNamedApprover: false,
    allowSelfApproval: true,
  };
}

export function updateEnvironment(
  s: SiteSettings,
  index: number,
  patch: Partial<EnvironmentSettings>,
): SiteSettings {
  return {
    ...s,
    environments: s.environments.map((env, i) => {
      if (i !== index) return env;
      const next = { ...env, ...patch };
      // Production defaults to a named approver who is not the requester (settings contract).
      if (patch.production === true && !env.production) {
        next.requireNamedApprover = true;
        next.allowSelfApproval = false;
      }
      return next;
    }),
  };
}

export function addApprover(list: readonly string[], accountId: string): string[] {
  const id = accountId.trim();
  return id && !list.includes(id) ? [...list, id] : [...list];
}

export const removeApprover = (list: readonly string[], accountId: string): string[] =>
  list.filter((id) => id !== accountId);

export function newRegion(): RegionSettings {
  return { name: "", gridZone: "", residencyLabels: [] };
}

export function updateRegion(
  s: SiteSettings,
  index: number,
  patch: Partial<RegionSettings>,
): SiteSettings {
  return { ...s, regions: s.regions.map((r, i) => (i === index ? { ...r, ...patch } : r)) };
}

export function newPolicy(existing: readonly ApprovalPolicyRule[]): ApprovalPolicyRule {
  let n = existing.length + 1;
  while (existing.some((p) => p.id === `rule-${n}`)) n += 1;
  return {
    id: `rule-${n}`,
    description: "",
    match: {},
    effect: "named",
    approvers: [],
    reason: "",
  };
}

export function updatePolicy(
  s: SiteSettings,
  index: number,
  patch: Partial<ApprovalPolicyRule>,
): SiteSettings {
  return {
    ...s,
    approvalPolicies: s.approvalPolicies.map((p, i) => (i === index ? { ...p, ...patch } : p)),
  };
}

export function updatePolicyMatch(
  s: SiteSettings,
  index: number,
  patch: Partial<ApprovalPolicyRule["match"]>,
): SiteSettings {
  const rule = s.approvalPolicies[index];
  if (!rule) return s;
  const match: ApprovalPolicyRule["match"] = { ...rule.match, ...patch };
  // An empty list or a cleared value means "any", which the contract writes as a missing key.
  for (const key of Object.keys(match) as Array<keyof typeof match>) {
    const v = match[key];
    if (v === undefined || (Array.isArray(v) && v.length === 0)) delete match[key];
  }
  return updatePolicy(s, index, { match });
}

/** Rules run in order, so moving one changes what wins. */
export function movePolicy(s: SiteSettings, index: number, delta: -1 | 1): SiteSettings {
  const to = index + delta;
  if (
    index < 0 ||
    to < 0 ||
    index >= s.approvalPolicies.length ||
    to >= s.approvalPolicies.length
  ) {
    return s;
  }
  const list = [...s.approvalPolicies];
  const [rule] = list.splice(index, 1);
  if (rule) list.splice(to, 0, rule);
  return { ...s, approvalPolicies: list };
}

export function removeAt<K extends "environments" | "regions" | "approvalPolicies">(
  s: SiteSettings,
  key: K,
  index: number,
): SiteSettings {
  return { ...s, [key]: s[key].filter((_, i) => i !== index) };
}

export function setEcoMode(s: SiteSettings, mode: EcoMode): SiteSettings {
  return { ...s, ecoMode: mode, carbonWeight: ECO_MODE_WEIGHTS[mode] };
}

export function isDirty(original: SiteSettings | null, draft: SiteSettings | null): boolean {
  if (!original || !draft) return false;
  return JSON.stringify(original) !== JSON.stringify(draft);
}

// ---------------------------------------------------------------- read-only views

export function policyMatchText(match: ApprovalPolicyRule["match"]): string {
  const text = joinParts([
    match.environments?.length ? `in ${match.environments.join(", ")}` : null,
    match.actionTypes?.length
      ? match.actionTypes.map((t) => ACTION_TYPE_TEXT[t] ?? t).join(" or ")
      : null,
    match.serviceTiers?.length ? `${match.serviceTiers.join(" or ")} tier` : null,
    match.services?.length ? `services ${match.services.join(", ")}` : null,
    match.configurationItems?.length
      ? `configuration items ${match.configurationItems.join(", ")}`
      : null,
    match.minBlastRadius !== undefined ? `blast radius ${match.minBlastRadius} or more` : null,
    match.minRisk ? `${match.minRisk} risk or higher` : null,
    match.dependencyImpact ? `${match.dependencyImpact} dependency impact` : null,
  ]);
  return text || "Every request";
}

export interface CatalogRow {
  name: string;
  displayName: string;
  kind: string;
  tier: string;
  runtime: string;
  environments: string;
  versions: string;
  dependencies: string;
  owner: string | null;
}

export function catalogRows(services: readonly CatalogEntry[]): CatalogRow[] {
  return services.map((c) => ({
    name: c.name,
    displayName: c.displayName ?? c.name,
    kind: c.kind === "suite" ? "Test suite" : c.kind === "scheduled" ? "Scheduled job" : "Service",
    tier: c.tier,
    runtime: joinParts([c.runtime.type, c.runtime.manager, c.runtime.launcher]),
    environments: c.environments.join(", ") || DASH,
    versions: c.versions.length
      ? `${plural(c.versions.length, "version")}, latest ${c.versions[c.versions.length - 1]?.version}`
      : "No versions",
    dependencies: c.dependencies.join(", ") || DASH,
    owner: c.owner ?? null,
  }));
}
