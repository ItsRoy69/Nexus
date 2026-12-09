// The shared sandbox and the demo pack (C2 /sandbox/attach and /demo/attach, C13). Both are safe to
// repeat. The demo pack's settings are validated as SiteSettings before anything is stored.
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import {
  CatalogEntry,
  type DemoAttachRequest,
  isNexusError,
  NexusError,
  type NodeInfo,
  parse,
  SiteSettings,
} from "@nexus/contracts";
import { Type } from "@sinclair/typebox";
import type { FleetClient } from "../fleet-client/types.js";
import { serviceSpec } from "../orchestrator/engine.js";
import type { Clock, Logger, Orchestrator } from "../orchestrator/types.js";

export interface SandboxDeps {
  orchestrator: Pick<Orchestrator, "getSettings" | "putSettings">;
  fleet: FleetClient;
  demoDir: string;
  clock: Clock;
  log: Logger;
}

export interface BaselineEntry {
  service: string;
  version: string;
  environment: string;
}

const Catalog = Type.Array(CatalogEntry);
const BaselineList = Type.Array(
  Type.Object({ service: Type.String(), version: Type.String(), environment: Type.String() }),
);

/** The first catalog version of every service in every environment it serves (not suites). */
export function defaultBaseline(services: readonly CatalogEntry[]): BaselineEntry[] {
  const out: BaselineEntry[] = [];
  for (const s of services) {
    const first = s.versions[0];
    if (s.kind !== "service" || !first) continue;
    for (const environment of s.environments)
      out.push({ service: s.name, version: first.version, environment });
  }
  return out;
}

/** Replaces the literal "{{approver}}" wherever it appears as a whole string value. */
export function substituteApprover(value: unknown, approver: string): unknown {
  if (value === "{{approver}}") return approver;
  if (Array.isArray(value)) return value.map((v) => substituteApprover(v, approver));
  if (typeof value === "object" && value !== null) {
    return Object.fromEntries(
      Object.entries(value).map(([k, v]) => [k, substituteApprover(v, approver)]),
    );
  }
  return value;
}

async function readJson(path: string, what: string): Promise<unknown> {
  try {
    return JSON.parse(await readFile(path, "utf8"));
  } catch {
    throw new NexusError("UNAVAILABLE", `The ${what} isn't available on this server.`);
  }
}

/** Saves settings over whatever version is stored now (one retry on a concurrent change). */
async function saveOver(
  d: SandboxDeps,
  siteId: string,
  change: (s: SiteSettings) => SiteSettings,
  by: string,
): Promise<SiteSettings> {
  for (let i = 0; ; i++) {
    const current = await d.orchestrator.getSettings(siteId);
    try {
      return await d.orchestrator.putSettings(
        siteId,
        { ...change(current), version: current.version },
        by,
      );
    } catch (err) {
      if (i > 0 || !isNexusError(err) || err.code !== "CONFLICT") throw err;
    }
  }
}

/** Attaches the shared sandbox nodes with a baseline; a failure is kept in settings.sandbox. */
export async function attachSandbox(
  d: SandboxDeps,
  siteId: string,
  by: string,
  baseline?: BaselineEntry[],
): Promise<{ settings: SiteSettings; nodes: NodeInfo[]; error: NexusError | null }> {
  const settings = await d.orchestrator.getSettings(siteId);
  let nodes: NodeInfo[] = [];
  let error: NexusError | null = null;
  try {
    nodes = await d.fleet.attachSandbox(siteId, {
      baseline: baseline ?? defaultBaseline(settings.services),
      services: settings.services.map((e) => serviceSpec(e, [], siteId, null)),
    });
  } catch (err) {
    error = isNexusError(err)
      ? err
      : new NexusError("UPSTREAM", "The fleet didn't answer.", { retryable: true });
    d.log.warn({ siteId, code: error.code }, "sandbox attach failed");
  }
  const at = d.clock().toISOString();
  const saved = await saveOver(
    d,
    siteId,
    (s) => ({
      ...s,
      sandbox: error
        ? { ...s.sandbox, lastError: error.message }
        : { attached: true, attachedAt: at, lastError: null },
    }),
    by,
  );
  return { settings: saved, nodes, error };
}

/** C13: the demo pack's settings with the demo approver, the demo catalog and the sandbox. */
export async function attachDemo(
  d: SandboxDeps,
  siteId: string,
  req: DemoAttachRequest,
  by: string,
): Promise<{ settings: SiteSettings; nodes: NodeInfo[] }> {
  const pack = (await readJson(join(d.demoDir, "pack.json"), "demo pack")) as {
    settings?: unknown;
    baseline?: unknown;
  };
  const catalog = parse(
    Catalog,
    await readJson(join(d.demoDir, "services", "catalog.json"), "demo catalog"),
    "demo catalog",
  );
  const baseline =
    pack.baseline === undefined ? undefined : parse(BaselineList, pack.baseline, "demo baseline");
  const base = substituteApprover(pack.settings, req.approverAccountId);
  if (typeof base !== "object" || base === null) {
    throw new NexusError("UNAVAILABLE", "The demo pack has no settings.");
  }
  await saveOver(
    d,
    siteId,
    (current) =>
      parse(
        SiteSettings,
        {
          ...(base as Record<string, unknown>),
          services: catalog,
          demo: { projectKey: req.projectKey, approverAccountId: req.approverAccountId },
          sandbox: current.sandbox,
          version: current.version,
        },
        "demo settings",
      ),
    by,
  );
  const { settings, nodes } = await attachSandbox(d, siteId, by, baseline);
  return { settings, nodes };
}
