// Transport for Forge functions: @forge/api invokeRemote to the `nexus-cloud` remote. Forge adds
// the Forge Invocation Token and the app system token; nothing here reads or logs a token.
import { invokeRemote } from "@forge/api";
import { check } from "@nexus/contracts";
import { type C2Client, createC2Client } from "../shared/c2-client";
import { type Transport, TransportError } from "../shared/transport";
import { type ResponseValidator, withShallowFallback } from "../shared/validate";

/** The `remotes` key in manifest.yml. */
export const REMOTE_KEY = "nexus-cloud";

/** The part of @forge/api's invokeRemote this app uses, so tests can pass a fake. */
export type InvokeRemote = (
  remoteKey: string,
  options: { path: string; method: string; headers: Record<string, string>; body?: string },
) => Promise<{
  status: number;
  headers: { forEach(callback: (value: string, key: string) => void): void };
  text(): Promise<string>;
}>;

export function createFunctionTransport(invoke: InvokeRemote = invokeRemote): Transport {
  return async (request) => {
    let response: Awaited<ReturnType<InvokeRemote>>;
    try {
      response = await invoke(REMOTE_KEY, {
        path: request.path,
        method: request.method,
        headers: request.headers,
        ...(request.body === undefined ? {} : { body: JSON.stringify(request.body) }),
      });
    } catch (cause) {
      throw new TransportError("The NEXUS service couldn't be reached.", { cause });
    }
    const headers: Record<string, string> = {};
    response.headers.forEach((value, key) => {
      headers[key.toLowerCase()] = value;
    });
    const text = await response.text();
    let body: unknown = null;
    if (text.length > 0) {
      try {
        body = JSON.parse(text);
      } catch {
        body = text;
      }
    }
    return { status: response.status, headers, body };
  };
}

/** Functions run on Node, so they check responses against the full contract schemas. */
export const fullCheck: ResponseValidator = withShallowFallback((schema, value) =>
  check(schema as Parameters<typeof check>[0], value),
);

export function createFunctionClient(invoke?: InvokeRemote): C2Client {
  return createC2Client({ transport: createFunctionTransport(invoke), validate: fullCheck });
}
