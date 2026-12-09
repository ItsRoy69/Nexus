// C6 policy engine (D2, D20). `evaluate()` is pure: no I/O, no clock, no model. Mandatory
// guardrails run first, in a fixed order, and the first deny ends the check; no approval rule,
// urgency, auto-approve setting or model output can get past them. Then the site's ordered
// approval policies (or the environment defaults) decide who approves. Production always needs a
// named approver who is not the requester.
import {
  ACTION_TYPES,
  type Action,
  Action as ActionSchema,
  type ApprovalPolicyRule,
  actionTarget,
  type BlastRadius,
  type CatalogEntry,
  check,
  type EnvironmentSettings,
  type Freeze,
  type PolicyResult,
  type Reason,
  type Risk,
  type RuleOutcome,
  type SourceRef,
} from "@nexus/contracts";
import type { EvaluatePolicy, PolicyInput, ServiceHistory } from "../ports.js";
import { capitalize, formatLocal, listSentence, safeTimeZone } from "./time.js";

export const POLICY_VERSION = "1.1.0";

/** The guardrails, in the order they run. Approval and risk rules follow. */
export const GUARDRAILS = [
  "unsupported",
  "allowlist",
  "environment",
  "freeze",
  "residency",
  "security",
] as const;

const RISK_ORDER: Risk[] = ["low", "medium", "high"];
const raise = (r: Risk): Risk => RISK_ORDER[Math.min(RISK_ORDER.indexOf(r) + 1, 2)] ?? "high";
const atLeast = (r: Risk, min: Risk) => RISK_ORDER.indexOf(r) >= RISK_ORDER.indexOf(min);

type Impact = "none" | "some" | "critical";
const IMPACT_ORDER: Impact[] = ["none", "some", "critical"];

const SETTINGS_SOURCE: SourceRef = { kind: "settings", title: "NEXUS settings" };
const CATALOG_SOURCE: SourceRef = { kind: "catalog", title: "Service catalog" };
const DAY_MS = 86_400_000;

class Denied {
  constructor(
    readonly rule: string,
    readonly reasons: Reason[],
  ) {}
}

interface ApprovalOutcome {
  verdict: "allow" | "needs_approval";
  rule: string;
  approvers: string[];
  selfApprovable: boolean;
  reason: Reason;
}

