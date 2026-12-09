// Typed client for the C2 panel API (`/panel/v1`, packages/contracts/README.md) and the C3
// lifecycle call. The UI only asks; the cloud authorises every call from the verified Forge token,
// so nothing here decides who may approve, run or change anything.
import {
  Approval,
  type ApprovalRequest,
  ChainVerification,
  type DemoAttachRequest,
  type EnrolmentTokenRequest,
  EnrolmentTokenResponse,
  IssueState,
  type LifecycleEvent,
  NodeInfo,
  type OutboxAck,
  OutboxItem,
  type Outcome,
  type PageOf,
  Receipt,
  ReceiptSummary,
  Rollup,
  SiteSettings,
  type TaskState,
  TaskSummary,
} from "@nexus/contracts";
import { errorFromResponse, PanelApiError } from "./errors";
import { newRequestId } from "./ids";
import { buildQuery, idSegment, issueKeySegment, pageLimit } from "./query";
import type { HttpMethod, RemoteResponse, Transport } from "./transport";
import { type ResponseValidator, type SchemaLike, shallowCheck } from "./validate";

export const PANEL_BASE = "/panel/v1";
export const LIFECYCLE_PATH = "/forge/v1/lifecycle";

export interface DeploymentFilter {
  projectKey?: string;
  service?: string;
  environment?: string;
  outcome?: Outcome;
  /** UTC timestamps: `from` inclusive, `to` exclusive (the start of the day after the range). */
  from?: string;
  to?: string;
  limit?: number;
  cursor?: string | null;
}

export interface TaskFilter {
  state?: TaskState;
  issueKey?: string;
  limit?: number;
  cursor?: string | null;
}

export interface AttachResult {
  settings: SiteSettings;
  nodes: NodeInfo[];
}

export interface C2Client {
  /** null when NEXUS never saw the work item (404). */
  getIssueState(issueKey: string): Promise<IssueState | null>;
  decideApproval(request: ApprovalRequest, idempotencyKey?: string): Promise<Approval>;
  startNow(runId: string): Promise<IssueState>;
  cancelTask(taskId: string, reason?: string): Promise<TaskSummary>;
  listTasks(filter: TaskFilter): Promise<PageOf<TaskSummary>>;
  getSettings(): Promise<SiteSettings>;
  putSettings(settings: SiteSettings): Promise<SiteSettings>;
  listNodes(): Promise<NodeInfo[]>;
  createEnrolmentToken(request: EnrolmentTokenRequest): Promise<EnrolmentTokenResponse>;
  attachSandbox(): Promise<AttachResult>;
  attachDemo(request: DemoAttachRequest): Promise<AttachResult>;
  getReceipt(receiptId: string): Promise<Receipt>;
  listDeployments(filter: DeploymentFilter): Promise<PageOf<ReceiptSummary>>;
  getRollup(projectKey: string, fixVersion?: string | null): Promise<Rollup>;
  getFeed(cursor: string | null, limit?: number): Promise<PageOf<Receipt>>;
  verifyLedger(): Promise<ChainVerification>;
  getOutbox(limit?: number): Promise<OutboxItem[]>;
  ackOutbox(ack: OutboxAck): Promise<void>;
  notifyLifecycle(event: LifecycleEvent["event"]): Promise<void>;
}

export interface C2ClientOptions {
  transport: Transport;
  /** Defaults to the shallow, CSP-safe check; Forge functions pass the contracts' full check. */
  validate?: ResponseValidator;
  newRequestId?: () => string;
}

const pageSchema: SchemaLike = { type: "object", required: ["items", "nextCursor"] };
const itemsSchema: SchemaLike = { type: "object", required: ["items"] };
const attachSchema: SchemaLike = { type: "object", required: ["settings", "nodes"] };

