// How the C2 client reaches the NEXUS cloud. The UI uses @forge/bridge invokeRemote and Forge
// functions use @forge/api invokeRemote; both carry the Forge Invocation Token, so the cloud
// learns the site and the acting account from the token, never from anything this app sends.

export type HttpMethod = "GET" | "POST" | "PUT" | "DELETE";

export interface RemoteRequest {
  method: HttpMethod;
  /** Absolute path on the remote, query string included, e.g. `/panel/v1/issues/DEMO-1`. */
  path: string;
  headers: Record<string, string>;
  /** A JSON-serialisable body, or undefined for none. */
  body?: unknown;
}

export interface RemoteResponse {
  /** HTTP status; 0 when the call never produced one. */
  status: number;
  /** Lower-cased header names. */
  headers: Record<string, string>;
  /** Parsed JSON body, or null. */
  body: unknown;
}

export type Transport = (request: RemoteRequest) => Promise<RemoteResponse>;

/** Thrown by a transport when no HTTP response came back (network, timeout, platform refusal). */
export class TransportError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = "TransportError";
  }
}

/** Flattens header maps whose values may be arrays (the bridge's declared type) into strings. */
export function normalizeHeaders(raw: unknown): Record<string, string> {
  const out: Record<string, string> = {};
  if (!raw || typeof raw !== "object") return out;
  for (const [name, value] of Object.entries(raw as Record<string, unknown>)) {
    if (Array.isArray(value)) out[name.toLowerCase()] = value.map(String).join(",");
    else if (value !== undefined && value !== null) out[name.toLowerCase()] = String(value);
  }
  return out;
}