export const evaluate: EvaluatePolicy = (input: PolicyInput): PolicyResult => {
  const rules: RuleOutcome[] = [];
  const reasons: Reason[] = [];
  const riskFactors: { factor: string; detail: string }[] = [];
  const timeZone = safeTimeZone(input.settings.timeZone);
  const nowMs = Date.parse(input.now);

  const plan = input.planner.kind === "plan" ? input.planner : null;
  const action: Action | null = plan?.actions.length === 1 ? (plan.actions[0] ?? null) : null;
  const target = action ? actionTarget(action) : null;
  const entry = target ? input.settings.services.find((s) => s.name === target) : undefined;
  const env = action
    ? input.settings.environments.find((e) => e.name === action.environment)
    : undefined;
  const blastRadius = computeBlastRadius(input, target, entry);
  let risk: Risk = env?.production ? "medium" : "low";

  const skipRest = (from: number) => {
    for (const name of GUARDRAILS.slice(from)) {
      rules.push({
        rule: name,
        outcome: "skipped",
        detail: "Not checked: an earlier rule denied.",
      });
    }
  };

  const deny = (d: Denied): PolicyResult => ({
    verdict: "deny",
    rule: d.rule,
    approvers: [],
    selfApprovable: false,
    minApprovals: 1,
    risk,
    riskFactors,
    blastRadius,
    reasons: [...d.reasons, ...reasons],
    rules,
    policyVersion: POLICY_VERSION,
  });

  const guardrails: (() => void)[] = [
    () => ruleUnsupported(input, rules),
    () => ruleAllowlist(input, action, target, entry, rules),
    () => ruleEnvironment(input, action, target, entry, env, rules),
    () => ruleFreeze(input, action, target, entry, env, nowMs, timeZone, rules, reasons),
    () => ruleResidency(input, rules),
    () => ruleSecurity(input, action, target, nowMs, rules),
  ];
  for (const [i, run] of guardrails.entries()) {
    try {
      run();
    } catch (e) {
      if (e instanceof Denied) {
        skipRest(i + 1);
        return deny(e);
      }
      throw e;
    }
  }

  // Guardrails passed, so this is a well-formed plan with a catalog entry and an environment.
  if (!action || !target || !entry || !env) {
    return deny(new Denied("unsupported", [{ text: "No allowed action matches this request." }]));
  }

  // ── Risk (before approval, so approval policies can match on it) ──────────────────────
  riskFactors.push({
    factor: "environment",
    detail: env.production
      ? `${capitalize(env.name)} changes start at medium risk.`
      : `${capitalize(env.name)} changes start at low risk.`,
  });
  const hist = historyFor(input.history, target, env.name);
  if (action.type === "deploy") {
    if (!hist?.lastGoodVersion) {
      risk = "high";
      const detail = `There is no last good version of ${target} in ${env.name} to roll back to.`;
      riskFactors.push({ factor: "rollback_ready", detail });
      rules.push({ rule: "rollback_ready", outcome: "applied", detail, source: historySource() });
    } else {
      rules.push({
        rule: "rollback_ready",
        outcome: "pass",
        detail: `${target} ${hist.lastGoodVersion} is the last good version in ${env.name}.`,
        source: historySource(),
      });
    }
  } else {
    rules.push({ rule: "rollback_ready", outcome: "skipped", detail: "Only deploys need it." });
  }
  const failures = (hist?.recentFailures ?? []).filter((f) => {
    const at = Date.parse(f.at);
    return Number.isFinite(at) && nowMs - at <= 7 * DAY_MS && at <= nowMs;
  });
  if (failures.length > 0) {
    risk = raise(risk);
    const detail = `${capitalize(target)} failed or rolled back ${failures.length === 1 ? "once" : `${failures.length} times`} in ${env.name} in the last 7 days.`;
    riskFactors.push({ factor: "recent_failures", detail });
    rules.push({ rule: "recent_failures", outcome: "applied", detail, source: historySource() });
  } else {
    rules.push({
      rule: "recent_failures",
      outcome: "pass",
      detail: `No failed or rolled-back ${target} runs in ${env.name} in the last 7 days.`,
    });
  }
  const impact = dependencyImpact(input.settings.services, blastRadius.dependents);
  if (impact === "critical") {
    risk = raise(risk);
    const detail = `${capitalize(listSentence(blastRadius.dependents))} depend${blastRadius.dependents.length === 1 ? "s" : ""} on ${target}, including a critical service.`;
    riskFactors.push({ factor: "dependency_impact", detail });
    rules.push({ rule: "dependency_impact", outcome: "applied", detail, source: CATALOG_SOURCE });
  } else {
    rules.push({
      rule: "dependency_impact",
      outcome: "pass",
      detail:
        impact === "none"
          ? `No service in the catalog depends on ${target}.`
          : `${capitalize(listSentence(blastRadius.dependents))} depend on ${target}; none is critical.`,
    });
  }

  // ── Approval ──────────────────────────────────────────────────────────────────────────
  let outcome: ApprovalOutcome;
  try {
    outcome = decideApproval(input, action, entry, env, risk, impact, blastRadius, rules);
  } catch (e) {
    if (e instanceof Denied) return deny(e);
    throw e;
  }

  reasons.unshift(outcome.reason);
  reasons.push({ text: riskSentence(risk, riskFactors), code: "risk" });
  return {
    verdict: outcome.verdict,
    rule: outcome.rule,
    approvers: outcome.approvers,
    selfApprovable: outcome.selfApprovable,
    minApprovals: 1,
    risk,
    riskFactors,
    blastRadius,
    reasons,
    rules,
    policyVersion: POLICY_VERSION,
  };
};

// ── Guardrails ──────────────────────────────────────────────────────────────────────────

const NOTHING_MATCHES = "No allowed action matches this request.";
const WHAT_NEXUS_DOES =
  "NEXUS can deploy a service, run a test suite or roll back a service, for example “Deploy checkout 2.3 to staging”.";

