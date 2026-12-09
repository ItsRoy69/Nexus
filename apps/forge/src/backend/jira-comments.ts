// Posts an outbox item to Jira as the app (POST /rest/api/3/issue/{idOrKey}/comment). The body is
// the cloud's Atlassian Document Format, passed through as data; it is never logged.
import api, { route } from "@forge/api";
import type { OutboxItem } from "@nexus/contracts";
import type { CommentPoster, PostResult } from "./outbox";

/** The part of a Jira response the poster reads. */
export interface JiraResponse {
  status: number;
  headers: { get(name: string): string | null };
  json(): Promise<unknown>;
}

export type RequestJiraAsApp = (
  issueIdOrKey: string,
  init: { method: "POST"; headers: Record<string, string>; body: string },
) => Promise<JiraResponse>;

const ISSUE_ID = /^[0-9]{1,18}$/;
const ISSUE_KEY = /^[A-Z][A-Z0-9_]{0,9}-[0-9]{1,9}$/;

/** The issue ID when the cloud has it (stable across moves), else the key. */
export function issueRef(item: OutboxItem): string | null {
  if (item.issueId && ISSUE_ID.test(item.issueId)) return item.issueId;
  if (ISSUE_KEY.test(item.issueKey)) return item.issueKey;
  return null;
}

export function commentRequestBody(item: OutboxItem): string {
  return JSON.stringify({
    body: item.body,
    // Marks the comment as NEXUS's, so a later check can find it by dedupe key.
    properties: [{ key: "nexus", value: { dedupeKey: item.dedupeKey, kind: item.kind } }],
  });
}

function retryAfter(headers: JiraResponse["headers"]): number | null {
  const raw = headers.get("retry-after");
  if (!raw) return null;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? Math.ceil(n) : null;
}

const defaultRequest: RequestJiraAsApp = (issueIdOrKey, init) =>
  api.asApp().requestJira(route`/rest/api/3/issue/${issueIdOrKey}/comment`, init);

export function createCommentPoster(request: RequestJiraAsApp = defaultRequest): CommentPoster {
  return async (item): Promise<PostResult> => {
    const ref = issueRef(item);
    if (!ref) return { status: 404, commentId: null, retryAfterSec: null };
    const res = await request(ref, {
      method: "POST",
      headers: { accept: "application/json", "content-type": "application/json" },
      body: commentRequestBody(item),
    });
    let commentId: string | null = null;
    if (res.status >= 200 && res.status < 300) {
      try {
        const body = (await res.json()) as { id?: unknown };
        commentId = typeof body.id === "string" ? body.id : null;
      } catch {
        commentId = null;
      }
    }
    return {
      status: res.status,
      commentId,
      retryAfterSec: res.status === 429 ? retryAfter(res.headers) : null,
    };
  };
}
