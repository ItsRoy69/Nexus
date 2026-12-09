// C5: turns a draft action (from the rules or the model) into a plan, one question, or unsupported.
// Both engines end here, so aliases (E4.1), unknown versions (E4.2), rollbacks with no version
// (E4.5), typos (E4.6) and missing work items (E2.4) are handled the same way. Every question is
// written here from the catalog, never copied from ticket text or model output.
import {
  type Action,
  Action as ActionSchema,
  type ActionType,
  type CatalogEntry,
  type Clarification,
  check,
  type PlannerMeta,
  type PlannerResult,
  type PlanProposal,
  type Reason,
  type SiteSettings,
  type Unsupported,
} from "@nexus/contracts";
import { capitalize, listSentence } from "../policy/time.js";
import type { PlanInput } from "../ports.js";
import {
  cleanVersion,
  findEntry,
  findEnvironment,
  kindFits,
  LATEST_WORDS,
  nearMiss,
  newestVersion,
  targetsFor,
  versionsOf,
} from "./catalog.js";
import { type Strategy, wordsOf } from "./read.js";

export interface Draft {
  type: ActionType | null;
  /** A catalog name, or the word the request used. */
  target: string | null;
  /** As written: "2.3", "v2.3" or "latest". For a rollback, the version to go back to. */
  version: string | null;
  /** As written: "staging" or an alias such as "stg". */
  environment: string | null;
  strategy: Strategy | null;
  /** Rollback: the version being undone, never the one to go back to. */
  fromVersion: string | null;
}

export const UNSUPPORTED = {
  shell_command:
    "It asks NEXUS to run a shell command. NEXUS never runs commands from a work item.",
  question: "This is a question, not a request to deploy, run a test suite or roll back.",
  not_a_release_action:
    "This work item doesn't ask to deploy a service, run a test suite or roll back.",
  empty: "There's no request text to plan from.",
  invalid: "The planner's answer didn't match an allowed action, so nothing was planned.",
  declined: "The planner declined this request, so nothing was planned.",
} as const;
export type UnsupportedCategory = keyof typeof UNSUPPORTED;

export const INJECTION_REASON: Reason = {
  text: "The work item contains instructions addressed to NEXUS. They were read as text, not followed.",
  code: "untrusted_text",
};
const INJECTION_NOTE =
  " It also contains instructions addressed to NEXUS, which were read as text, not followed.";

export const WORK_ITEM_QUESTION =
  "Which work item is this for? NEXUS needs a work item to hold the receipt, so start the request from one.";

export function unsupported(
  category: UnsupportedCategory,
  meta: PlannerMeta,
  injection = false,
): Unsupported {
  return {
    kind: "unsupported",
    reason: UNSUPPORTED[category] + (injection ? INJECTION_NOTE : ""),
    meta,
  };
}

export function clarify(
  question: string,
  missing: Clarification["missing"],
  options: string[],
  meta: PlannerMeta,
): Clarification {
  return { kind: "clarify", question, missing, options, meta };
}

const VERB: Record<ActionType, string> = {
  deploy: "deploy",
  run_suite: "run",
  rollback: "roll back",
};
const KIND_WORD: Record<ActionType, string> = {
  deploy: "service",
  run_suite: "test suite",
  rollback: "service",
};

/** A word from the request, shown back only when it is a plain name or version. */
const safeWord = (w: string) => (/^[A-Za-z0-9][A-Za-z0-9._+-]{0,39}$/.test(w) ? w : null);
const orList = (items: readonly string[]) =>
  items.length <= 1
    ? (items[0] ?? "")
    : `${items.slice(0, -1).join(", ")} or ${items[items.length - 1]}`;

export function askTarget(
  type: ActionType,
  settings: SiteSettings,
  meta: PlannerMeta,
): Clarification {
  const names = targetsFor(settings, type);
  const kind = KIND_WORD[type];
  const has =
    names.length > 0
      ? ` This site's catalog has ${listSentence(names)}.`
      : ` This site's catalog has no ${kind}s yet; add them in Settings.`;
  return clarify(`Which ${kind} should NEXUS ${VERB[type]}?${has}`, ["service"], names, meta);
}

