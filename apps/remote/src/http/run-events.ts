// POST /internal/v1/run-events (C8 webhook): fleet → cloud, one RunEvent per call. The raw body's
// HMAC is checked (timestamp bound, 300 s skew) before anything is parsed; then the event is stored,
// deduped by (runId, seq) and queued for the orchestrator, and the fleet gets a 2xx.
import { NexusError, parse, RunEvent } from "@nexus/contracts";
import { verifyHmacSignature } from "@nexus/contracts/crypto";
import type { FastifyInstance } from "fastify";
import type { Orchestrator } from "../orchestrator/types.js";
import { header } from "./server.js";

export interface RunEventsDeps {
  /** RUN_EVENTS_HMAC_SECRET; null (stub fleet) refuses every call. */
  secret: string | null;
  orchestrator: Pick<Orchestrator, "ingestRunEvent">;
  clock: () => Date;
}

export const RUN_EVENTS_PATH = "/internal/v1/run-events";

export function registerRunEvents(app: FastifyInstance, deps: RunEventsDeps): void {
  app.register(async (scope) => {
    // Keep the exact bytes: the signature covers the raw body, not a re-serialisation.
    scope.removeAllContentTypeParsers();
    scope.addContentTypeParser(
      "application/json",
      { parseAs: "string", bodyLimit: 512 * 1024 },
      (_req, body, done) => done(null, body),
    );
    scope.post(RUN_EVENTS_PATH, async (req) => {
      const raw = typeof req.body === "string" ? req.body : "";
      const ts = header(req.headers, "x-nexus-timestamp");
      const sig = header(req.headers, "x-nexus-signature");
      const ok =
        deps.secret !== null &&
        ts !== undefined &&
        verifyHmacSignature(deps.secret, ts, raw, sig, deps.clock().getTime());
      if (!ok) throw new NexusError("UNAUTHENTICATED", "The run event signature isn't valid.");
      let body: unknown;
      try {
        body = JSON.parse(raw);
      } catch {
        throw new NexusError("INVALID", "The run event isn't valid JSON.");
      }
      const event = parse(RunEvent, body, "run event");
      const { duplicate } = await deps.orchestrator.ingestRunEvent(event);
      return { ok: true, duplicate };
    });
  });
}
