// C2: the panel API the Forge UI calls (/panel/v1). The site and the acting account come only from
// the verified token; another site's IDs answer 404 (E12.2). Every response is a contract shape.
import {
  ApprovalRequest,
  check,
  DemoAttachRequest,
  EnrolmentTokenRequest,
  EnvName,
  NexusError,
  OutboxAck,
  parse,
  ServiceName,
  SiteSettings,
  TASK_STATES,
  type TaskState,
  Timestamp,
} from "@nexus/contracts";
import type { FastifyInstance, FastifyRequest } from "fastify";
import type { AuthContext, Authenticator } from "../auth/authenticate.js";
import type { FleetClient } from "../fleet-client/types.js";
import type { TokenLeases } from "../orchestrator/leases.js";
import { ISSUE_KEY_RE } from "../orchestrator/service.js";
import type { Clock, Logger, Orchestrator } from "../orchestrator/types.js";
import { taskSummary } from "../orchestrator/views.js";
import type { JiraWriter, Ledger } from "../ports.js";
import { attachDemo, attachSandbox } from "./sandbox.js";

export interface PanelDeps {
  auth: Authenticator;
  orchestrator: Orchestrator;
  fleet: FleetClient;
  ledger: Ledger;
  jira: JiraWriter;
  leases: TokenLeases;
  /** Posts waiting comments with the request's system token (the engine's drain). */
  drain: (siteId: string) => Promise<void>;
  testMode: boolean;
  demoDir: string;
  clock: Clock;
  log: Logger;
}

export const PANEL = "/panel/v1";
const ID = /^[a-z]{3}_[0-9A-HJKMNP-TV-Z]{26}$/;

type Query = Record<string, string | string[] | undefined>;
const q1 = (q: Query, k: string): string | undefined => {
  const v = q[k];
  return Array.isArray(v) ? v[0] : v;
};

function pageOf(q: Query): { limit: number; cursor: string | null } {
  const raw = q1(q, "limit");
  const limit = raw === undefined ? 50 : Number(raw);
  if (!Number.isInteger(limit) || limit < 1 || limit > 200) {
    throw new NexusError("INVALID", "limit must be a whole number from 1 to 200.");
  }
  const cursor = q1(q, "cursor") ?? null;
  if (cursor !== null && cursor.length > 500)
    throw new NexusError("INVALID", "The cursor is not valid.");
  return { limit, cursor };
}

function idParam(req: FastifyRequest, name: string, prefix: string): string {
  const v = (req.params as Record<string, string>)[name] ?? "";
  // A malformed or foreign ID is simply not found (E12.2).
  if (!ID.test(v) || !v.startsWith(`${prefix}_`)) throw new NexusError("NOT_FOUND", "Not found.");
  return v;
}

const withTimeout = <T>(p: Promise<T>, ms: number): Promise<T | undefined> =>
  Promise.race([p, new Promise<undefined>((r) => setTimeout(() => r(undefined), ms).unref())]);

export function registerPanel(root: FastifyInstance, d: PanelDeps): void {
  root.register(async (app) => routes(app, d));
}

const OUTCOME_FILTER = /^(succeeded|failed|rolled_back|rejected|canceled|expired|noop)$/;
const FILTERS: Record<string, (v: string) => boolean> = {
  projectKey: (v) => /^[A-Z][A-Z0-9_]{0,9}$/.test(v),
  service: (v) => check(ServiceName, v),
  environment: (v) => check(EnvName, v),
  outcome: (v) => OUTCOME_FILTER.test(v),
  // UTC ISO timestamps: from is inclusive, to is exclusive (applied by the ledger).
  from: (v) => check(Timestamp, v) && !Number.isNaN(Date.parse(v)),
  to: (v) => check(Timestamp, v) && !Number.isNaN(Date.parse(v)),
};

