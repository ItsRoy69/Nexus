// The C8 HTTP client: bearer FLEET_SERVICE_TOKEN, a timeout on every call, bounded retries only
// for idempotent calls, and every response checked against the contracts before use.
import {
  type CancelRunRequest,
  type CloseRunRequest,
  type CreateRunRequest,
  check,
  type DispatchRequest,
  DispatchResponse,
  type EnrolmentTokenRequest,
  EnrolmentTokenResponse,
  ErrorBody,
  type ExpandRequest,
  ExpandResponse,
  NexusError,
  NodeInfo,
  Run,
  type SandboxRequest,
} from "@nexus/contracts";
import { type TSchema, Type } from "@sinclair/typebox";
import type { FleetClient } from "./types.js";

const NodeList = Type.Object({ items: Type.Array(NodeInfo) });
const SandboxResponse = Type.Object({ nodes: Type.Array(NodeInfo) });

export interface HttpFleetOptions {
  baseUrl: string;
  serviceToken: string;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  /** Delays between retries of idempotent calls. */
  retryDelaysMs?: number[];
}

const RETRY_STATUS = new Set([429, 502, 503, 504]);

export function createHttpFleetClient(opts: HttpFleetOptions): FleetClient {
  const doFetch = opts.fetchImpl ?? fetch;
  const base = `${opts.baseUrl.replace(/\/+$/, "")}/fleet/v1`;
  const delays = opts.retryDelaysMs ?? [250, 1000];

  async function call<T>(
    method: "GET" | "POST" | "DELETE",
    path: string,
    body: unknown,
    schema: TSchema | null,
    idempotent: boolean,
    what: string,
  ): Promise<T> {
    const attempts = idempotent ? delays.length + 1 : 1;
    let lastErr: unknown;
    for (let i = 0; i < attempts; i++) {
      if (i > 0) await new Promise((r) => setTimeout(r, delays[i - 1]));
      let res: Response;
      try {
        res = await doFetch(`${base}${path}`, {
          method,
          headers: {
            authorization: `Bearer ${opts.serviceToken}`,
            accept: "application/json",
            ...(body === undefined ? {} : { "content-type": "application/json" }),
          },
          ...(body === undefined ? {} : { body: JSON.stringify(body) }),
          signal: AbortSignal.timeout(opts.timeoutMs ?? 10_000),
        });
      } catch (err) {
        lastErr = new NexusError("UPSTREAM", `The fleet could not be reached (${what})`, {
          retryable: true,
          cause: err,
        });
        continue;
      }
      if (res.status === 204) return undefined as T;
      const text = await res.text();
      let json: unknown = null;
      try {
        json = text.length > 0 ? JSON.parse(text) : null;
      } catch {
        json = null;
      }
      if (!res.ok) {
        const err = check(ErrorBody, json)
          ? new NexusError(json.error.code, json.error.message, {
              retryable: json.error.retryable,
              ...(json.error.details ? { details: json.error.details } : {}),
            })
          : new NexusError("UPSTREAM", `The fleet answered ${res.status} (${what})`, {
              retryable: RETRY_STATUS.has(res.status),
            });
        if (idempotent && RETRY_STATUS.has(res.status)) {
          lastErr = err;
          continue;
        }
        throw err;
      }
      if (schema && !check(schema, json)) {
        throw new NexusError(
          "UPSTREAM",
          `The fleet's ${what} response does not match its contract`,
        );
      }
      return json as T;
    }
    throw lastErr instanceof Error
      ? lastErr
      : new NexusError("UPSTREAM", `Fleet call failed (${what})`);
  }

  const enc = encodeURIComponent;
  return {
    engine: "fleet",
    getNodes: async (siteId) =>
      (
        await call<{ items: NodeInfo[] }>(
          "GET",
          `/nodes?siteId=${enc(siteId)}`,
          undefined,
          NodeList,
          true,
          "nodes",
        )
      ).items,
    expand: async (req: ExpandRequest) =>
      (await call<ExpandResponse>("POST", "/expand", req, ExpandResponse, true, "expand")).steps,
    createRun: (req: CreateRunRequest) => call<Run>("POST", "/runs", req, Run, true, "create run"),
    getRun: (runId) => call<Run>("GET", `/runs/${enc(runId)}`, undefined, Run, true, "run"),
    dispatch: (runId, req: DispatchRequest) =>
      call<DispatchResponse>(
        "POST",
        `/runs/${enc(runId)}/dispatch`,
        req,
        DispatchResponse,
        true,
        "dispatch",
      ),
    startNow: (runId) =>
      call<Run>("POST", `/runs/${enc(runId)}/start-now`, {}, Run, false, "start now"),
    cancel: (runId, req: CancelRunRequest) =>
      call<Run>("POST", `/runs/${enc(runId)}/cancel`, req, Run, true, "cancel"),
    close: (runId, req: CloseRunRequest) =>
      call<Run>("POST", `/runs/${enc(runId)}/close`, req, Run, true, "close"),
    attachSandbox: async (siteId, req: SandboxRequest) =>
      (
        await call<{ nodes: NodeInfo[] }>(
          "POST",
          `/sites/${enc(siteId)}/sandbox`,
          req,
          SandboxResponse,
          true,
          "sandbox",
        )
      ).nodes,
    createEnrolmentToken: (siteId, req: EnrolmentTokenRequest) =>
      call<EnrolmentTokenResponse>(
        "POST",
        `/sites/${enc(siteId)}/enrolment-tokens`,
        req,
        EnrolmentTokenResponse,
        false,
        "enrolment token",
      ),
    deleteSite: async (siteId) => {
      await call<void>("DELETE", `/sites/${enc(siteId)}`, undefined, null, true, "delete site");
    },
  };
}
