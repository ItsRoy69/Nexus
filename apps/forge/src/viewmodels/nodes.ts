// Infrastructure tab: node health rows and the enrolment-token form. The token itself is shown once
// and never stored, logged or put in a URL by this app.
import type {
  EnrolmentTokenRequest,
  EnrolmentTokenResponse,
  NodeInfo,
  RegionSettings,
} from "@nexus/contracts";
import { DASH, formatDateTime, formatRelative, plural, type TimeOptions } from "./format";
import { type Label, nodeStatusLabel } from "./labels";

export interface NodeRow {
  nodeId: string;
  name: string;
  kind: string;
  status: Label;
  lastHeartbeat: string;
  lastHeartbeatFull: string;
  load: string;
  region: string;
  zone: string;
  environments: string;
  agentVersion: string;
  services: string;
}

export function nodeRow(node: NodeInfo, opts: TimeOptions & { nowMs: number }): NodeRow {
  const active = node.services.filter((s) => s.active).map((s) => `${s.service} ${s.version}`);
  return {
    nodeId: node.nodeId,
    name: node.name,
    kind: node.kind === "sandbox" ? "Shared sandbox (development)" : "Enrolled",
    status: nodeStatusLabel(node.status),
    lastHeartbeat: node.lastHeartbeatAt
      ? formatRelative(node.lastHeartbeatAt, opts.nowMs)
      : "Never",
    lastHeartbeatFull: formatDateTime(node.lastHeartbeatAt, opts),
    load: `${Number.isFinite(node.load1) ? node.load1.toFixed(2) : DASH} (${node.running} running)`,
    region: node.region,
    zone: node.gridZone,
    environments: node.environments.join(", ") || DASH,
    agentVersion: node.agentVersion || DASH,
    services: active.join(", ") || "None",
  };
}

export interface FleetSummary {
  text: string;
  online: number;
  total: number;
}

export function fleetSummary(nodes: readonly NodeInfo[]): FleetSummary {
  const online = nodes.filter((n) => n.status === "online").length;
  const sandbox = nodes.filter((n) => n.kind === "sandbox").length;
  const parts = [`${online} of ${plural(nodes.length, "node")} online`];
  if (sandbox > 0) parts.push(`${sandbox} from the shared sandbox`);
  return { text: parts.join(", "), online, total: nodes.length };
}

export interface EnrolmentDraft {
  name: string;
  region: string;
  gridZone: string;
  environments: string[];
  ttlHours: number;
}

export const TTL_HOURS: readonly number[] = [1, 4, 8, 24];

export function newEnrolmentDraft(regions: readonly RegionSettings[]): EnrolmentDraft {
  const first = regions[0];
  return {
    name: "",
    region: first?.name ?? "",
    gridZone: first?.gridZone ?? "",
    environments: [],
    ttlHours: 1,
  };
}

/** Picking a region fills in its grid zone from settings. */
export function pickRegion(
  draft: EnrolmentDraft,
  region: string,
  regions: readonly RegionSettings[],
): EnrolmentDraft {
  const r = regions.find((x) => x.name === region);
  return { ...draft, region, gridZone: r?.gridZone ?? draft.gridZone };
}

const NODE_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,62}$/;
const ENV_NAME = /^[a-z][a-z0-9-]{1,31}$/;

export interface EnrolmentResult {
  request: EnrolmentTokenRequest | null;
  problems: string[];
}

export function buildEnrolmentRequest(draft: EnrolmentDraft): EnrolmentResult {
  const problems: string[] = [];
  const name = draft.name.trim();
  if (name && !NODE_NAME.test(name)) {
    problems.push("A node name uses letters, digits, dots, dashes or underscores (up to 63).");
  }
  if (!draft.region.trim()) problems.push("Pick the region the server is in.");
  if (!draft.gridZone.trim()) problems.push("Give the grid zone, like DE or IN-SO.");
  if (draft.environments.length === 0) problems.push("Pick the environment this server runs.");
  if (draft.environments.length > 1) {
    // D28: a node serves one environment; the fleet refuses more.
    problems.push("A server runs one environment. Enrol one server per environment.");
  }
  if (draft.environments.some((e) => !ENV_NAME.test(e))) {
    problems.push("Environment names use lowercase letters, digits and dashes.");
  }
  if (!TTL_HOURS.includes(draft.ttlHours)) problems.push("Pick how long the token lasts.");
  if (problems.length > 0) return { request: null, problems };
  const request: EnrolmentTokenRequest = {
    ttlSec: draft.ttlHours * 3600,
    region: draft.region.trim(),
    gridZone: draft.gridZone.trim(),
    environments: [...draft.environments],
  };
  if (name) request.name = name;
  return { request, problems };
}

export interface EnrolmentView {
  installCommand: string;
  caFingerprint: string;
  fleetUrl: string;
  expires: string;
  warning: string;
}

export function enrolmentView(res: EnrolmentTokenResponse, opts: TimeOptions): EnrolmentView {
  return {
    installCommand: res.installCommand,
    caFingerprint: res.caFingerprint,
    fleetUrl: res.fleetUrl,
    expires: formatDateTime(res.expiresAt, opts),
    warning:
      "Copy the command now. It holds a one-time token that NEXUS won't show again, so treat it like a password.",
  };
}
