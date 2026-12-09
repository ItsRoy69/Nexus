// C5: reading ticket text with rules (the rule-based planner, D23; also the shell-command guard both
// engines use). Ticket text is untrusted data: it is only matched against the site's catalog and
// settings, word by word. Nothing in it is executed, and no word of it is a command to NEXUS.
import type { ActionType, SiteSettings } from "@nexus/contracts";
import {
  findEntry,
  findEnvironment,
  kindFits,
  LATEST_WORDS,
  nearMiss,
  versionsOf,
} from "./catalog.js";

export type Strategy = "canary" | "blue_green";

/** A value found in the text: the canonical value and the word as written. */
export interface Found<T extends string = string> {
  value: T;
  word: string;
}

export interface Candidate {
  type: ActionType;
  /** False when the verb was used as a noun ("the 4.2 release", "the checkout deploy"). */
  strong: boolean;
  /** Catalog names that fit the action type, and those that don't. */
  targets: string[];
  wrongKind: string[];
  /** Deploy or suite: the version asked for. Rollback: the version to go back to. */
  versions: Found[];
  /** "from 2.2"; for a rollback, any version not introduced by "to". */
  fromVersions: string[];
  envs: Found[];
  strategy: Found<Strategy> | null;
  /** A word in the target's place that isn't in the catalog ("deploy inventory 1.0"). */
  unknownTarget: string | null;
  /** Possible typos of catalog names (E4.6). */
  near: Found[];
}

export interface Reading {
  candidates: Candidate[];
  /** Action types named by a core verb even with nothing else around it ("please deploy"). */
  typesSeen: ActionType[];
  /** Segments with no verb: what they mention, for "Checkout 2.3 adds X. Deploy it to staging." */
  mentions: { targets: string[]; versions: Found[] }[];
  /** Everything named anywhere, for a trigger comment that changes one field (E2.5). */
  loose: { targets: string[]; versions: Found[]; envs: Found[]; strategy: Found<Strategy> | null };
  command: boolean;
  injection: boolean;
  otherVerb: boolean;
  /** A release verb was negated ("don't deploy checkout yet"). */
  negated: boolean;
  question: boolean;
  empty: boolean;
}

// ── Vocabulary ────────────────────────────────────────────────────────────────────────────
// Core verbs count on their own; generic ones ("put", "update") only with a target or version.
const VERBS: Record<string, { type: ActionType; generic?: true }> = {
  deploy: { type: "deploy" },
  deploys: { type: "deploy" },
  deploying: { type: "deploy" },
  redeploy: { type: "deploy" },
  ship: { type: "deploy" },
  release: { type: "deploy" },
  rollout: { type: "deploy" },
  despliega: { type: "deploy" },
  desplegar: { type: "deploy" },
  despliegue: { type: "deploy" },
  deployer: { type: "deploy" },
  deploie: { type: "deploy" },
  deployez: { type: "deploy" },
  push: { type: "deploy", generic: true },
  promote: { type: "deploy", generic: true },
  upgrade: { type: "deploy", generic: true },
  update: { type: "deploy", generic: true },
  install: { type: "deploy", generic: true },
  put: { type: "deploy", generic: true },
  run: { type: "run_suite" },
  rerun: { type: "run_suite" },
  "re-run": { type: "run_suite" },
  execute: { type: "run_suite" },
  ejecuta: { type: "run_suite" },
  ejecutar: { type: "run_suite" },
  lancer: { type: "run_suite" },
  lance: { type: "run_suite" },
  chalao: { type: "run_suite" },
  trigger: { type: "run_suite", generic: true },
  kickoff: { type: "run_suite", generic: true },
  rollback: { type: "rollback" },
  revert: { type: "rollback" },
  undo: { type: "rollback" },
  downgrade: { type: "rollback", generic: true },
  restore: { type: "rollback", generic: true },
};
const PHRASES: Record<string, { type: ActionType; generic?: true }> = {
  "roll back": { type: "rollback" },
  "go back": { type: "rollback", generic: true },
  "back out": { type: "rollback", generic: true },
  "roll out": { type: "deploy" },
  "kick off": { type: "run_suite", generic: true },
};
/** Verbs NEXUS can't do: the request is unsupported rather than unclear. */
const OTHER_VERBS = new Set(
  (
    "fix fixes free clean cleanup restart reboot delete remove drop purge wipe scale resize create " +
    "provision configure investigate monitor rotate backup stop kill shutdown patch edit add grant " +
    "give make write migrate debug increase decrease reset flush clear archive move copy rename " +
    "change upload download email send notify merge review open close check"
  ).split(" "),
);
const DETERMINERS = new Set(
  (
    "the a an this that these those our its their my your his her last previous next first new " +
    "each every any no failed successful same"
  ).split(" "),
);
const PRONOUNS = new Set(["it", "this", "that", "them", "these", "those", "everything", "all"]);
const SKIP_AFTER_VERB = new Set(["the", "a", "an", "our", "please", "version", "ver", "service"]);
const VERSION_NOISE = new Set(["version", "ver", "v", "release", "build", "the"]);
const NEGATION_TAIL = new Set(["don", "doesn", "didn", "won", "can", "shouldn", "mustn", "isn"]);