function ruleUnsupported(input: PolicyInput, rules: RuleOutcome[]): void {
  const p = input.planner;
  if (p.kind === "unsupported") {
    rules.push({ rule: "unsupported", outcome: "deny", detail: NOTHING_MATCHES });
    const why = p.reason.trim().slice(0, 300);
    throw new Denied("unsupported", [
      { text: NOTHING_MATCHES, code: "unsupported" },
      ...(why && why !== NOTHING_MATCHES ? [{ text: why, code: "planner" }] : []),
      { text: WHAT_NEXUS_DOES },
    ]);
  }
  if (p.kind === "clarify") {
    const detail = "The planner still needs an answer, so nothing can run yet.";
    rules.push({ rule: "unsupported", outcome: "deny", detail });
    throw new Denied("unsupported", [{ text: detail, code: "clarify" }]);
  }
  if (p.actions.length !== 1) {
    const detail = "A plan holds exactly one action. Split the work item, one change per item.";
    rules.push({ rule: "unsupported", outcome: "deny", detail });
    throw new Denied("unsupported", [{ text: detail, code: "one_action" }]);
  }
  const a: unknown = p.actions[0];
  const type = (a as { type?: unknown } | undefined)?.type;
  if (!ACTION_TYPES.includes(type as Action["type"]) || !check(ActionSchema, a)) {
    rules.push({ rule: "unsupported", outcome: "deny", detail: NOTHING_MATCHES });
    throw new Denied("unsupported", [{ text: NOTHING_MATCHES, code: "unsupported" }]);
  }
  rules.push({
    rule: "unsupported",
    outcome: "pass",
    detail: `${String(type)} is one of the three allowed actions.`,
  });
}

function ruleAllowlist(
  input: PolicyInput,
  action: Action | null,
  target: string | null,
  entry: CatalogEntry | undefined,
  rules: RuleOutcome[],
): void {
  if (!action || !target) return;
  const deny = (text: string, code: string): never => {
    rules.push({ rule: "allowlist", outcome: "deny", detail: text, source: CATALOG_SOURCE });
    throw new Denied("allowlist", [{ text, code, source: CATALOG_SOURCE }]);
  };
  if (!entry) {
    const names = input.settings.services.map((s) => s.name);
    deny(
      names.length > 0
        ? `${target} isn't in this site's service catalog. NEXUS can run ${listSentence(names)} here. Add ${target} in Settings, or use the demo project.`
        : `${target} isn't in this site's service catalog, which is empty. Add services in Settings, or use the demo project.`,
      "not_in_catalog",
    );
    return;
  }
  const isSuite = entry.kind === "suite";
  if (action.type === "run_suite" && !isSuite) {
    deny(`${target} is a service, not a test suite, so it can't be run as one.`, "kind_mismatch");
  }
  if (action.type !== "run_suite" && isSuite) {
    deny(`${target} is a test suite, so it can't be deployed or rolled back.`, "kind_mismatch");
  }
  const known = entry.versions.map((v) => v.version);
  const has = (v: string) => known.includes(v);
  const available = `${target} has ${listSentence(known)}.`;
  if (action.type === "deploy" || action.type === "run_suite") {
    if (!has(action.version)) {
      deny(`${target} has no version ${action.version} in the catalog. ${available}`, "version");
    }
  } else if (action.toVersion === undefined) {
    deny(`A rollback of ${target} needs the version to go back to.`, "rollback_target");
  } else if (!has(action.toVersion)) {
    deny(`${target} has no version ${action.toVersion} in the catalog. ${available}`, "version");
  }
  rules.push({
    rule: "allowlist",
    outcome: "pass",
    detail: `${target} and its version are in the service catalog.`,
    source: CATALOG_SOURCE,
  });
}

function ruleEnvironment(
  input: PolicyInput,
  action: Action | null,
  target: string | null,
  entry: CatalogEntry | undefined,
  env: EnvironmentSettings | undefined,
  rules: RuleOutcome[],
): void {
  if (!action || !target || !entry) return;
  if (!env) {
    const names = input.settings.environments.map((e) => e.name);
    const text = `There is no environment named ${action.environment} in Settings${names.length ? `; this site has ${listSentence(names)}` : ""}.`;
    rules.push({ rule: "environment", outcome: "deny", detail: text, source: SETTINGS_SOURCE });
    throw new Denied("environment", [
      { text, code: "unknown_environment", source: SETTINGS_SOURCE },
    ]);
  }
  if (!entry.environments.includes(env.name)) {
    const text = `${target} isn't set up for ${env.name} in the service catalog.`;
    rules.push({ rule: "environment", outcome: "deny", detail: text, source: CATALOG_SOURCE });
    throw new Denied("environment", [{ text, code: "not_in_environment", source: CATALOG_SOURCE }]);
  }
  rules.push({
    rule: "environment",
    outcome: "pass",
    detail: `${env.name} exists and ${target} is set up for it.`,
  });
}