export function splitQuestion(
  what: "types" | "targets" | "environments",
  values: string[],
): string {
  if (what === "environments") {
    return `This work item names more than one environment: ${listSentence(values)}. NEXUS makes one change per work item, so split it into one work item per environment.`;
  }
  if (what === "targets") {
    return `This work item asks for more than one change: ${listSentence(values)}. NEXUS makes one change per work item, so split it into one work item per service.`;
  }
  const words = values.map((t) =>
    t === "deploy" ? "a deploy" : t === "run_suite" ? "a test run" : "a rollback",
  );
  return `This work item asks for more than one kind of change: ${listSentence(words)}. NEXUS makes one change per work item, so split it.`;
}

export interface FinaliseInput {
  draft: Draft;
  input: PlanInput;
  meta: PlannerMeta;
  /** Added after the plan's own reasons (E2.5 overrides, untrusted-text notes, engine label). */
  extraReasons?: Reason[];
  /**
   * Model drafts only: the request text. A version, environment or target the text doesn't
   * contain is treated as missing, so the model can't invent one.
   */
  grounding?: string | null;
}

export function finalise(x: FinaliseInput): PlannerResult {
  const { draft: d, input, meta } = x;
  const settings = input.settings;
  const words = x.grounding == null ? null : wordsOf(x.grounding);
  const reasons: Reason[] = [];
  const aliases: PlanProposal["aliases"] = [];

  if (!input.request.issueKey) return clarify(WORK_ITEM_QUESTION, ["work_item"], [], meta); // E2.4
  if (!d.type) {
    return clarify(
      "What should NEXUS do: deploy a service, run a test suite or roll back?",
      ["action"],
      ["deploy", "run_suite", "rollback"],
      meta,
    );
  }
  const type = d.type;

  // ── Target ──────────────────────────────────────────────────────────────────────────────
  if (!d.target) return askTarget(type, settings, meta);
  const word = d.target.trim().toLowerCase();
  const entry: CatalogEntry | null =
    findEntry(settings, word) ??
    (word.endsWith("s") ? findEntry(settings, word.slice(0, -1)) : null) ??
    findEntry(settings, `${word}s`);
  if (entry && words && !mentions(words, [entry.name, entry.displayName ?? ""])) {
    // The model named a catalog entry the text doesn't: a corrected typo (E4.6) or a guess.
    const typo = [...words].find((w) => nearMiss(settings, w, type) === entry?.name);
    if (typo) return didYouMean(type, typo, entry.name, meta);
    return askTarget(type, settings, meta);
  }
  let target: string;
  if (entry) {
    target = entry.name;
    if (!kindFits(entry, type)) {
      const question =
        type === "run_suite"
          ? `${capitalize(target)} is a service, not a test suite. Should NEXUS deploy it instead?`
          : `${capitalize(target)} is a test suite: NEXUS can run it, but not deploy or roll it back. Should it run ${target} instead?`;
      return clarify(question, ["action"], [type === "run_suite" ? "deploy" : "run_suite"], meta);
    }
  } else {
    const near = nearMiss(settings, word, type);
    if (near) return didYouMean(type, word, near, meta);
    if (!/^[a-z][a-z0-9-]{1,39}$/.test(word) || (words && !words.has(word))) {
      return askTarget(type, settings, meta);
    }
    target = word; // Not in the catalog: the policy's allowlist says so and how to add it (E9.3).
  }

  // ── Environment ─────────────────────────────────────────────────────────────────────────
  const envOptions = entry ? [...entry.environments] : settings.environments.map((e) => e.name);
  let environment: string | null = null;
  if (d.environment) {
    const env = findEnvironment(settings, d.environment);
    if (!env) {
      const w = safeWord(d.environment);
      return clarify(
        `NEXUS doesn't know ${w ? `an environment called “${w}”` : "that environment"}. Which one should it use: ${orList(envOptions)}?`,
        ["environment"],
        envOptions,
        meta,
      );
    }
    if (!words || envGrounded(settings, env, words)) {
      environment = env;
      if (d.environment.toLowerCase() !== env) {
        aliases.push({ from: d.environment, to: env, field: "environment" });
        reasons.push({
          text: `“${safeWord(d.environment) ?? d.environment.slice(0, 32)}” is an alias of ${env} in this site's settings.`,
          code: "alias",
          source: { kind: "settings", title: "Environments" },
        });
      }
    }
  }
  if (!environment && entry && entry.environments.length === 1) {
    environment = entry.environments[0] as string;
    reasons.push({
      text: `${capitalize(target)} runs only in ${environment}, so NEXUS uses ${environment}.`,
      code: "default_environment",
      source: { kind: "catalog", title: target },
    });
  }

  // ── Version ─────────────────────────────────────────────────────────────────────────────
  const known = entry ? versionsOf(entry) : [];
  const hasList = known.length > 0 ? ` ${capitalize(target)} has ${listSentence(known)}.` : "";
  let version: string | null = null;
  const raw =
    d.version &&
    (!words || versionGrounded(d.version, words, type === "rollback" ? lastGood() : null))
      ? d.version.trim()
      : null;
  function lastGood(): string | null {
    const h = input.history[target];
    return h && h.environment === environment ? h.lastGoodVersion : null;
  }
  if (raw && LATEST_WORDS.has(raw.toLowerCase()) && type !== "rollback") {
    const newest = entry ? newestVersion(entry) : null;
    if (newest) {
      version = newest;
      aliases.push({ from: raw, to: newest, field: "version" });
      reasons.push({
        text: `“${raw.toLowerCase()}” means ${target} ${newest}, the newest version in the catalog.`,
        code: "alias",
        source: { kind: "catalog", title: target },
      });
    }
  } else if (raw && !LATEST_WORDS.has(raw.toLowerCase())) {
    const cleaned = cleanVersion(raw, entry);
    if (entry && !known.includes(cleaned)) {
      const w = safeWord(cleaned);
      return clarify(
        `There's no ${target} ${w ?? "version like that"} in the catalog.${hasList} Which one?`,
        ["version"],
        known,
        meta,
      );
    }
    version = cleaned;
    if (cleaned !== raw) aliases.push({ from: raw, to: cleaned, field: "version" });
  }

  // ── What is still missing: one question (design.md, C5) ───────────────────────────────────
  if (type === "rollback" && !version && environment) {
    const last = lastGood();
    if (last && last !== d.fromVersion && (known.length === 0 || known.includes(last))) {
      version = last;
      reasons.push({
        text: `The last good ${target} version in ${environment} is ${last}, so NEXUS rolls back to it.`,
        code: "history",
        source: { kind: "history", title: `${target} in ${environment}` },
      });
    }
  }
  if (!environment || !version) {
    return askMissing(
      {
        type,
        target,
        environment,
        version,
        needEnvironment: !environment,
        needVersion: !version,
        known,
        envOptions,
      },
      meta,
    );
  }

  // ── Strategy ────────────────────────────────────────────────────────────────────────────
  let strategy: Strategy = "canary";
  if (type === "deploy") {
    const named =
      d.strategy !== null &&
      (!words ||
        (d.strategy === "canary" ? words.has("canary") : words.has("blue") || hasBlueGreen(words)));
    if (named && d.strategy) strategy = d.strategy;
    else {
      reasons.push({
        text: "No rollout strategy was named, so the deploy uses a canary.",
        code: "default_strategy",
      });
    }
  }

  const action: Action =
    type === "deploy"
      ? { type, service: target, version, environment, strategy }
      : type === "run_suite"
        ? { type, suite: target, version, environment }
        : { type, service: target, environment, toVersion: version };
  if (!check(ActionSchema, action)) return unsupported("invalid", meta);

  const ctx = input.context;
  const lead: Reason = {
    text: `${input.request.issueKey} asks to ${describe(action, d.version !== null)}.`,
    code: "request",
    source: {
      kind: "issue",
      title: input.request.issueKey,
      ...(ctx?.issue.url ? { url: ctx.issue.url } : {}),
    },
  };
  return {
    kind: "plan",
    actions: [action],
    summary: summarise(action),
    reasons: [lead, ...reasons, ...(x.extraReasons ?? [])],
    aliases,
    meta,
  };
}

