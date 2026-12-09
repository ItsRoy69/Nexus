// C11 without a database: one comment post against a fake Jira (URL, headers, body, what each
// answer means), Retry-After, backoff, and the approval-request comment.
import { describe, expect, it } from "vitest";
import {
  backoffSec,
  commentUrl,
  outcomeOf,
  postComment,
  renderApprovalRequestAdf,
  retryAfterSec,
} from "../../../src/jira-writer/index.js";

const NOW = new Date("2026-12-08T14:00:00Z");
const BASE = "https://api.atlassian.com/ex/jira/cloud-1";
const TOKEN = "system-token-for-tests-only";
const ADF = { type: "doc", version: 1, content: [{ type: "paragraph", content: [] }] };
const item = { issueKey: "DEMO-1", issueId: "10001", body: ADF };

interface Call {
  url: string;
  init: RequestInit;
}
function fakeFetch(respond: (call: Call) => Response | Promise<Response>) {
  const calls: Call[] = [];
  const impl = (async (url: string | URL | Request, init?: RequestInit) => {
    const call = { url: String(url), init: init ?? {} };
    calls.push(call);
    return respond(call);
  }) as typeof fetch;
  return { impl, calls };
}

describe("posting one comment", () => {
  it("posts the ADF body as the app, by work item ID, with no redirects", async () => {
    const jira = fakeFetch(() => Response.json({ id: "10050" }, { status: 201 }));
    const outcome = await postComment(jira.impl, BASE, TOKEN, item, NOW);
    expect(outcome).toEqual({ kind: "posted", status: 201, commentId: "10050" });
    const [call] = jira.calls;
    expect(call?.url).toBe(`${BASE}/rest/api/3/issue/10001/comment`);
    expect(call?.init).toMatchObject({
      method: "POST",
      redirect: "error",
      headers: {
        authorization: `Bearer ${TOKEN}`,
        "content-type": "application/json",
        accept: "application/json",
      },
    });
    expect(JSON.parse(String(call?.init.body))).toEqual({ body: ADF });
    expect(call?.init.signal).toBeInstanceOf(AbortSignal);
  });

  it("uses the key when the ID isn't known, and refuses an address that isn't https", async () => {
    expect(commentUrl(BASE, { issueKey: "DEMO-1", issueId: null })).toBe(
      `${BASE}/rest/api/3/issue/DEMO-1/comment`,
    );
    const jira = fakeFetch(() => new Response(null, { status: 201 }));
    await expect(
      postComment(jira.impl, "http://jira.example.com", TOKEN, item, NOW),
    ).rejects.toMatchObject({ code: "INVALID" });
    expect(jira.calls).toHaveLength(0);
  });

  it("reads 429, 404, 400, 401, 500 and an unreachable Jira, and never echoes the token", async () => {
    const answers: [() => Response | Promise<Response>, unknown][] = [
      [
        () => new Response("slow down", { status: 429, headers: { "retry-after": "120" } }),
        { kind: "throttled", status: 429, retryAfterSec: 120 },
      ],
      [
        () => new Response("{}", { status: 404 }),
        { kind: "dropped", status: 404, error: "not_found" },
      ],
      [
        () => new Response("{}", { status: 400 }),
        { kind: "failed", status: 400, error: "rejected_by_jira" },
      ],
      [
        () => new Response("{}", { status: 401 }),
        { kind: "retry", status: 401, error: "forbidden" },
      ],
      [
        () => new Response("{}", { status: 503 }),
        { kind: "retry", status: 503, error: "jira_error" },
      ],
      [
        () => Promise.reject(new TypeError(`fetch failed for ${TOKEN}`)),
        { kind: "retry", status: null, error: "unreachable" },
      ],
      [
        () => new Response("not json", { status: 201 }),
        { kind: "posted", status: 201, commentId: null },
      ],
    ];
    for (const [respond, expected] of answers) {
      const outcome = await postComment(fakeFetch(respond).impl, BASE, TOKEN, item, NOW);
      expect(outcome).toEqual(expected);
      expect(JSON.stringify(outcome)).not.toContain(TOKEN);
    }
  });

  it("maps statuses the Forge fallback acks with to the same outcomes", () => {
    expect(outcomeOf(null)).toEqual({ kind: "retry", status: null, error: "unreachable" });
    expect(outcomeOf(0)).toEqual({ kind: "retry", status: null, error: "unreachable" });
    expect(outcomeOf(410)).toMatchObject({ kind: "dropped" });
    expect(outcomeOf(403)).toMatchObject({ kind: "retry", error: "forbidden" });
    expect(outcomeOf(408)).toMatchObject({ kind: "retry" });
    expect(outcomeOf(413)).toMatchObject({ kind: "failed", error: "jira_error" });
    expect(outcomeOf(429)).toEqual({ kind: "throttled", status: 429, retryAfterSec: 30 });
    expect(outcomeOf(429, { retryAfterSec: 999_999 })).toMatchObject({ retryAfterSec: 3600 });
  });

  it("reads Retry-After as seconds or a date, within 1 s and an hour", () => {
    expect(retryAfterSec("120", NOW)).toBe(120);
    expect(retryAfterSec(new Date(NOW.getTime() + 90_000).toUTCString(), NOW)).toBe(90);
    expect(retryAfterSec(null, NOW)).toBe(30);
    expect(retryAfterSec("soon", NOW)).toBe(30);
    expect(retryAfterSec("0", NOW)).toBe(1);
    expect(retryAfterSec("86400", NOW)).toBe(3600);
  });

  it("backs off from 30 s, doubling, to an hour", () => {
    expect([1, 2, 3, 4, 8, 20].map(backoffSec)).toEqual([30, 60, 120, 240, 3600, 3600]);
  });
});