function ruleFreeze(
  input: PolicyInput,
  action: Action | null,
  target: string | null,
  entry: CatalogEntry | undefined,
  env: EnvironmentSettings | undefined,
  nowMs: number,
  timeZone: string,
  rules: RuleOutcome[],
  warnings: Reason[],
): void {
  if (!action || !target || !env) return;
  const name = entry?.displayName ?? capitalize(target);
  // With no work item there is no context; the security rule denies that case (E2.4).
  if (!input.context && !input.request.issueKey) return;
  if (!input.context) {
    const text = "NEXUS couldn't read the freeze calendar, so it can't confirm nothing is frozen.";
    rules.push({ rule: "freeze", outcome: "deny", detail: text });
    throw new Denied("freeze", [{ text, code: "freeze_unknown" }]);
  }
  if (!Number.isFinite(nowMs)) {
    const text = "Policy couldn't read the evaluation time, so it can't check freezes.";
    rules.push({ rule: "freeze", outcome: "deny", detail: text });
    throw new Denied("freeze", [{ text, code: "freeze_unknown" }]);
  }

  // The windows the plan occupies: now, and the scheduled run if it starts later (E6.7).
  const windows: { from: number; to: number; scheduled: boolean }[] = [
    { from: nowMs, to: nowMs + 1, scheduled: false },
  ];
  const chosen = input.placement?.chosen;
  if (chosen) {
    const start = Date.parse(chosen.notBefore);
    const wallMs = Math.max(1, Math.round((input.placement?.estimates?.wallSec ?? 0) * 1000));
    if (Number.isFinite(start) && start > nowMs) {
      windows.push({ from: start, to: start + wallMs, scheduled: true });
    }
  }
  const covers = (f: Freeze) =>
    (f.service === "*" || f.service === target) &&
    (f.environment === "*" || f.environment === env.name);
  const hits: { freeze: Freeze; scheduled: boolean }[] = [];
  for (const f of input.context.freezes) {
    if (!covers(f)) continue;
    const from = Date.parse(f.from);
    const to = Date.parse(f.to);
    if (!Number.isFinite(from) || !Number.isFinite(to)) continue;
    const w = windows.find((win) => win.from < to && from < win.to);
    if (w) hits.push({ freeze: f, scheduled: w.scheduled });
  }
  if (hits.length > 0) {
    // Every matching freeze is named, each linked to its page (E3.7). Urgency never overrides.
    const reasonsOut: Reason[] = hits.map(({ freeze, scheduled }) => ({
      text: scheduled
        ? `The run would start inside a freeze: ${name} is frozen in ${env.name} from ${formatLocal(freeze.from, timeZone)} until ${formatLocal(freeze.to, timeZone)}.`
        : `${name} is frozen in ${env.name} until ${formatLocal(freeze.to, timeZone)}.`,
      code: "freeze",
      source: freeze.source,
    }));
    for (const r of reasonsOut) {
      rules.push({ rule: "freeze", outcome: "deny", detail: r.text, source: r.source });
    }
    throw new Denied("freeze", reasonsOut);
  }

  // Unreadable freeze rows: production fails closed, other environments warn (E3.5).
  for (const err of input.context.freezeErrors) {
    const applies =
      err.environment === null || err.environment === "*" || err.environment === env.name;
    if (!applies) continue;
    if (env.production) {
      const text = `Couldn't read row ${err.row} of the freeze page, so ${env.name} stays closed until it's fixed.`;
      rules.push({ rule: "freeze", outcome: "deny", detail: text, source: err.source });
      throw new Denied("freeze", [{ text, code: "freeze_unreadable", source: err.source }]);
    }
    const text = `Couldn't read row ${err.row} of the freeze page; ${env.name} isn't production, so NEXUS goes on.`;
    rules.push({ rule: "freeze", outcome: "warn", detail: text, source: err.source });
    warnings.push({ text, code: "freeze_unreadable", source: err.source });
  }
  rules.push({
    rule: "freeze",
    outcome: "pass",
    detail: `No freeze covers ${target} in ${env.name}.`,
  });
}

