// Receipts for people (E8.3): the Jira comment (ADF) and chat Markdown. Outcomes and counts, no
// logs; untrusted titles and notes stay plain text; only https is linked; long receipts shrink.
import type { Receipt } from "@nexus/contracts";
import { describe, expect, it } from "vitest";
import {
  createLedger,
  MAX_COMMENT_CHARS,
  renderReceiptAdf,
  renderReceiptMarkdown,
} from "../../../src/ledger/index.js";
import type { ReceiptDraft } from "../../../src/ports.js";
import { draft, KEY_ID, TEST_SEED } from "./_drafts.js";

const NOW = new Date("2026-12-08T14:00:00Z");
const sealed = (over: Partial<ReceiptDraft> = {}) =>
  createLedger({ db: null, signingSeed: TEST_SEED, keyId: KEY_ID }).saveReceipt(draft(over), NOW);

interface Node {
  type: string;
  text?: string;
  attrs?: Record<string, unknown>;
  marks?: { type: string; attrs?: Record<string, unknown> }[];
  content?: Node[];
}
const walk = (n: Node, out: Node[] = []): Node[] => {
  out.push(n);
  for (const c of n.content ?? []) walk(c, out);
  return out;
};
const textOf = (n: Node) =>
  walk(n)
    .map((x) => (x.type === "text" ? x.text : x.type === "mention" ? `@${x.attrs?.id}` : ""))
    .join("");
const adf = (r: Receipt, opts = {}) => renderReceiptAdf(r, opts) as unknown as Node;
const lines = (doc: Node) =>
  walk(doc)
    .filter((n) => n.type === "paragraph")
    .map(textOf);
const hrefs = (doc: Node) =>
  walk(doc).flatMap((n) =>
    (n.marks ?? []).filter((m) => m.type === "link").map((m) => m.attrs?.href),
  );