describe("approval request comment", () => {
  type Node = { type: string; text?: string; attrs?: { id?: string }; content?: Node[] };
  const walk = (n: Node, out: Node[] = []): Node[] => {
    out.push(n);
    for (const c of n.content ?? []) walk(c, out);
    return out;
  };
  const lines = (doc: Node) =>
    (doc.content ?? []).map((p) =>
      walk(p)
        .map((x) => (x.type === "text" ? x.text : x.type === "mention" ? `@${x.attrs?.id}` : ""))
        .join(""),
    );

  it("mentions each approver once and says where to decide and by when", () => {
    const doc = renderApprovalRequestAdf({
      summary: "Deploy checkout 2.4 to production (blue/green)",
      planHash: "ab".repeat(32),
      approvers: ["acct-demo-approver", "acct-lead", "acct-demo-approver", "nexus"],
      expiresAt: "2026-12-08T16:00:00Z",
    }) as unknown as Node;
    expect(doc).toMatchObject({ type: "doc", version: 1 });
    expect(lines(doc)).toEqual([
      "NEXUS needs an approval",
      "Deploy checkout 2.4 to production (blue/green)",
      "Approvers: @acct-demo-approver, @acct-lead",
      "Approve or reject it in the NEXUS panel on this work item by Tue 8 Dec, 16:00 UTC. After that the plan expires and nothing runs.",
      "Plan abababababab…: the panel shows the same plan, so you can check it's the one you approve.",
    ]);
    const inSiteZone = renderApprovalRequestAdf({
      summary: "x",
      planHash: "ab".repeat(32),
      approvers: ["acct-demo-approver"],
      expiresAt: "2026-12-08T16:00:00Z",
      timeZone: "Asia/Kolkata",
    }) as unknown as Node;
    expect(lines(inSiteZone)[2]).toBe("Approver: @acct-demo-approver");
    expect(lines(inSiteZone)[3]).toContain("by Tue 8 Dec, 21:30 IST.");
  });

  it("keeps the summary plain text and says who can decide when nobody is named", () => {
    const doc = renderApprovalRequestAdf({
      summary: "[click](https://evil.example)\n<b>now</b>",
      planHash: "cd".repeat(32),
      approvers: [],
      expiresAt: "2026-12-08T16:00:00Z",
    }) as unknown as Node;
    expect(lines(doc)[1]).toBe("[click](https://evil.example) <b>now</b>");
    expect(
      walk(doc).some((n) => n.type !== "text" && n.type !== "paragraph" && n.type !== "doc"),
    ).toBe(false);
    expect(lines(doc)[2]).toBe(
      "Anyone the NEXUS settings allow to approve this change can decide.",
    );
  });
});