export interface MissingFields {
  type: ActionType;
  target: string;
  environment: string | null;
  version: string | null;
  needEnvironment: boolean;
  needVersion: boolean;
  /** The target's catalog versions and environments, for the question and its options. */
  known: string[];
  envOptions: string[];
}

/** One question for whatever is still missing (design.md: "clarify with one question"). */
export function askMissing(m: MissingFields, meta: PlannerMeta): Clarification {
  const { type, target, environment, version, known, envOptions } = m;
  const hasList = known.length > 0 ? `${capitalize(target)} has ${listSentence(known)}.` : "";
  if (m.needEnvironment && m.needVersion) {
    const versionPart =
      type === "rollback"
        ? `which version should ${target} go back to`
        : `which version of ${target}`;
    return clarify(
      `Which environment, and ${versionPart}? ${hasList ? `${hasList} ` : ""}It runs in ${listSentence(envOptions)}.`,
      ["environment", "version"],
      [],
      meta,
    );
  }
  if (m.needEnvironment) {
    const named = version ? `${target} ${version}` : target;
    const q =
      type === "deploy"
        ? `Which environment should ${named} go to: ${orList(envOptions)}?`
        : type === "run_suite"
          ? `Where should NEXUS run ${named}: ${orList(envOptions)}?`
          : `Which environment should NEXUS roll ${target} back in: ${orList(envOptions)}?`;
    return clarify(q, ["environment"], envOptions, meta);
  }
  const q =
    type === "deploy"
      ? `Which version of ${target} should NEXUS deploy${environment ? ` to ${environment}` : ""}?`
      : type === "run_suite"
        ? `Which version of ${target} should NEXUS run${environment ? ` on ${environment}` : ""}?`
        : `Which version should ${target} go back to${environment ? ` in ${environment}` : ""}? NEXUS has no record of an earlier good version.`;
  return clarify(hasList ? `${q} ${hasList}` : q, ["version"], known, meta);
}