describe("receipt comment (ADF)", () => {
  it("shows the outcome, who asked and approved, policy, placement, carbon, run and engines", async () => {
    const r = await sealed();
    const doc = adf(r);
    expect(doc).toMatchObject({ type: "doc", version: 1 });
    expect(lines(doc)).toEqual([
      `NEXUS receipt ${r.auditId}`,
      "Done: Deploy checkout 2.3 to staging (canary)",
      "Deployed checkout 2.3 to staging. Health checks passed on both nodes.",
      "Requested by @acct-demo-requester (assign).",
      "Approved by @acct-demo-requester on the approval card, Tue 8 Dec, 14:01 UTC.",
      "Policy: needed approval by rule policy:staging-self; risk low.",
      "Placement: eu-1, 2 nodes, starting Tue 8 Dec, 14:01 UTC.",
      "Carbon: about 0.46 g CO2e estimated; about 0.38 g CO2e from measured CPU time. These are estimates. Carbon data: electricitymaps (replayed).",
      "Run: 2 of 2 steps succeeded; started Tue 8 Dec, 14:01 UTC, finished Tue 8 Dec, 14:02 UTC.",
      "Engines: planned by the rule-based planner (no language model); work item read from test fixtures, not Jira; carbon from replayed data from electricitymaps.",
      "Why",
      "Staging changes can be approved by the requester. (NEXUS settings)",
      "Sources: DEMO-1, Checkout runbook",
      `Audit ID ${r.auditId} · receipt ${r.receiptId} · chain #0 · hash ${r.hash.slice(0, 12)}… · signed (Ed25519, key ${KEY_ID}) · Tue 8 Dec, 14:00 UTC`,
      "Full details are in the NEXUS panel on this work item.",
    ]);
    // Steps are counted, never listed: no step labels, logs or error text.
    expect(JSON.stringify(doc)).not.toContain("Pull checkout 2.3");
    expect(
      walk(doc)
        .filter((n) => n.type === "mention")
        .map((n) => n.attrs?.id),
    ).toEqual(["acct-demo-requester", "acct-demo-requester"]);
    expect(hrefs(doc)).toEqual([
      "https://example.atlassian.net/jira/apps/nexus",
      "https://example.atlassian.net/browse/DEMO-1",
      "https://example.atlassian.net/wiki/spaces/NXDEMO/pages/2001",
    ]);
  });

  it("shows times in the site's zone when given one", async () => {
    const doc = adf(await sealed(), { timeZone: "Asia/Kolkata" });
    expect(lines(doc)).toContain("Placement: eu-1, 2 nodes, starting Tue 8 Dec, 19:31 IST.");
  });

  it("names NEXUS, not an account, for automatic approvals, and words a rejection", async () => {
    const auto = adf(
      await sealed({
        approvals: [
          {
            by: "nexus",
            decision: "approved",
            via: "auto",
            at: "2026-12-08T14:01:00Z",
            note: null,
          },
        ],
      }),
    );
    expect(lines(auto)).toContain("Approved automatically by NEXUS, Tue 8 Dec, 14:01 UTC.");
    expect(
      walk(auto)
        .filter((n) => n.type === "mention")
        .map((n) => n.attrs?.id),
    ).toEqual(["acct-demo-requester"]);
    const rejected = adf(
      await sealed({
        outcome: "rejected",
        reason: "The approver rejected the plan.",
        plan: null,
        placement: null,
        run: null,
        estimates: null,
        actuals: null,
        approvals: [
          {
            by: "acct-demo-approver",
            decision: "rejected",
            via: "panel",
            at: "2026-12-08T14:05:00Z",
            note: "Not during the sale.",
          },
        ],
      }),
    );
    expect(lines(rejected)).toEqual(
      expect.arrayContaining([
        "Rejected: The approver rejected the plan.",
        "Rejected by @acct-demo-approver in the NEXUS panel, Tue 8 Dec, 14:05 UTC. Note: “Not during the sale.”",
      ]),
    );
  });

  it("labels samples and outcomes NEXUS couldn't confirm", async () => {
    const sample = adf(await sealed({ sample: true }));
    expect(lines(sample)[0]).toMatch(
      /^NEXUS receipt NX-.* · Sample \(demo history, not a real run\)$/,
    );
    expect(lines(sample).at(-2)).toContain(" · outside the chain · ");
    const unsure = adf(await sealed({ outcomeCertain: false }));
    expect(unsure.content?.[2]).toMatchObject({ type: "panel", attrs: { panelType: "warning" } });
    expect(textOf(unsure.content?.[2] as Node)).toBe(
      "NEXUS couldn't confirm the final state. Check the service before relying on this receipt.",
    );
  });

  it("names a language model, Jira and a stubbed carbon source when those made the receipt", async () => {
    const doc = adf(
      await sealed({
        engines: {
          planner: "llm:claude-sonnet-5-5",
          context: "jira",
          carbon: "replay:electricitymaps (ecoroute stub)",
        },
      }),
    );
    expect(lines(doc)).toContain(
      "Engines: planned by a language model (claude-sonnet-5-5); work item read from Jira; carbon from replayed data from electricitymaps (ecoroute stub).",
    );
  });

  it("names the bundled replayed demo profiles plainly", async () => {
    const base = draft();
    const placement = base.placement ? { ...base.placement } : null;
    if (placement) placement.carbon = { ...placement.carbon, source: "replay" };
    const doc = adf(
      await sealed({
        placement,
        engines: { planner: "rule-planner", context: "fixture", carbon: "replay:replay" },
      }),
    );
    const text = lines(doc).join("\n");
    expect(text).toContain("carbon from the replayed demo profiles.");
    expect(text).toContain("Carbon data: replayed demo profiles.");
    expect(text).not.toContain("replay:replay");
  });

  it("keeps untrusted titles and notes as plain text and links only https", async () => {
    const r = await sealed({
      sources: [
        { kind: "page", title: "Runbook [x](javascript:alert(1))", url: "javascript:alert(1)" },
        { kind: "link", title: "Old wiki", url: "http://wiki.example.com/page" },
        { kind: "issue", title: "DEMO-1", url: "https://example.atlassian.net/browse/DEMO-1" },
      ],
      approvals: [
        {
          by: "acct-demo-approver",
          decision: "approved",
          via: "panel",
          at: "2026-12-08T14:01:00Z",
          note: "**ship it** <script>x</script>\n# now",
        },
      ],
    });
    const doc = adf(r);
    expect(hrefs(doc).every((h) => typeof h === "string" && h.startsWith("https://"))).toBe(true);
    expect(hrefs(doc)).not.toContain("javascript:alert(1)");
    expect(lines(doc)).toContain("Sources: Runbook [x](javascript:alert(1)), Old wiki, DEMO-1");
    expect(lines(doc)).toContain(
      "Approved by @acct-demo-approver in the NEXUS panel, Tue 8 Dec, 14:01 UTC. Note: “**ship it** <script>x</script> # now”",
    );

    const md = renderReceiptMarkdown(r);
    expect(md).toContain("Runbook \\[x\\](javascript:alert(1))");
    // Escaped brackets: no Markdown link to anything but https.
    expect(md).not.toMatch(/(?<!\\)\]\((?!https:\/\/)/);
    expect(md).toContain("[DEMO-1](https://example.atlassian.net/browse/DEMO-1)");
    expect(md).toContain("Note: “\\*\\*ship it\\*\\* \\<script\\>x\\</script\\> \\# now”");
    expect(md).not.toContain("<script>");
  });

  it("drops detail, never the outcome or audit ID, to stay under Jira's comment size (E8.3)", async () => {
    const r = await sealed({
      reason: "r".repeat(5000),
      sources: Array.from({ length: 2000 }, (_, i) => ({
        kind: "link" as const,
        title: `Source ${i} ${"t".repeat(100)}`,
        url: `https://example.atlassian.net/wiki/pages/${i}`,
      })),
      approvals: Array.from({ length: 100 }, (_, i) => ({
        by: `acct-${i}`,
        decision: "approved",
        via: "panel",
        at: "2026-12-08T14:01:00Z",
        note: "n".repeat(500),
      })),
      policy: {
        verdict: "needs_approval",
        rule: "policy:prod-approver",
        risk: "high",
        reasons: Array.from({ length: 200 }, (_, i) => ({
          text: `Reason ${i} ${"w".repeat(400)}`,
        })),
      },
    });
    const doc = adf(r);
    expect(JSON.stringify(doc).length).toBeLessThanOrEqual(MAX_COMMENT_CHARS);
    const text = lines(doc);
    expect(text[0]).toBe(`NEXUS receipt ${r.auditId}`);
    expect(text[1]).toBe("Done: Deploy checkout 2.3 to staging (canary)");
    expect(text.at(-2)).toContain(`Audit ID ${r.auditId}`);
    expect(text.at(-1)).toBe("Full details are in the NEXUS panel on this work item.");
    expect(text.some((l) => l.startsWith("Sources:"))).toBe(false);
    const md = renderReceiptMarkdown(r);
    expect(md.length).toBeLessThanOrEqual(MAX_COMMENT_CHARS);
    expect(md).toContain(`Audit ID ${r.auditId}`);
  });
});

describe("receipt in chat (Markdown)", () => {
  it("writes the same receipt as Markdown, accounts by ID", async () => {
    const r = await sealed({ outcomeCertain: false });
    const md = renderReceiptMarkdown(r);
    const out = md.split("\n");
    expect(out[0]).toBe(`**NEXUS receipt ${r.auditId}**`);
    expect(out[2]).toBe("**Done: **Deploy checkout 2.3 to staging (canary)");
    expect(md).toContain(
      "> NEXUS couldn't confirm the final state. Check the service before relying on this receipt.",
    );
    expect(md).toContain("- Requested by account `acct-demo-requester` (assign).");
    expect(md).toContain("**Why**");
    expect(md).toContain(`chain \\#0`);
    expect(out.at(-1)).toBe("Full details are in the NEXUS panel on this work item.");
  });
});
