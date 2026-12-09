// C3: Forge lifecycle events. Install and upgrade record the site and its safe default settings;
// uninstall removes the site's data from every module and from the fleet.
import { LifecycleEvent, NexusError, parse } from "@nexus/contracts";
import type { FastifyInstance, FastifyRequest } from "fastify";
import type { AuthContext, Authenticator } from "../auth/authenticate.js";
import type { FleetClient } from "../fleet-client/types.js";
import type { Logger, Orchestrator } from "../orchestrator/types.js";
import type { JiraWriter, Ledger } from "../ports.js";

export interface LifecycleDeps {
  auth: Authenticator;
  orchestrator: Pick<Orchestrator, "deleteSite" | "recordLifecycle">;
  ledger: Pick<Ledger, "deleteSite">;
  jira: Pick<JiraWriter, "deleteSite">;
  fleet: Pick<FleetClient, "deleteSite">;
  /** Best-effort sandbox attach after install (labelled stub nodes with STUB_FLEET=1). */
  afterInstall?: (siteId: string) => Promise<void>;
  log: Logger;
}

export const LIFECYCLE_PATH = "/forge/v1/lifecycle";

export function registerLifecycle(root: FastifyInstance, d: LifecycleDeps): void {
  root.register(async (app) => routes(app, d));
}

function routes(app: FastifyInstance, d: LifecycleDeps): void {
  // Authenticated before the body is read; the site comes only from the verified token.
  const authOf = new WeakMap<FastifyRequest, AuthContext>();
  app.addHook("onRequest", async (req) => {
    authOf.set(req, await d.auth.authenticate(req.headers));
  });
  app.post(LIFECYCLE_PATH, async (req, reply) => {
    const auth = authOf.get(req);
    if (!auth) throw new NexusError("UNAUTHENTICATED", "A bearer token is required");
    const { event } = parse(LifecycleEvent, req.body, "lifecycle event");
    const siteId = auth.siteId;
    if (event === "uninstalling") {
      try {
        await d.fleet.deleteSite(siteId);
      } catch {
        d.log.warn({ siteId }, "fleet site delete failed; its nodes and runs need a manual check");
      }
      await d.ledger.deleteSite(siteId);
      await d.jira.deleteSite(siteId);
      await d.orchestrator.deleteSite(siteId);
      d.log.info({ siteId }, "site removed");
      return reply.status(204).send();
    }
    await d.orchestrator.recordLifecycle(siteId, event);
    if (d.afterInstall) {
      await d
        .afterInstall(siteId)
        .catch(() =>
          d.log.warn({ siteId }, "sandbox attach after install failed; the admin page can retry"),
        );
    }
    return reply.status(204).send();
  });
}
