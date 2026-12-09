// The Fastify server every cloud route hangs off: body limits, request IDs, ErrorBody for every
// failure, and logs with credentials redacted. Routes are registered by their owners.
import { randomUUID } from "node:crypto";
import type { ErrorBody, ErrorCode } from "@nexus/contracts";
import { isNexusError } from "@nexus/contracts";
import Fastify, { type FastifyError, type FastifyInstance } from "fastify";

export interface ServerOptions {
  logLevel: string;
  /** false in tests: no log output at all. */
  logger?: boolean;
  bodyLimit?: number;
}

const REQUEST_ID = /^[A-Za-z0-9._:-]{1,64}$/;

/** Header paths that must never reach a log line. */
export const REDACT_PATHS = [
  "req.headers.authorization",
  'req.headers["x-forge-oauth-system"]',
  'req.headers["x-forge-oauth-user"]',
  'req.headers["x-nexus-signature"]',
  "req.headers.cookie",
];

export function errorBody(code: ErrorCode, message: string, retryable = false): ErrorBody {
  return { error: { code, message, retryable } };
}

export function createServer(opts: ServerOptions): FastifyInstance {
  const app = Fastify({
    logger:
      opts.logger === false
        ? false
        : { level: opts.logLevel, redact: { paths: REDACT_PATHS, censor: "[redacted]" } },
    bodyLimit: opts.bodyLimit ?? 1_048_576,
    requestIdHeader: false,
    genReqId: (req) => {
      const h = req.headers["x-request-id"];
      const v = Array.isArray(h) ? h[0] : h;
      return v && REQUEST_ID.test(v) ? v : randomUUID();
    },
  });

  app.addHook("onSend", async (req, reply) => {
    reply.header("x-request-id", req.id);
  });

  app.setErrorHandler((err: FastifyError, req, reply) => {
    if (isNexusError(err)) {
      if (err.httpStatus >= 500) req.log.warn({ code: err.code }, "request failed upstream");
      return reply.status(err.httpStatus).send(err.toBody());
    }
    const status = typeof err.statusCode === "number" ? err.statusCode : 500;
    if (status === 413) {
      return reply.status(413).send(errorBody("INVALID", "The request body is too large."));
    }
    if (status === 415) {
      return reply.status(415).send(errorBody("INVALID", "That content type isn't supported."));
    }
    if (status >= 400 && status < 500) {
      return reply.status(400).send(errorBody("INVALID", "The request isn't valid."));
    }
    // Only the error's class and code: messages can carry upstream bodies or ticket text.
    req.log.error({ error: err.name, code: err.code ?? null }, "unhandled error");
    return reply
      .status(503)
      .send(errorBody("UNAVAILABLE", "Something went wrong. Try again shortly.", true));
  });

  app.setNotFoundHandler((_req, reply) => {
    reply.status(404).send(errorBody("NOT_FOUND", "Not found."));
  });

  return app;
}

/** GET /healthz (alive) and GET /readyz (database reachable and migrations applied). */
export function registerHealth(
  app: FastifyInstance,
  deps: { ping: () => Promise<void>; ready: () => boolean },
): void {
  app.get("/healthz", async () => ({ ok: true }));
  app.get("/readyz", async (_req, reply) => {
    if (!deps.ready()) {
      return reply.status(503).send(errorBody("UNAVAILABLE", "Starting up.", true));
    }
    try {
      await deps.ping();
      return { ok: true };
    } catch {
      return reply
        .status(503)
        .send(errorBody("UNAVAILABLE", "The database isn't reachable.", true));
    }
  });
}

export function header(
  headers: Record<string, string | string[] | undefined>,
  name: string,
): string | undefined {
  const v = headers[name];
  return Array.isArray(v) ? v[0] : v;
}