function ruleResidency(input: PolicyInput, rules: RuleOutcome[]): void {
  if (input.planner.kind !== "plan") return;
  const allowed = input.context?.residency.allowedRegions ?? null;
  if (!input.context && !input.request.issueKey) return;
  if (!input.context) {
    const text = "NEXUS couldn't read the work item, so it can't check where its data may run.";
    rules.push({ rule: "residency", outcome: "deny", detail: text });
    throw new Denied("residency", [{ text, code: "residency_unknown" }]);
  }
  const placement = input.placement;
  const chosen = placement?.feasible ? placement.chosen : null;
  if (!chosen) {
    const extra = placement?.reasons ?? [];
    const text =
      allowed !== null
        ? `No allowed node is free in ${listSentence(allowed)}.`
        : "No node can run this right now.";
    rules.push({ rule: "residency", outcome: "deny", detail: text });
    throw new Denied("residency", [{ text, code: "no_node" }, ...extra]);
  }
  if (allowed !== null && !allowed.includes(chosen.region)) {
    const text = `${chosen.region} is outside the regions this work item allows (${listSentence(allowed)}).`;
    rules.push({ rule: "residency", outcome: "deny", detail: text });
    throw new Denied("residency", [{ text, code: "outside_residency" }]);
  }
  const labels = input.context.residency.matchedLabels;
  rules.push({
    rule: "residency",
    outcome: "pass",
    detail:
      allowed === null
        ? "No residency limit applies."
        : `Placement stays in ${chosen.region}, as the ${listSentence(labels)} label${labels.length === 1 ? "" : "s"} require${labels.length === 1 ? "s" : ""}.`,
  });
}

const HEALTH_PATH = /^\/[A-Za-z0-9._~/-]{0,200}$/;

function ruleSecurity(
  input: PolicyInput,
  action: Action | null,
  target: string | null,
  nowMs: number,
  rules: RuleOutcome[],
): void {
  if (!action || !target) return;
  if (!input.request.issueKey) {
    // E2.4: never deploy without a work item to hold the receipt.
    const text = "NEXUS needs a work item to hold the receipt. Start the request from a work item.";
    rules.push({ rule: "security", outcome: "deny", detail: text });
    throw new Denied("security", [{ text, code: "no_work_item" }]);
  }
  if (!Number.isFinite(nowMs)) {
    const text = "Policy couldn't read the evaluation time.";
    rules.push({ rule: "security", outcome: "deny", detail: text });
    throw new Denied("security", [{ text, code: "bad_time" }]);
  }
  // E12.1: a health check is a path on the service's own instance, never a URL.
  for (const rb of input.context?.runbooks ?? []) {
    if (rb.service !== target) continue;
    const bad = rb.healthChecks.find((h) => !HEALTH_PATH.test(h.path) || h.path.includes(".."));
    if (bad) {
      const text = "The runbook's health check must be a path on the service, such as /healthz.";
      rules.push({ rule: "security", outcome: "deny", detail: text, source: rb.source });
      throw new Denied("security", [{ text, code: "health_check_url", source: rb.source }]);
    }
  }
  rules.push({
    rule: "security",
    outcome: "pass",
    detail: "The request comes from a work item, and every health check is a path.",
  });
}

// ── Approval (D20) ──────────────────────────────────────────────────────────────────────