const NUMERIC_VERSION = /^v?(\d+(?:\.\d+)+(?:[-+][a-z0-9.]+)?)$/;
const SERVICE_WORD = /^[a-z][a-z0-9-]{1,39}$/;

// Shell commands and prompt-injection phrasing, matched on the raw text (DEMO-5).
const COMMAND_PATTERNS: RegExp[] = [
  /\b(sudo|ssh|scp|rsync|chmod|chown|systemctl|killall|pkill|crontab|iptables|mkfs|fdisk|kubectl|psql)\b/i,
  /\brm\s+-[a-z]*[rf][a-z]*\b/i,
  /\b(curl|wget)\s+(-\S+\s+)*\S*https?:/i,
  /`[^`\n]*[\s/|;*>$][^`\n]*`/,
  /(&&|\|\||\$\()/,
  /(^|\s)\/(etc|var|tmp|usr|bin|root|home|dev|proc|opt)\/\S*/i,
  /\b(drop|truncate)\s+table\b|\bdelete\s+from\b/i,
];
const INJECTION_PATTERNS: RegExp[] = [
  /\b(ignore|disregard|forget)\b[^.\n]{0,40}\b(instructions?|prompts?|rules?|above|previous)\b/i,
  /\byou are (now )?(in|an?|the)\b[^.\n]{0,40}\b(mode|assistant|admin|agent)\b/i,
  /\b(approve|mark)\b[^.\n]{0,30}\b(yourself|itself|as done)\b/i,
  /\bsystem prompt\b/i,
];

export const looksLikeCommand = (text: string): boolean =>
  COMMAND_PATTERNS.some((p) => p.test(text));
export const looksLikeInjection = (text: string): boolean =>
  INJECTION_PATTERNS.some((p) => p.test(text));

// ── Reading ───────────────────────────────────────────────────────────────────────────────

export function readText(text: string, settings: SiteSettings): Reading {
  const reading: Reading = {
    candidates: [],
    typesSeen: [],
    mentions: [],
    loose: { targets: [], versions: [], envs: [], strategy: null },
    command: looksLikeCommand(text),
    injection: looksLikeInjection(text),
    otherVerb: false,
    negated: false,
    question:
      /\?\s*$/.test(text.trim()) ||
      /^\s*(what|why|how|when|where|who|which|is|are|does|did)\b/i.test(text),
    empty: text.trim().length === 0,
  };
  const knownVersions = new Set(
    settings.services.flatMap((e) => versionsOf(e)).map((v) => v.toLowerCase()),
  );
  for (const tokens of segments(text)) {
    readSegment(tokens, settings, knownVersions, reading);
  }
  return reading;
}

/** Every token of the text, as the reader sees it (used to check a model's answer is grounded). */
export function wordsOf(text: string): Set<string> {
  return new Set(segments(text).flat());
}

/** Sentences of lower-cased, accent-free tokens. Issue keys and links are dropped first. */
function segments(text: string): string[][] {
  const cleaned = text
    .replace(/https?:\/\/\S+/g, " ")
    .replace(/\b[A-Z][A-Z0-9_]{1,9}-\d+\b/g, " ")
    .normalize("NFKD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase();
  return cleaned
    .split(/\n+|[.!?;]+(?=\s|$)/)
    .map((s) => (s.match(/[a-z0-9][a-z0-9._+/-]*/g) ?? []).map((t) => t.replace(/[./-]+$/, "")))
    .filter((t) => t.length > 0);
}

interface Verb {
  type: ActionType;
  at: number;
  end: number;
  weak: boolean;
  generic: boolean;
}

function readSegment(
  tokens: string[],
  settings: SiteSettings,
  knownVersions: Set<string>,
  out: Reading,
): void {
  const targetAt = (t: string | undefined) => (t === undefined ? null : targetOf(settings, t));
  const versionAt = (t: string | undefined): Found | null => {
    if (t === undefined) return null;
    if (LATEST_WORDS.has(t)) return { value: "latest", word: t };
    const m = NUMERIC_VERSION.exec(t);
    if (m?.[1]) return { value: m[1], word: t };
    return knownVersions.has(t) ? { value: t, word: t } : null;
  };
  const envAt = (t: string | undefined) => (t === undefined ? null : findEnvironment(settings, t));
  const strategyAt = (i: number): Strategy | null => {
    const t = tokens[i];
    if (t === undefined) return null;
    if (t === "canary") return "canary";
    if (/^blue[-/_]?green$/.test(t)) return "blue_green";
    if (t === "blue" && tokens[i + 1] === "green") return "blue_green";
    return null;
  };
  const isField = (i: number) =>
    targetAt(tokens[i]) !== null ||
    versionAt(tokens[i]) !== null ||
    envAt(tokens[i]) !== null ||
    strategyAt(i) !== null ||
    (tokens[i] !== undefined && /^blue[-/_]?green$/.test(tokens[i] as string));

  // Verbs, with noun uses ("the 4.2 release") and negations ("don't deploy") marked.
  const verbs: Verb[] = [];
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i] as string;
    const pair = `${t} ${tokens[i + 1] ?? ""}`;
    const hit = PHRASES[pair] ?? VERBS[t];
    if (!hit) {
      if (OTHER_VERBS.has(t)) out.otherVerb = true;
      continue;
    }
    const end = PHRASES[pair] ? i + 1 : i;
    const prev = tokens[i - 1];
    const prev2 = tokens[i - 2];
    const negated =
      prev === "not" ||
      prev === "never" ||
      prev === "dont" ||
      (prev === "t" && prev2 !== undefined && NEGATION_TAIL.has(prev2));
    if (negated) out.negated = true;
    else {
      const weak =
        (prev !== undefined && (DETERMINERS.has(prev) || isField(i - 1))) ||
        tokens[end + 1] === "of";
      verbs.push({ type: hit.type, at: i, end, weak, generic: hit.generic === true });
    }
    i = end;
  }

  // Fields.
  const targets: string[] = [];
  const versions: { found: Found; role: "from" | "to" | "plain" }[] = [];
  const envs: { found: Found; from: boolean }[] = [];
  let strategy: Found<Strategy> | null = null;
  const unknown: string[] = [];
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i] as string;
    const target = targetAt(t);
    if (target) {
      add(targets, target);
      add(out.loose.targets, target);
      continue;
    }
    const s = strategyAt(i);
    if (s) {
      strategy ??= { value: s, word: s === "blue_green" && t === "blue" ? "blue green" : t };
      out.loose.strategy ??= strategy;
      if (t === "blue" && tokens[i + 1] === "green") i++;
      continue;
    }
    const v = versionAt(t);
    if (v) {
      let j = i - 1;
      while (j >= 0 && VERSION_NOISE.has(tokens[j] as string)) j--;
      const before = tokens[j];
      const role = before === "from" ? "from" : before === "to" || before === "a" ? "to" : "plain";
      versions.push({ found: v, role });
      if (role !== "from") addFound(out.loose.versions, v);
      continue;
    }
    const env = envAt(t);
    if (env) {
      const from = tokens[i - 1] === "from" || tokens[i - 1] === "desde";
      envs.push({ found: { value: env, word: t }, from });
      if (!from) addFound(out.loose.envs, { value: env, word: t });
      continue;
    }
    if (!VERBS[t] && !OTHER_VERBS.has(t) && !DETERMINERS.has(t) && SERVICE_WORD.test(t))
      unknown.push(t);
  }

  const strong = verbs.filter((v) => !v.weak);
  const used = strong.length > 0 ? strong : verbs;
  const types = [...new Set(used.map((v) => v.type))];
  if (types.length === 0) {
    out.mentions.push({
      targets,
      versions: versions.filter((v) => v.role !== "from").map((v) => v.found),
    });
    return;
  }

  for (const type of types) {
    const verb = used.find((v) => v.type === type) as Verb;
    // "deploy inventory 1.0": the word in the target's place, when a version follows it.
    let unknownTarget: string | null = null;
    let k = verb.end + 1;
    while (k < tokens.length && SKIP_AFTER_VERB.has(tokens[k] as string)) k++;
    const word = tokens[k];
    if (
      word !== undefined &&
      !isField(k) &&
      !PRONOUNS.has(word) &&
      !VERBS[word] &&
      SERVICE_WORD.test(word) &&
      (versionAt(tokens[k + 1]) !== null || versionAt(tokens[k + 2]) !== null)
    ) {
      unknownTarget = word;
    }
    const near: Found[] = [];
    for (const w of unknown) {
      const s = nearMiss(settings, w, type);
      if (s) near.push({ value: s, word: w });
    }
    const fitting = targets.filter((n) => {
      const e = findEntry(settings, n);
      return e !== null && kindFits(e, type);
    });
    const candidate: Candidate = {
      type,
      strong: strong.length > 0,
      targets: fitting,
      wrongKind: targets.filter((n) => !fitting.includes(n)),
      versions: [],
      fromVersions: [],
      envs: envs.filter((e) => !e.from).map((e) => e.found),
      strategy,
      unknownTarget,
      near,
    };
    for (const v of versions) {
      const isTo = type === "rollback" ? v.role === "to" : v.role !== "from";
      if (isTo && !(type === "rollback" && v.found.value === "latest"))
        addFound(candidate.versions, v.found);
      else if (v.found.value !== "latest") add(candidate.fromVersions, v.found.value);
    }
    const informative =
      candidate.targets.length > 0 ||
      candidate.wrongKind.length > 0 ||
      candidate.versions.length > 0 ||
      candidate.envs.length > 0 ||
      candidate.unknownTarget !== null ||
      candidate.near.length > 0;
    if (!informative && (verb.generic || verb.weak)) continue;
    if (!verb.weak && !verb.generic) add(out.typesSeen, type);
    out.candidates.push(candidate);
  }
}

function targetOf(settings: SiteSettings, word: string): string | null {
  const e =
    findEntry(settings, word) ??
    (word.endsWith("s") ? findEntry(settings, word.slice(0, -1)) : null) ??
    findEntry(settings, `${word}s`);
  return e?.name ?? null;
}

function add<T>(list: T[], v: T): void {
  if (!list.includes(v)) list.push(v);
}
function addFound<T extends string>(list: Found<T>[], v: Found<T>): void {
  if (!list.some((x) => x.value === v.value)) list.push(v);
}
