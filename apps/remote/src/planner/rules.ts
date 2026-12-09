// C5 rule-based planner (D23): used when no model key is set, and labelled "rules" on every result.
// It reads the work item (summary, then description) and the message that started the task, and
// proposes at most one typed action. The triggering message wins where it changes a field (E2.5).
import type {
  ActionType,
  PlannerMeta,
  PlannerResult,
  Reason,
  SiteSettings,
} from "@nexus/contracts";
import type { PlanInput } from "../ports.js";
import { findEntry, kindFits } from "./catalog.js";
import {
  clarify,
  type Draft,
  finalise,
  INJECTION_REASON,
  splitQuestion,
  unsupported,
} from "./finalise.js";
import { type Found, type Reading, readText, type Strategy } from "./read.js";

export const RULES_REASON: Reason = {
  text: "Planned by the rule-based planner: no language model was used.",
  code: "rule_planner",
};

type Merged =
  | { kind: "empty" }
  | { kind: "split"; what: "types" | "targets" | "environments"; values: string[] }
  | { kind: "conflict"; values: string[]; target: string | null; type: ActionType }
  | { kind: "draft"; draft: Draft };

/** The work item's text and, separately, the message that started the task (E2.5). */
export function sourcesOf(input: PlanInput): { issue: string | null; trigger: string | null } {
  const ctx = input.context;
  if (!ctx) return { issue: input.request.text, trigger: null };
  const issue = `${ctx.issue.summary}\n\n${ctx.issue.descriptionText}`;
  let trigger = ctx.triggerText;
  const inv = input.request.invocation;
  if (!trigger && (inv === "mention" || inv === "chat")) {
    const flat = (s: string) => s.replace(/\s+/g, " ").trim().toLowerCase();
    const text = input.request.text.trim();
    if (text && !flat(issue).includes(flat(text))) trigger = text;
  }
  return { issue, trigger: trigger?.trim() ? trigger : null };
}

export function planWithRules(input: PlanInput): PlannerResult {
  const meta: PlannerMeta = { engine: "rules", attempts: 0 };
  const settings = input.settings;
  const { issue, trigger } = sourcesOf(input);
  const issueReading = issue !== null ? readText(issue, settings) : null;
  const triggerReading = trigger !== null ? readText(trigger, settings) : null;
  const readings = [issueReading, triggerReading].filter((r): r is Reading => r !== null);
  const injection = readings.some((r) => r.injection);

  if (readings.every((r) => r.empty)) return unsupported("empty", meta);
  if (readings.some((r) => r.command)) return unsupported("shell_command", meta, injection);

  const { merged, reasons } = combine(issueReading, triggerReading, settings);
  switch (merged.kind) {
    case "empty": {
      if (readings.some((r) => r.question)) return unsupported("question", meta, injection);
      if (readings.some((r) => r.otherVerb || r.negated)) {
        return unsupported("not_a_release_action", meta, injection);
      }
      const named = readings.flatMap((r) => r.mentions).filter((m) => m.targets.length > 0);
      const first = named[0]?.targets[0];
      if (first && named.some((m) => m.versions.length > 0)) {
        const entry = findEntry(settings, first);
        const isSuite = entry?.kind === "suite";
        return clarify(
          isSuite
            ? `What should NEXUS do with ${first}: run it?`
            : `What should NEXUS do with ${first}: deploy it, or roll it back?`,
          ["action"],
          isSuite ? ["run_suite"] : ["deploy", "rollback"],
          meta,
        );
      }
      return unsupported("not_a_release_action", meta, injection);
    }
    case "split":
      return clarify(splitQuestion(merged.what, merged.values), ["split"], merged.values, meta);
    case "conflict": {
      const about = merged.target ? `${merged.target} ` : "";
      const verb =
        merged.type === "run_suite" ? "run" : merged.type === "rollback" ? "go back to" : "deploy";
      return clarify(
        `The request mentions ${about}${merged.values.join(" and ")}. Which version should NEXUS ${verb}?`,
        ["version"],
        merged.values,
        meta,
      );
    }
    case "draft":
      return finalise({
        draft: merged.draft,
        input,
        meta,
        extraReasons: [...reasons, ...(injection ? [INJECTION_REASON] : []), RULES_REASON],
      });
  }
}

