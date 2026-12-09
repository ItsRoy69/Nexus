// Transport for UI Kit modules: @forge/bridge invokeRemote through the module's endpoint resolver.
// The Forge host attaches the invocation token; the UI never sees or stores it.
import { invokeRemote } from "@forge/bridge";
import { type C2Client, createC2Client } from "../shared/c2-client";
import {
  normalizeHeaders,
  type RemoteResponse,
  type Transport,
  TransportError,
} from "../shared/transport";

/** What the bridge resolves with, success or error: `{status, headers, body}` when a response came. */
export function normalizeRemoteResponse(raw: unknown): RemoteResponse {
  if (!raw || typeof raw !== "object") return { status: 0, headers: {}, body: null };
  const r = raw as { status?: unknown; headers?: unknown; body?: unknown };
  const status =
    typeof r.status === "number" && Number.isInteger(r.status) && r.status >= 100 ? r.status : 0;
  let body: unknown = r.body ?? null;
  if (typeof body === "string" && body.length > 0) {
    try {
      body = JSON.parse(body);
    } catch {
      // Not JSON: keep the text; the client treats it as a body without an ErrorBody.
    }
  }
  return { status, headers: normalizeHeaders(r.headers), body };
}

export type BridgeInvoke = (input: {
  path: string;
  method: "GET" | "POST" | "PUT" | "DELETE";
  headers?: Record<string, string>;
  body?: unknown;
}) => Promise<unknown>;

export function createBridgeTransport(invoke: BridgeInvoke = invokeRemote): Transport {
  return async (request) => {
    let raw: unknown;
    try {
      raw = await invoke({
        path: request.path,
        method: request.method,
        headers: request.headers,
        ...(request.body === undefined ? {} : { body: request.body }),
      });
    } catch (cause) {
      throw new TransportError("The NEXUS service couldn't be reached.", { cause });
    }
    const response = normalizeRemoteResponse(raw);
    if (response.status === 0) throw new TransportError("The NEXUS service sent no response.");
    return response;
  };
}

/** The UI's client: shallow response checks, because the iframe may refuse code generation. */
export function createUiClient(invoke?: BridgeInvoke): C2Client {
  return createC2Client({ transport: createBridgeTransport(invoke) });
}
