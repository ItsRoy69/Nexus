// Default site settings: safe until an admin changes them. Production needs a named approver who
// is not the requester; nothing is auto-approved; plans expire after 24 h; hand-off at 45 min.
import type { SiteSettings } from "@nexus/contracts";
import type { Queryable } from "../db/types.js";
import { getSettingsRow } from "./store.js";

export function defaultSettings(): SiteSettings {
  return {
    version: 0,
    timeZone: "UTC",
    environments: [
      {
        name: "staging",
        aliases: ["stg", "stage"],
        production: false,
        approvers: [],
        requireNamedApprover: false,
        allowSelfApproval: true,
      },
      {
        name: "production",
        aliases: ["prod", "prd", "live"],
        production: true,
        approvers: [],
        requireNamedApprover: true,
        allowSelfApproval: false,
      },
    ],
    regions: [],
    services: [],
    approvalPolicies: [],
    autoApprove: { actionTypes: [], environments: [] },
    ecoMode: "balanced",
    carbonWeight: 0.5,
    goals: [],
    sources: { freezeLabel: "nexus-freeze", runbookLabel: "nexus-runbook", confluenceSpaces: [] },
    transitionStatus: null,
    planTtlSec: 86_400,
    handoffAfterSec: 2_700,
    limits: { runsConcurrent: 2, runsPerHour: 20, queueCap: 10 },
    sandbox: { attached: false, attachedAt: null, lastError: null },
    demo: { projectKey: null, approverAccountId: null },
  };
}

/** The site's stored settings (with their stored version), or the safe defaults at version 0. */
export async function readSettings(q: Queryable, siteId: string): Promise<SiteSettings> {
  const row = await getSettingsRow(q, siteId);
  return row ? { ...row.settings, version: row.version } : defaultSettings();
}