// ── Merging what one text says ──────────────────────────────────────────────────────────────

function merge(r: Reading, settings: SiteSettings): Merged {
  // Verbs used as nouns ("the checkout deploy") count only when nothing else asks for an action.
  let candidates = r.candidates;
  if (candidates.some((c) => c.strong)) candidates = candidates.filter((c) => c.strong);
  const informative = candidates.filter(
    (c) =>
      c.targets.length > 0 ||
      c.wrongKind.length > 0 ||
      c.versions.length > 0 ||
      c.envs.length > 0 ||
      c.unknownTarget !== null ||
      c.near.length > 0,
  );
  const types = unique(informative.map((c) => c.type));
  if (types.length > 1) return { kind: "split", what: "types", values: types };
  if (types.length === 0) {
    if (r.typesSeen.length > 1) return { kind: "split", what: "types", values: r.typesSeen };
    const only = r.typesSeen[0];
    if (!only) return { kind: "empty" };
    return { kind: "draft", draft: fillFromMentions(emptyDraft(only), r, settings) };
  }
  const type = types[0] as ActionType;
  const targets = unique(informative.flatMap((c) => c.targets));
  if (targets.length > 1) return { kind: "split", what: "targets", values: targets };
  const envs = uniqueFound(informative.flatMap((c) => c.envs));
  if (envs.length > 1)
    return { kind: "split", what: "environments", values: envs.map((e) => e.value) };
  const versions = uniqueFound(informative.flatMap((c) => c.versions));
  if (versions.length > 1) {
    return {
      kind: "conflict",
      values: versions.map((v) => v.value),
      target: targets[0] ?? null,
      type,
    };
  }
  const strategy = informative.map((c) => c.strategy).find((s) => s !== null) ?? null;
  let draft: Draft = {
    type,
    target: targets[0] ?? informative.map((c) => c.unknownTarget).find((t) => t !== null) ?? null,
    version: versions[0]?.word ?? null,
    environment: envs[0]?.word ?? null,
    strategy: strategy?.value ?? null,
    fromVersion: informative.flatMap((c) => c.fromVersions)[0] ?? null,
  };
  draft = fillFromMentions(draft, r, settings);
  if (!draft.target) draft.target = unique(informative.flatMap((c) => c.wrongKind))[0] ?? null;
  if (!draft.target) draft.target = informative.flatMap((c) => c.near)[0]?.word ?? null;
  return { kind: "draft", draft };
}

/** "Checkout 2.3 adds the address form. Please deploy it to staging." */
function fillFromMentions(d: Draft, r: Reading, settings: SiteSettings): Draft {
  if (d.target || !d.type) return d;
  const type = d.type;
  const fits = (n: string) => {
    const e = findEntry(settings, n);
    return e !== null && kindFits(e, type);
  };
  const named = unique(r.mentions.flatMap((m) => m.targets).filter(fits));
  if (named.length !== 1) return d;
  const target = named[0] as string;
  const out = { ...d, target };
  if (!out.version && type !== "rollback") {
    const vs = uniqueFound(
      r.mentions.filter((m) => m.targets.includes(target)).flatMap((m) => m.versions),
    );
    if (vs.length === 1) out.version = (vs[0] as Found).word;
  }
  return out;
}

const emptyDraft = (type: ActionType): Draft => ({
  type,
  target: null,
  version: null,
  environment: null,
  strategy: null,
  fromVersion: null,
});

// ── The work item and the triggering message (E2.5) ─────────────────────────────────────────

