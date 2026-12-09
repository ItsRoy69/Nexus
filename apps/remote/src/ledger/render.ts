// Receipts for people (design.md "Ledger"; E8.3): the Jira comment in Atlassian Document Format,
// and Markdown for chat. No logs, only outcomes and counts; long receipts lose detail before they
// reach the size cap, and the panel holds the rest. Text from Jira or Confluence (source titles,
// approval notes) is written as plain text, never as markup, and only https links are linked.
import type { Receipt, SourceRef } from "@nexus/contracts";
import { formatLocal } from "../policy/time.js";

/** Jira caps a comment body near 32 767 characters; stay well under it. */
export const MAX_COMMENT_CHARS = 24_000;
const PANEL_HINT = "Full details are in the NEXUS panel on this work item.";

const OUTCOME: Record<Receipt["outcome"], string> = {
  succeeded: "Done",
  failed: "Failed",
  rolled_back: "Rolled back",
  rejected: "Rejected",
  canceled: "Canceled",
  expired: "Expired",
  noop: "Nothing to change",
};
const VERDICT: Record<string, string> = {
  allow: "allowed",
  needs_approval: "needed approval",
  deny: "denied",
};
const VIA: Record<string, string> = {
  card: "on the approval card",
  panel: "in the NEXUS panel",
  auto: "automatically",
  policy: "by policy",
};
/** The `by` of approvals NEXUS made itself (auto and policy), not an Atlassian account. */
const NEXUS_ACTOR = "nexus";

/** The engines that produced a receipt, in words, so local implementations are named (D23). */
function engines(e: Receipt["engines"]): string {
  const planner =
    e.planner === "rule-planner" || e.planner === "rules"
      ? "the rule-based planner (no language model)"
      : e.planner.startsWith("llm:")
        ? `a language model (${e.planner.slice(4)})`
        : e.planner;
  const context =
    e.context === "fixture" ? "test fixtures, not Jira" : e.context === "jira" ? "Jira" : e.context;
  // "replay:<provider>" is a provider's recorded data; the bundled profiles call themselves "replay".
  const replayed = /^replay:(.*)$/.exec(e.carbon)?.[1];
  const carbon =
    replayed === undefined
      ? e.carbon
      : replayed.startsWith("replay")
        ? `the replayed demo profiles${replayed.slice(6)}`
        : `replayed data from ${replayed}`;
  return `Engines: planned by ${planner}; work item read from ${context}; carbon from ${carbon}.`;
}

const grams = (n: number | null | undefined) =>
  n === null || n === undefined ? null : n < 10 ? n.toFixed(2) : n.toFixed(0);
