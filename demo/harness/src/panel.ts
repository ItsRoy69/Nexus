// The NEXUS issue panel's calls (C2, /panel/v1), made the way the Forge UI makes them, with the
// caller's token. Every method returns the HTTP status and body; scenarios decide what is right.
import type {
  Approval,
  ApprovalRequest,
  ChainVerification,
  ErrorBody,
  IssueState,
  Receipt,
  ReceiptSummary,
  SiteSettings,
  TaskSummary,
} from "@nexus/contracts";

export interface HttpResult<T> {
  status: number;
  body: T | null;
  error: ErrorBody | null;
}

export interface LocalComment {
  dedupeKey: string;
  kind: string;
  body: Record<string, unknown>;
  postedAt: string;
}

export class PanelClient {
  constructor(
    private readonly baseUrl: string,
    private readonly token: string,
    private readonly fetchImpl: typeof fetch = fetch,
  ) {}

  async req<T>(method: string, path: string, body?: unknown): Promise<HttpResult<T>> {
    const res = await this.fetchImpl(`${this.baseUrl}/panel/v1${path}`, {
      method,
      headers: {
        authorization: `Bearer ${this.token}`,
        ...(body === undefined ? {} : { "content-type": "application/json" }),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await res.text();
    let parsed: unknown = null;
    try {
      parsed = text ? JSON.parse(text) : null;
    } catch {
      parsed = null;
    }
    if (res.ok) return { status: res.status, body: parsed as T, error: null };
    return { status: res.status, body: null, error: parsed as ErrorBody | null };
  }

  issue(issueKey: string) {
    return this.req<IssueState>("GET", `/issues/${encodeURIComponent(issueKey)}`);
  }
  approve(request: ApprovalRequest) {
    return this.req<Approval>("POST", "/approvals", request);
  }
  startNow(runId: string) {
    return this.req<IssueState>("POST", `/runs/${encodeURIComponent(runId)}/start-now`);
  }
  cancel(taskId: string, reason?: string) {
    return this.req<TaskSummary>("POST", `/tasks/${encodeURIComponent(taskId)}/cancel`, {
      ...(reason ? { reason } : {}),
    });
  }
  demoAttach(projectKey: string, approverAccountId: string) {
    return this.req<{ settings: SiteSettings; nodes: unknown[] }>("POST", "/demo/attach", {
      projectKey,
      approverAccountId,
    });
  }
  receipt(receiptId: string) {
    return this.req<Receipt>("GET", `/receipts/${encodeURIComponent(receiptId)}`);
  }
  deployments(query: Record<string, string> = {}) {
    const qs = new URLSearchParams(query).toString();
    return this.req<{ items: ReceiptSummary[]; nextCursor: string | null }>(
      "GET",
      `/deployments${qs ? `?${qs}` : ""}`,
    );
  }
  verifyLedger() {
    return this.req<ChainVerification>("GET", "/ledger/verify");
  }
  /** Test mode only: the comments the local Jira sink recorded instead of posting. */
  localComments(issueKey: string) {
    return this.req<{ items: LocalComment[] }>(
      "GET",
      `/test/comments?issueKey=${encodeURIComponent(issueKey)}`,
    );
  }
}