export function createC2Client(options: C2ClientOptions): C2Client {
  const validate = options.validate ?? shallowCheck;
  const requestId = options.newRequestId ?? newRequestId;

  async function call(
    method: HttpMethod,
    path: string,
    body?: unknown,
    extraHeaders?: Record<string, string>,
  ): Promise<RemoteResponse> {
    const headers: Record<string, string> = {
      accept: "application/json",
      "x-request-id": requestId(),
      ...extraHeaders,
    };
    if (body !== undefined) headers["content-type"] = "application/json";
    let response: RemoteResponse;
    try {
      response = await options.transport({ method, path, headers, body });
    } catch (cause) {
      throw new PanelApiError({
        code: "UNAVAILABLE",
        message: "The NEXUS service can't be reached right now.",
        status: 0,
        retryable: true,
        cause,
      });
    }
    if (response.status >= 200 && response.status < 300) return response;
    throw errorFromResponse(response.status, response.body);
  }

  function mismatch(schema: SchemaLike, what: string): PanelApiError {
    return new PanelApiError({
      code: "UPSTREAM",
      message: `The NEXUS service sent a ${what} this app doesn't understand. The app and the service may be on different versions.`,
      status: 200,
      retryable: false,
      details: { schema: typeof schema.title === "string" ? schema.title : what },
    });
  }

  function ensure<T>(schema: SchemaLike, value: unknown, what: string): T {
    if (validate(schema, value)) return value as T;
    throw mismatch(schema, what);
  }

  function ensureItems(value: unknown, what: string): unknown[] {
    const body = ensure<{ items: unknown }>(itemsSchema, value, what);
    if (!Array.isArray(body.items)) throw mismatch(itemsSchema, what);
    return body.items;
  }

  function ensurePage<T>(schema: SchemaLike, value: unknown, what: string): PageOf<T> {
    const page = ensure<{ items: unknown; nextCursor: unknown }>(pageSchema, value, what);
    const items = ensureItems(page, what);
    const next = page.nextCursor;
    if (next !== null && typeof next !== "string") throw mismatch(pageSchema, what);
    return { items: items.map((item) => ensure<T>(schema, item, what)), nextCursor: next };
  }

  const panel = (path: string) => `${PANEL_BASE}${path}`;

  return {
    async getIssueState(issueKey) {
      try {
        const res = await call("GET", panel(`/issues/${issueKeySegment(issueKey)}`));
        return ensure<IssueState>(IssueState, res.body, "work item state");
      } catch (err) {
        if (err instanceof PanelApiError && err.status === 404) return null;
        throw err;
      }
    },

    async decideApproval(request, idempotencyKey) {
      const res = await call("POST", panel("/approvals"), request, {
        "idempotency-key": idempotencyKey ?? requestId(),
      });
      return ensure<Approval>(Approval, res.body, "approval");
    },

    async startNow(runId) {
      const res = await call("POST", panel(`/runs/${idSegment("run", runId)}/start-now`));
      return ensure<IssueState>(IssueState, res.body, "work item state");
    },

    async cancelTask(taskId, reason) {
      const body = reason && reason.trim().length > 0 ? { reason: reason.trim() } : {};
      const res = await call("POST", panel(`/tasks/${idSegment("tsk", taskId)}/cancel`), body);
      return ensure<TaskSummary>(TaskSummary, res.body, "task");
    },

    async listTasks(filter) {
      const query = buildQuery({
        state: filter.state,
        issueKey: filter.issueKey,
        limit: pageLimit(filter.limit),
        cursor: filter.cursor,
      });
      const res = await call("GET", panel(`/tasks${query}`));
      return ensurePage<TaskSummary>(TaskSummary, res.body, "task list");
    },

    async getSettings() {
      const res = await call("GET", panel("/settings"));
      return ensure<SiteSettings>(SiteSettings, res.body, "settings");
    },

    async putSettings(settings) {
      const res = await call("PUT", panel("/settings"), settings);
      return ensure<SiteSettings>(SiteSettings, res.body, "settings");
    },

    async listNodes() {
      const res = await call("GET", panel("/nodes"));
      return ensureItems(res.body, "node list").map((n) => ensure<NodeInfo>(NodeInfo, n, "node"));
    },

    async createEnrolmentToken(request) {
      const res = await call("POST", panel("/nodes/enrolment-tokens"), request, {
        "idempotency-key": requestId(),
      });
      return ensure<EnrolmentTokenResponse>(EnrolmentTokenResponse, res.body, "enrolment token");
    },

    async attachSandbox() {
      const res = await call("POST", panel("/sandbox/attach"), {});
      const body = ensure<AttachResult>(attachSchema, res.body, "sandbox result");
      ensure(SiteSettings, body.settings, "settings");
      return body;
    },

    async attachDemo(request) {
      const res = await call("POST", panel("/demo/attach"), request);
      const body = ensure<AttachResult>(attachSchema, res.body, "demo result");
      ensure(SiteSettings, body.settings, "settings");
      return body;
    },

    async getReceipt(receiptId) {
      const res = await call("GET", panel(`/receipts/${idSegment("rcp", receiptId)}`));
      return ensure<Receipt>(Receipt, res.body, "receipt");
    },

    async listDeployments(filter) {
      const query = buildQuery({
        projectKey: filter.projectKey,
        service: filter.service,
        environment: filter.environment,
        outcome: filter.outcome,
        from: filter.from,
        to: filter.to,
        limit: pageLimit(filter.limit),
        cursor: filter.cursor,
      });
      const res = await call("GET", panel(`/deployments${query}`));
      return ensurePage<ReceiptSummary>(ReceiptSummary, res.body, "deployment list");
    },

    async getRollup(projectKey, fixVersion) {
      const query = buildQuery({ projectKey, fixVersion });
      const res = await call("GET", panel(`/rollup${query}`));
      return ensure<Rollup>(Rollup, res.body, "roll-up");
    },

    async getFeed(cursor, limit) {
      const query = buildQuery({ cursor, limit: pageLimit(limit) });
      const res = await call("GET", panel(`/feed${query}`));
      return ensurePage<Receipt>(Receipt, res.body, "receipt feed");
    },

    async verifyLedger() {
      const res = await call("GET", panel("/ledger/verify"));
      return ensure<ChainVerification>(ChainVerification, res.body, "ledger check");
    },

    async getOutbox(limit = 20) {
      const res = await call("GET", panel(`/outbox${buildQuery({ limit: pageLimit(limit, 20) })}`));
      return ensureItems(res.body, "outbox").map((item) =>
        ensure<OutboxItem>(OutboxItem, item, "outbox item"),
      );
    },

    async ackOutbox(ack) {
      await call("POST", panel("/outbox/ack"), ack);
    },

    async notifyLifecycle(event) {
      const body: LifecycleEvent = { event };
      await call("POST", LIFECYCLE_PATH, body);
    },
  };
}