function decideApproval(
  input: PolicyInput,
  action: Action,
  entry: CatalogEntry,
  env: EnvironmentSettings,
  risk: Risk,
  impact: Impact,
  blast: BlastRadius,
  rules: RuleOutcome[],
): ApprovalOutcome {
  const requester = input.request.requester;
  // Only a person can approve their own change: never an app, automation or portal customer (E2.3).
  const human = requester.accountType === "atlassian";

  const matched = input.settings.approvalPolicies.find((p) =>
    matches(p, action, entry, env, risk, impact, blast),
  );
  for (const p of input.settings.approvalPolicies) {
    if (p === matched) break;
    rules.push({ rule: `policy:${p.id}`, outcome: "skipped", detail: "Did not match this plan." });
  }

  const named = (rule: string, listed: string[] | undefined, reasonText: string) =>
    namedApproval(input, env, rule, listed, reasonText, rules);

  if (matched) {
    const rule = `policy:${matched.id}`;
    switch (matched.effect) {
      case "deny": {
        rules.push({ rule, outcome: "deny", detail: matched.reason, source: SETTINGS_SOURCE });
        throw new Denied(rule, [{ text: matched.reason, code: "policy", source: SETTINGS_SOURCE }]);
      }
      case "auto_approve": {
        if (env.production) {
          rules.push({
            rule,
            outcome: "warn",
            detail: "Auto-approve never applies to production, so a named approver decides.",
          });
          return named("production_approval", env.approvers, productionReason(env));
        }
        rules.push({ rule, outcome: "applied", detail: matched.reason, source: SETTINGS_SOURCE });
        return {
          verdict: "allow",
          rule,
          approvers: [],
          selfApprovable: false,
          reason: { text: matched.reason, code: "auto_approve", source: SETTINGS_SOURCE },
        };
      }
      case "requester": {
        if (env.production) {
          rules.push({
            rule,
            outcome: "warn",
            detail: "Nobody approves their own production change, so a named approver decides.",
          });
          return named("production_approval", env.approvers, productionReason(env));
        }
        if (!human || !env.allowSelfApproval) {
          rules.push({
            rule,
            outcome: "warn",
            detail: !human
              ? "The requester isn't a person, so a named approver decides."
              : `${capitalize(env.name)} doesn't allow self-approval, so a named approver decides.`,
          });
          return named(rule, matched.approvers ?? env.approvers, matched.reason);
        }
        rules.push({ rule, outcome: "applied", detail: matched.reason, source: SETTINGS_SOURCE });
        return {
          verdict: "needs_approval",
          rule,
          approvers: [requester.accountId],
          selfApprovable: true,
          reason: { text: matched.reason, code: "requester", source: SETTINGS_SOURCE },
        };
      }
      case "named":
        return named(rule, matched.approvers ?? env.approvers, matched.reason);
    }
  }

  // No policy matched: the auto-approve setting, then the environment's defaults.
  const auto = input.settings.autoApprove;
  if (
    auto.actionTypes.includes(action.type) &&
    auto.environments.includes(env.name) &&
    !env.production
  ) {
    const text = `${actionLabel(action.type)} in ${env.name} are approved automatically.`;
    rules.push({ rule: "auto_approve", outcome: "applied", detail: text, source: SETTINGS_SOURCE });
    return {
      verdict: "allow",
      rule: "auto_approve",
      approvers: [],
      selfApprovable: false,
      reason: { text, code: "auto_approve", source: SETTINGS_SOURCE },
    };
  }
  if (env.production || env.requireNamedApprover) {
    return named(
      "approver",
      env.approvers,
      env.production ? productionReason(env) : `${capitalize(env.name)} needs a named approver.`,
    );
  }
  if (env.allowSelfApproval && human) {
    const text = `${capitalize(env.name)} changes can be approved by the person who asked.`;
    rules.push({ rule: "approver", outcome: "applied", detail: text, source: SETTINGS_SOURCE });
    return {
      verdict: "needs_approval",
      rule: "approver",
      approvers: [requester.accountId],
      selfApprovable: true,
      reason: { text, code: "requester", source: SETTINGS_SOURCE },
    };
  }
  return named("approver", env.approvers, `${capitalize(env.name)} needs a named approver.`);
}