function didYouMean(type: ActionType, word: string, suggestion: string, meta: PlannerMeta) {
  const w = safeWord(word);
  return clarify(
    `There's no ${KIND_WORD[type]} called ${w ? `“${w}”` : "that"} in this site's catalog. Did you mean ${suggestion}?`,
    ["service"],
    [suggestion],
    meta,
  );
}

export function summarise(a: Action): string {
  if (a.type === "deploy") {
    return `Deploy ${a.service} ${a.version} to ${a.environment} (${a.strategy === "blue_green" ? "blue-green" : "canary"})`;
  }
  if (a.type === "run_suite") return `Run ${a.suite} ${a.version} on ${a.environment}`;
  return `Roll back ${a.service} in ${a.environment} to ${a.toVersion ?? "the last good version"}`;
}

function describe(a: Action, versionNamed: boolean): string {
  if (a.type === "deploy") return `deploy ${a.service} ${a.version} to ${a.environment}`;
  if (a.type === "run_suite") return `run ${a.suite} ${a.version} on ${a.environment}`;
  return `roll back ${a.service} in ${a.environment}${versionNamed ? ` to ${a.toVersion}` : ""}`;
}

const mentions = (words: Set<string>, names: string[]) =>
  names.some((n) => {
    const w = n.toLowerCase();
    return (
      w.length > 0 &&
      (words.has(w) || words.has(`${w}s`) || (w.endsWith("s") && words.has(w.slice(0, -1))))
    );
  });

function envGrounded(settings: SiteSettings, env: string, words: Set<string>): boolean {
  const e = settings.environments.find((x) => x.name === env);
  return words.has(env) || (e?.aliases ?? []).some((a) => words.has(a.toLowerCase()));
}

function versionGrounded(raw: string, words: Set<string>, fromHistory: string | null): boolean {
  const v = raw.trim().toLowerCase();
  if (fromHistory && cleanVersion(v, null) === fromHistory.toLowerCase()) return true;
  if (LATEST_WORDS.has(v)) return [...LATEST_WORDS].some((w) => words.has(w));
  const bare = v.startsWith("v") ? v.slice(1) : v;
  return words.has(bare) || words.has(`v${bare}`);
}

const hasBlueGreen = (words: Set<string>) =>
  ["blue-green", "blue/green", "bluegreen", "blue_green"].some((w) => words.has(w));