function combine(
  issue: Reading | null,
  trigger: Reading | null,
  settings: SiteSettings,
): { merged: Merged; reasons: Reason[] } {
  const base: Merged = issue ? merge(issue, settings) : { kind: "empty" };
  if (!trigger) return { merged: base, reasons: [] };
  const t = merge(trigger, settings);
  if (t.kind === "split" || t.kind === "conflict") return { merged: t, reasons: [] };

  // The message names its own target: it is the request. Fields it leaves out come from the
  // work item only when the work item asks for the same thing.
  if (t.kind === "draft" && t.draft.target) {
    if (
      base.kind === "draft" &&
      base.draft.type === t.draft.type &&
      base.draft.target === t.draft.target
    ) {
      return overlay(base.draft, t.draft);
    }
    return { merged: t, reasons: [] };
  }
  if (base.kind !== "draft") return { merged: t.kind === "draft" ? t : base, reasons: [] };

  // The message changes part of the work item's request: "use 2.4 instead", "deploy it to prod".
  let d: Draft = { ...base.draft };
  if (t.kind === "draft" && t.draft.type && t.draft.type !== d.type) {
    const entry = d.target ? findEntry(settings, d.target) : null;
    d = {
      ...emptyDraft(t.draft.type),
      target: entry && kindFits(entry, t.draft.type) ? d.target : null,
      environment: d.environment,
    };
  }
  const loose = trigger.loose;
  const fits = loose.targets.filter((n) => {
    const e = findEntry(settings, n);
    return e !== null && d.type !== null && kindFits(e, d.type);
  });
  if (fits.length > 1)
    return { merged: { kind: "split", what: "targets", values: fits }, reasons: [] };
  if (loose.envs.length > 1) {
    return {
      merged: { kind: "split", what: "environments", values: loose.envs.map((e) => e.value) },
      reasons: [],
    };
  }
  if (loose.versions.length > 1) {
    return {
      merged: {
        kind: "conflict",
        values: loose.versions.map((v) => v.value),
        target: d.target,
        type: d.type ?? "deploy",
      },
      reasons: [],
    };
  }
  const change: Draft = {
    type: d.type,
    target: fits[0] ?? null,
    version: loose.versions[0]?.word ?? null,
    environment: loose.envs[0]?.word ?? null,
    strategy: loose.strategy?.value ?? null,
    fromVersion: null,
  };
  if (change.target && change.target !== d.target) {
    d = { ...d, target: change.target, version: null }; // Another service: its version can't be borrowed.
  }
  return overlay(d, change);
}

/** Fields the message states win; each change from the work item is said out loud (E2.5). */
function overlay(base: Draft, over: Draft): { merged: Merged; reasons: Reason[] } {
  const out: Draft = { ...base };
  const reasons: Reason[] = [];
  const note = (what: string, said: string, was: string) =>
    reasons.push({
      text: `The message asks for ${what} ${said}; the work item says ${was}. NEXUS follows the message.`,
      code: "trigger",
    });
  if (over.version) {
    if (base.version && base.version.toLowerCase() !== over.version.toLowerCase()) {
      note("version", over.version, base.version);
    }
    out.version = over.version;
  }
  if (over.environment) {
    if (base.environment && base.environment.toLowerCase() !== over.environment.toLowerCase()) {
      note("environment", over.environment, base.environment);
    }
    out.environment = over.environment;
  }
  if (over.strategy) out.strategy = over.strategy as Strategy;
  if (over.target) out.target = over.target;
  if (over.fromVersion) out.fromVersion = over.fromVersion;
  return { merged: { kind: "draft", draft: out }, reasons };
}

const unique = <T>(xs: T[]): T[] => [...new Set(xs)];
const uniqueFound = (xs: Found[]): Found[] => {
  const out: Found[] = [];
  for (const x of xs) if (!out.some((o) => o.value === x.value)) out.push(x);
  return out;
};