function namedApproval(
  input: PolicyInput,
  env: EnvironmentSettings,
  rule: string,
  listed: string[] | undefined,
  reasonText: string,
  rules: RuleOutcome[],
): ApprovalOutcome {
  const requester = input.request.requester.accountId;
  let candidates = unique(listed ?? []);
  let from = "Settings";
  if (candidates.length === 0) {
    // Fallback: the work item's component leads (design.md, context table).
    candidates = unique(input.context?.issue.componentLeads ?? []);
    from = "the component lead";
  }
  const approvers = candidates.filter((a) => a !== requester);
  if (approvers.length === 0) {
    const onlyRequester = candidates.length > 0;
    const text = onlyRequester
      ? `Add a second approver for ${env.name}: nobody approves their own ${env.production ? "production " : ""}change.`
      : `No approver is set for ${env.name}. Add one in Settings.`;
    rules.push({ rule, outcome: "deny", detail: text, source: SETTINGS_SOURCE });
    throw new Denied(rule, [
      {
        text,
        code: onlyRequester ? "self_only_approver" : "no_approver",
        source: SETTINGS_SOURCE,
      },
    ]);
  }
  const detail = `${reasonText} Any one of ${approvers.length} approver${approvers.length === 1 ? "" : "s"} from ${from} decides.`;
  rules.push({ rule, outcome: "applied", detail, source: SETTINGS_SOURCE });
  return {
    verdict: "needs_approval",
    rule,
    approvers,
    selfApprovable: false,
    reason: { text: reasonText, code: "named", source: SETTINGS_SOURCE },
  };
}

function matches(
  p: ApprovalPolicyRule,
  action: Action,
  entry: CatalogEntry,
  env: EnvironmentSettings,
  risk: Risk,
  impact: Impact,
  blast: BlastRadius,
): boolean {
  const m = p.match;
  if (m.environments && !m.environments.includes(env.name)) return false;
  if (m.actionTypes && !m.actionTypes.includes(action.type)) return false;
  if (m.serviceTiers && !m.serviceTiers.includes(entry.tier)) return false;
  if (m.services && !m.services.includes(entry.name)) return false;
  if (
    m.configurationItems &&
    !m.configurationItems.some((c) => entry.configurationItems.includes(c))
  )
    return false;
  if (m.minBlastRadius !== undefined && blastSize(blast) < m.minBlastRadius) return false;
  if (m.minRisk && !atLeast(risk, m.minRisk)) return false;
  if (m.dependencyImpact && IMPACT_ORDER.indexOf(impact) < IMPACT_ORDER.indexOf(m.dependencyImpact))
    return false;
  return true;
}

// ── Helpers ─────────────────────────────────────────────────────────────────────────────

/** Blast radius size for `minBlastRadius`: nodes touched plus services that depend on the target. */
export const blastSize = (b: BlastRadius): number => b.nodes + b.dependents.length;

function computeBlastRadius(
  input: PolicyInput,
  target: string | null,
  entry: CatalogEntry | undefined,
): BlastRadius {
  if (!target) return { nodes: 0, services: [], dependents: [], configurationItems: [] };
  const dependents = input.settings.services
    .filter((s) => s.name !== target && s.dependencies.includes(target))
    .map((s) => s.name)
    .sort();
  return {
    nodes: input.placement?.chosen?.nodeIds.length ?? 0,
    services: [target],
    dependents,
    configurationItems: [...(entry?.configurationItems ?? [])].sort(),
  };
}

function dependencyImpact(catalog: CatalogEntry[], dependents: string[]): Impact {
  if (dependents.length === 0) return "none";
  const critical = dependents.some((d) => catalog.find((s) => s.name === d)?.tier === "critical");
  return critical ? "critical" : "some";
}

function historyFor(
  history: Record<string, ServiceHistory>,
  service: string,
  environment: string,
): ServiceHistory | null {
  const h = history[service];
  return h && h.environment === environment ? h : null;
}

const historySource = (): SourceRef => ({ kind: "history", title: "NEXUS receipts" });

const unique = (xs: string[]) => [...new Set(xs)];

const actionLabel = (t: Action["type"]) =>
  t === "deploy" ? "Deploys" : t === "run_suite" ? "Test runs" : "Rollbacks";

const productionReason = (env: EnvironmentSettings) =>
  `${capitalize(env.name)} changes need a named approver who is not the requester.`;

function riskSentence(risk: Risk, factors: { factor: string; detail: string }[]): string {
  const raisedBy = factors.filter((f) => f.factor !== "environment").map((f) => f.detail);
  const base = factors.find((f) => f.factor === "environment")?.detail;
  if (raisedBy.length === 0) return `Risk is ${risk}. ${base ?? ""}`.trim();
  return `Risk is ${risk}. ${raisedBy.join(" ")}`;
}
