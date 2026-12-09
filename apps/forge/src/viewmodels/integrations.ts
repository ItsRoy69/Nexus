// Integrations tab: what is connected and which local implementations are in use. Built only from
// what the cloud actually answered; anything this page can't observe says so instead of guessing.
import type { NodeInfo, Receipt, SiteSettings } from "@nexus/contracts";
import { isPanelApiError } from "../shared/errors";
import { formatDateTime, type TimeOptions } from "./format";
import type { Appearance } from "./labels";
import { fleetSummary } from "./nodes";
import { isLocalEngine } from "./receipt";

export interface IntegrationRow {
  key: string;
  name: string;
  status: { text: string; appearance: Appearance };
  detail: string;
}

export interface IntegrationInputs {
  /** Settings loaded through the remote: proof the NEXUS service answered this site. */
  settings: SiteSettings | null;
  settingsError: unknown;
  nodes: NodeInfo[] | null;
  nodesError: unknown;
  /** The newest receipt, to read which engines produced it; null when there are none yet. */
  latestReceipt: Receipt | null;
  latestReceiptError: unknown;
}

const ok = (text: string) => ({ text, appearance: "success" as const });
const off = (text: string) => ({ text, appearance: "default" as const });
const bad = (text: string) => ({ text, appearance: "removed" as const });
const local = (text: string) => ({ text, appearance: "new" as const });

export function integrationRows(input: IntegrationInputs, opts: TimeOptions): IntegrationRow[] {
  const rows: IntegrationRow[] = [];
  const s = input.settings;

  const settingsErr = isPanelApiError(input.settingsError) ? input.settingsError : null;
  const answeredWithError = !s && settingsErr !== null && settingsErr.status > 0;
  rows.push({
    key: "remote",
    name: "NEXUS service (Forge Remote)",
    status: s ? ok("Answering") : bad(answeredWithError ? "Error" : "Not answering"),
    detail: s
      ? "Settings for this site loaded through Forge Remote."
      : answeredWithError
        ? `The NEXUS service answered ${settingsErr.status} (${settingsErr.code}).`
        : "The NEXUS service can't be reached from this page.",
  });

  rows.push({
    key: "agent",
    name: "Rovo agent (A2A)",
    status: off("Declared"),
    detail:
      "Declared in this app's manifest. Jira calls the NEXUS service directly, so this page can't see agent traffic.",
  });

  if (input.nodes) {
    const summary = fleetSummary(input.nodes);
    rows.push({
      key: "fleet",
      name: "Fleet",
      status: summary.online > 0 ? ok("Answering") : off("No nodes online"),
      detail: summary.text,
    });
  } else {
    const status = isPanelApiError(input.nodesError) ? input.nodesError.status : 0;
    rows.push({
      key: "fleet",
      name: "Fleet",
      status: bad(status === 502 ? "Down" : "Unknown"),
      detail:
        status === 502
          ? "The fleet isn't answering the NEXUS service."
          : "The node list couldn't be loaded.",
    });
  }

  if (s) {
    rows.push({
      key: "sandbox",
      name: "Shared sandbox",
      status: s.sandbox.attached
        ? local("Attached (development)")
        : s.sandbox.lastError
          ? bad("Failed")
          : off("Not attached"),
      detail: s.sandbox.attached
        ? `Attached ${formatDateTime(s.sandbox.attachedAt, opts)}. Sandbox nodes are for trying NEXUS, not for production.`
        : (s.sandbox.lastError ??
          "Attach it from Infrastructure to try NEXUS without your own servers."),
    });
    rows.push({
      key: "demo",
      name: "Demo project",
      status: s.demo.projectKey ? local(`Set up in ${s.demo.projectKey}`) : off("Not set up"),
      detail: s.demo.projectKey
        ? "Demo settings are attached for this project."
        : "Create it from Infrastructure.",
    });
  }

  if (input.latestReceipt) {
    const e = input.latestReceipt.engines;
    const engines = [
      { key: "planner", name: "Planner", value: e.planner },
      { key: "context", name: "Context reader", value: e.context },
      { key: "carbon", name: "Carbon data", value: e.carbon },
    ];
    for (const engine of engines) {
      const isLocal = isLocalEngine(engine.value);
      rows.push({
        key: `engine-${engine.key}`,
        name: engine.name,
        status: isLocal ? local("Local implementation") : ok("In use"),
        detail: `${engine.value}, as recorded on receipt ${input.latestReceipt.auditId}.`,
      });
    }
  } else {
    rows.push({
      key: "engines",
      name: "Planner, context and carbon engines",
      status: off("Unknown"),
      detail: input.latestReceiptError
        ? "The latest receipt couldn't be loaded, so the engines in use aren't known."
        : "No receipts yet. The engines in use show here after the first request.",
    });
  }

  rows.push({
    key: "sync",
    name: "Receipt copy in Forge SQL",
    status: off("Scheduled"),
    detail:
      "The app's scheduled trigger copies new receipts every 5 minutes and posts waiting comments. This page can't show when it last ran.",
  });

  rows.push({
    key: "graph",
    name: "Teamwork Graph connector",
    status: off("Not included"),
    detail:
      "This version of the app has no Teamwork Graph connector, so nothing is sent to Teamwork Graph. When it ships it sends nothing until an admin turns it on in Atlassian Administration.",
  });

  return rows;
}