function routes(app: FastifyInstance, d: PanelDeps): void {
  // Every panel call is authenticated first, before its body or parameters are read: a missing or
  // wrongly signed token is 401 whatever else is wrong with the request.
  const authOf = new WeakMap<FastifyRequest, AuthContext>();
  app.addHook("onRequest", async (req) => {
    authOf.set(req, await d.auth.authenticate(req.headers));
  });
  const auth = async (req: FastifyRequest): Promise<AuthContext> => {
    const a = authOf.get(req);
    if (!a) throw new NexusError("UNAUTHENTICATED", "A bearer token is required");
    return a;
  };

  /** Lends the request's system token to the site's work (comments) while it is open. */
  async function lent<T>(a: AuthContext, fn: () => Promise<T>): Promise<T> {
    const lease = d.leases.open(a.siteId, null, a.tokens);
    try {
      const [out] = await Promise.all([fn(), withTimeout(d.drain(a.siteId), 2_000)]);
      return out;
    } finally {
      lease.close();
    }
  }

  async function requireAdmin(a: AuthContext): Promise<string> {
    const actor = await a.requireActor();
    if (!(await a.isAdmin())) throw new NexusError("FORBIDDEN", "Only a Jira admin can do this.");
    return actor.accountId;
  }

  app.get(`${PANEL}/issues/:issueKey`, async (req) => {
    const { issueKey } = req.params as { issueKey: string };
    if (!ISSUE_KEY_RE.test(issueKey))
      throw new NexusError("INVALID", "That work item key isn't valid.");
    const a = await auth(req);
    const actor = await a.actor();
    const admin = actor ? await a.isAdmin().catch(() => false) : false;
    const state = await lent(a, () => d.orchestrator.issueState(a.siteId, issueKey, actor, admin));
    if (!state) throw new NexusError("NOT_FOUND", "NEXUS hasn't worked on this work item.");
    return state;
  });

  app.post(`${PANEL}/approvals`, async (req) => {
    const a = await auth(req);
    const body = parse(ApprovalRequest, req.body, "approval");
    const actor = await a.requireActor();
    return lent(a, () => d.orchestrator.decide(a.siteId, actor, body, "panel"));
  });

  app.post(`${PANEL}/runs/:runId/start-now`, async (req) => {
    const runId = idParam(req, "runId", "run");
    const a = await auth(req);
    const actor = await a.requireActor();
    const admin = await a.isAdmin().catch(() => false);
    const task = await d.orchestrator.startNow(a.siteId, runId, actor, admin);
    const state = task.issueKey
      ? await d.orchestrator.issueState(a.siteId, task.issueKey, actor, admin)
      : null;
    if (!state) throw new NexusError("NOT_FOUND", "Not found.");
    return state;
  });

  app.post(`${PANEL}/tasks/:taskId/cancel`, async (req) => {
    const taskId = idParam(req, "taskId", "tsk");
    const a = await auth(req);
    // The body is optional and may only carry a reason (decoded strictly, like every body).
    const raw: unknown = req.body ?? {};
    if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
      throw new NexusError("INVALID", "The body must be an object.");
    }
    if (Object.keys(raw).some((k) => k !== "reason")) {
      throw new NexusError("INVALID", "The body may only carry a reason.");
    }
    const body = raw as { reason?: unknown };
    if (
      body.reason !== undefined &&
      (typeof body.reason !== "string" || body.reason.length > 500)
    ) {
      throw new NexusError("INVALID", "reason must be text of at most 500 characters.");
    }
    const actor = await a.requireActor();
    const admin = await a.isAdmin().catch(() => false);
    const snap = await d.orchestrator.cancel(a.siteId, taskId, actor, body.reason ?? null, admin);
    return taskSummary(snap.task, snap.plan);
  });

  app.get(`${PANEL}/tasks`, async (req) => {
    const a = await auth(req);
    const q = req.query as Query;
    const state = q1(q, "state");
    if (state !== undefined && !TASK_STATES.includes(state as TaskState)) {
      throw new NexusError("INVALID", "state isn't a task state.");
    }
    const issueKey = q1(q, "issueKey");
    if (issueKey !== undefined && !ISSUE_KEY_RE.test(issueKey)) {
      throw new NexusError("INVALID", "That work item key isn't valid.");
    }
    return d.orchestrator.listTasks(
      a.siteId,
      { ...(state ? { state: state as TaskState } : {}), ...(issueKey ? { issueKey } : {}) },
      pageOf(q),
    );
  });

  app.get(`${PANEL}/settings`, async (req) => {
    const a = await auth(req);
    return d.orchestrator.getSettings(a.siteId);
  });

  app.put(`${PANEL}/settings`, async (req) => {
    const a = await auth(req);
    const by = await requireAdmin(a);
    const settings = parse(SiteSettings, req.body, "settings");
    return d.orchestrator.putSettings(a.siteId, settings, by);
  });

  app.get(`${PANEL}/nodes`, async (req) => {
    const a = await auth(req);
    return { items: await d.fleet.getNodes(a.siteId) };
  });

  app.post(`${PANEL}/nodes/enrolment-tokens`, async (req) => {
    const a = await auth(req);
    await requireAdmin(a);
    const body = parse(EnrolmentTokenRequest, req.body, "enrolment token request");
    return d.fleet.createEnrolmentToken(a.siteId, body);
  });

  const sandboxDeps = () => ({
    orchestrator: d.orchestrator,
    fleet: d.fleet,
    demoDir: d.demoDir,
    clock: d.clock,
    log: d.log,
  });

  app.post(`${PANEL}/sandbox/attach`, async (req) => {
    const a = await auth(req);
    const actor = await a.requireActor();
    const { settings, nodes, error } = await attachSandbox(
      sandboxDeps(),
      a.siteId,
      actor.accountId,
    );
    if (error) throw error;
    return { settings, nodes };
  });

  app.post(`${PANEL}/demo/attach`, async (req) => {
    const a = await auth(req);
    const by = await requireAdmin(a);
    const body = parse(DemoAttachRequest, req.body, "demo attach request");
    return attachDemo(sandboxDeps(), a.siteId, body, by);
  });

  app.get(`${PANEL}/receipts/:receiptId`, async (req) => {
    const receiptId = idParam(req, "receiptId", "rcp");
    const a = await auth(req);
    const r = await d.ledger.getReceipt(a.siteId, receiptId);
    if (!r || r.siteId !== a.siteId) throw new NexusError("NOT_FOUND", "Not found.");
    return r;
  });

  app.get(`${PANEL}/deployments`, async (req) => {
    const a = await auth(req);
    const q = req.query as Query;
    const filter: Record<string, string> = {};
    for (const [k, valid] of Object.entries(FILTERS)) {
      const v = q1(q, k);
      if (v === undefined || v === "") continue;
      if (v.length > 100 || !valid(v)) throw new NexusError("INVALID", `${k} isn't valid.`);
      filter[k] = v;
    }
    if (filter.from && filter.to && Date.parse(filter.from) >= Date.parse(filter.to)) {
      throw new NexusError("INVALID", "from must be before to.");
    }
    return d.ledger.listDeployments(a.siteId, filter, pageOf(q));
  });

  app.get(`${PANEL}/rollup`, async (req) => {
    const a = await auth(req);
    const q = req.query as Query;
    const projectKey = q1(q, "projectKey");
    if (!projectKey || !/^[A-Z][A-Z0-9_]{0,9}$/.test(projectKey)) {
      throw new NexusError("INVALID", "projectKey is required.");
    }
    return d.ledger.rollup(a.siteId, projectKey, q1(q, "fixVersion") ?? null);
  });

  app.get(`${PANEL}/feed`, async (req) => {
    const a = await auth(req);
    return d.ledger.feed(a.siteId, pageOf(req.query as Query));
  });

  app.get(`${PANEL}/ledger/verify`, async (req) => {
    const a = await auth(req);
    return d.ledger.verifyChain(a.siteId);
  });

  app.get(`${PANEL}/outbox`, async (req) => {
    const a = await auth(req);
    const raw = q1(req.query as Query, "limit");
    const limit = raw === undefined ? 20 : Number(raw);
    if (!Number.isInteger(limit) || limit < 1 || limit > 50) {
      throw new NexusError("INVALID", "limit must be a whole number from 1 to 50.");
    }
    return { items: await d.jira.pending(a.siteId, limit) };
  });

  app.post(`${PANEL}/outbox/ack`, async (req, reply) => {
    const a = await auth(req);
    const body = parse(OutboxAck, req.body, "outbox ack");
    await d.jira.ack(a.siteId, body);
    return reply.status(204).send();
  });

  // Test mode only: what the local Jira sink would have posted (for the harness). Outside test
  // mode the route doesn't exist.
  if (!d.testMode) return;
  app.get(`${PANEL}/test/comments`, async (req) => {
    const a = await auth(req);
    const issueKey = q1(req.query as Query, "issueKey");
    if (!issueKey || !ISSUE_KEY_RE.test(issueKey)) {
      throw new NexusError("INVALID", "issueKey is required.");
    }
    return { items: await d.jira.localComments(a.siteId, issueKey) };
  });
}