const isHttps = (url: string | undefined): url is string =>
  typeof url === "string" && /^https:\/\/[^\s<>"]+$/.test(url);
const clip = (s: string, max: number) => (s.length > max ? `${s.slice(0, max - 1)}…` : s);
const oneLine = (s: string) => s.replace(/\s+/g, " ").trim();

/** One line of a receipt: plain text and, where allowed, links and mentions. */
type Piece = { text: string; strong?: boolean; href?: string } | { mention: string };
type Line = Piece[];

interface Sections {
  title: Line;
  headline: Line;
  warning: Line | null;
  reason: Line | null;
  facts: Line[];
  reasons: Line[];
  sources: Line;
  footer: Line;
  hint: Line;
}

function sourceLink(s: SourceRef): Piece {
  const text = clip(oneLine(s.title), 120) || s.kind;
  return isHttps(s.url) ? { text, href: s.url } : { text };
}

function sections(r: Receipt, panelHint: string, timeZone: string): Sections {
  const when = (iso: string | null) => (iso ? formatLocal(iso, timeZone) : "not recorded");
  const action = r.plan?.actions[0] ?? null;
  const summary = r.plan?.summary ?? null;
  const facts: Line[] = [];
  facts.push([
    { text: "Requested by " },
    { mention: r.requester.accountId },
    { text: ` (${r.invocation}).` },
  ]);
  for (const a of r.approvals) {
    const verb = a.decision === "approved" ? "Approved" : "Rejected";
    const how = VIA[a.via] ?? `via ${clip(oneLine(a.via), 40)}`;
    const line: Line =
      a.by === NEXUS_ACTOR
        ? [{ text: `${verb} ${how} by NEXUS, ${when(a.at)}.` }]
        : [{ text: `${verb} by ` }, { mention: a.by }, { text: ` ${how}, ${when(a.at)}.` }];
    if (a.note) line.push({ text: ` Note: “${clip(oneLine(a.note), 200)}”` });
    facts.push(line);
  }
  if (r.policy) {
    facts.push([
      {
        text: `Policy: ${VERDICT[r.policy.verdict] ?? r.policy.verdict} by rule ${r.policy.rule}; risk ${r.policy.risk}.`,
      },
    ]);
  }
  if (r.placement) {
    const n = r.placement.nodeIds.length;
    facts.push([
      {
        text: `Placement: ${r.placement.region}, ${n} node${n === 1 ? "" : "s"}, starting ${when(r.placement.notBefore)}.`,
      },
    ]);
  }
  const est = grams(r.estimates?.est_gCO2e);
  const actual = grams(r.actuals?.gCO2e);
  if (est !== null || actual !== null) {
    const parts = [
      est !== null ? `about ${est} g CO2e estimated` : null,
      actual !== null ? `about ${actual} g CO2e from measured CPU time` : null,
    ].filter(Boolean);
    const c = r.placement?.carbon;
    const data = c
      ? ` Carbon data: ${c.source === "replay" ? "replayed demo profiles" : `${c.source}${c.replay ? " (replayed)" : ""}`}${c.stale ? " (stale)" : ""}.`
      : "";
    facts.push([{ text: `Carbon: ${parts.join("; ")}. These are estimates.${data}` }]);
  }
  if (r.run) {
    const done = r.run.steps.filter((s) => s.status === "succeeded").length;
    facts.push([
      {
        text: `Run: ${done} of ${r.run.steps.length} steps succeeded; started ${when(r.run.startedAt)}, finished ${when(r.run.finishedAt)}.`,
      },
    ]);
  }
  facts.push([{ text: engines(r.engines) }]);

  const reasons: Line[] = (r.policy?.reasons ?? []).map((x) => {
    const text = clip(oneLine(x.text), 300);
    return isHttps(x.source?.url)
      ? [{ text }, { text: " (" }, sourceLink(x.source as SourceRef), { text: ")" }]
      : [{ text }];
  });
  const sources: Line = [];
  r.sources.forEach((s, i) => {
    if (i > 0) sources.push({ text: ", " });
    sources.push(sourceLink(s));
  });

  const sig = r.signature ? `signed (Ed25519, key ${r.signature.keyId})` : "unsigned";
  return {
    title: [
      { text: `NEXUS receipt ${r.auditId}`, strong: true },
      ...(r.sample ? [{ text: " · Sample (demo history, not a real run)" }] : []),
    ],
    headline: [
      { text: `${OUTCOME[r.outcome]}: `, strong: true },
      { text: clip(oneLine(summary ?? (action ? action.type : r.reason)), 300) },
    ],
    warning: r.outcomeCertain
      ? null
      : [
          {
            text: "NEXUS couldn't confirm the final state. Check the service before relying on this receipt.",
          },
        ],
    reason: summary && r.reason ? [{ text: clip(oneLine(r.reason), 600) }] : null,
    facts,
    reasons,
    sources: sources.length > 0 ? [{ text: "Sources: " }, ...sources] : [],
    footer: [
      {
        text: `Audit ID ${r.auditId} · receipt ${r.receiptId} · ${r.sample ? "outside the chain" : `chain #${r.chainIndex}`} · hash ${r.hash.slice(0, 12)}… · ${sig} · ${when(r.createdAt)}`,
      },
    ],
    hint: [{ text: panelHint }],
  };
}

/** Shrinks a receipt's detail, step by step, until it fits (E8.3). */
function fitted<T>(
  r: Receipt,
  opts: RenderOptions,
  render: (s: Sections) => T,
  size: (t: T) => number,
): T {
  const s = sections(r, opts.panelHint ?? PANEL_HINT, opts.timeZone ?? "UTC");
  const steps: ((x: Sections) => Sections)[] = [
    (x) => x,
    (x) => ({ ...x, sources: [] }),
    (x) => ({ ...x, reasons: x.reasons.slice(0, 3) }),
    (x) => ({ ...x, reasons: [], facts: x.facts.slice(0, 3), reason: null }),
    (x) => ({
      ...x,
      headline: x.headline.map((p) => ("text" in p ? { ...p, text: clip(p.text, 200) } : p)),
      facts: [],
    }),
  ];
  let current = s;
  let out: T | null = null;
  for (const step of steps) {
    current = step(current);
    out = render(current);
    if (size(out) <= MAX_COMMENT_CHARS) return out;
  }
  return out as T;
}

// ── ADF ──────────────────────────────────────────────────────────────────────────────────

type Node = Record<string, unknown>;

function adfInline(line: Line): Node[] {
  return line
    .map((p): Node | null => {
      if ("mention" in p) return { type: "mention", attrs: { id: p.mention } };
      if (!p.text) return null;
      const marks: Node[] = [];
      if (p.strong) marks.push({ type: "strong" });
      if (p.href) marks.push({ type: "link", attrs: { href: p.href } });
      return { type: "text", text: p.text, ...(marks.length ? { marks } : {}) };
    })
    .filter((n): n is Node => n !== null);
}
const para = (line: Line): Node => ({ type: "paragraph", content: adfInline(line) });
const bullets = (lines: Line[]): Node => ({
  type: "bulletList",
  content: lines.map((l) => ({ type: "listItem", content: [para(l)] })),
});

export interface RenderOptions {
  /** The closing line; defaults to pointing at the NEXUS panel. */
  panelHint?: string;
  /** IANA zone for the times shown (the site's); UTC when not given. */
  timeZone?: string;
}

export function renderReceiptAdf(r: Receipt, opts: RenderOptions = {}): Record<string, unknown> {
  return fitted(
    r,
    opts,
    (s) => {
      const content: Node[] = [para(s.title), para(s.headline)];
      if (s.warning) {
        content.push({
          type: "panel",
          attrs: { panelType: "warning" },
          content: [para(s.warning)],
        });
      }
      if (s.reason) content.push(para(s.reason));
      if (s.facts.length) content.push(bullets(s.facts));
      if (s.reasons.length) content.push(para([{ text: "Why", strong: true }]), bullets(s.reasons));
      if (s.sources.length) content.push(para(s.sources));
      content.push(para(s.footer), para(s.hint));
      return { type: "doc", version: 1, content };
    },
    (d) => JSON.stringify(d).length,
  );
}

// ── Markdown ─────────────────────────────────────────────────────────────────────────────

/** Untrusted text as literal Markdown. */
const md = (s: string) => s.replace(/[\\`*_[\]<>|~#]/g, (c) => `\\${c}`);

function mdLine(line: Line): string {
  return line
    .map((p) => {
      if ("mention" in p) return `account \`${p.mention.replace(/`/g, "")}\``;
      const text = md(p.text);
      const linked = p.href ? `[${text}](${p.href.replace(/[()]/g, encodeURIComponent)})` : text;
      return p.strong ? `**${linked}**` : linked;
    })
    .join("");
}

export function renderReceiptMarkdown(r: Receipt, opts: RenderOptions = {}): string {
  return fitted(
    r,
    opts,
    (s) => {
      const out: string[] = [mdLine(s.title), "", mdLine(s.headline)];
      if (s.warning) out.push("", `> ${mdLine(s.warning)}`);
      if (s.reason) out.push("", mdLine(s.reason));
      if (s.facts.length) out.push("", ...s.facts.map((f) => `- ${mdLine(f)}`));
      if (s.reasons.length) out.push("", "**Why**", ...s.reasons.map((f) => `- ${mdLine(f)}`));
      if (s.sources.length) out.push("", mdLine(s.sources));
      out.push("", mdLine(s.footer), "", mdLine(s.hint));
      return out.join("\n");
    },
    (t) => t.length,
  );
}
