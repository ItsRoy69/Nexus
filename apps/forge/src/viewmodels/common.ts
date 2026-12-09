// Small view helpers shared by every screen: reasons with their sources, safe links, action text.
import type { Action, Reason, SourceRef } from "@nexus/contracts";

export interface ReasonView {
  text: string;
  sourceTitle: string | null;
  /** Only http(s) or site-relative links; anything else (javascript:, data:) is dropped. */
  sourceUrl: string | null;
}

/** Keeps a link only when it can't run script: http(s) URLs or paths on the same site. */
export function safeUrl(url: string | null | undefined): string | null {
  if (!url) return null;
  const trimmed = url.trim();
  if (/^https?:\/\/[^\s]+$/i.test(trimmed)) return trimmed;
  if (/^\/(?!\/)[^\s]*$/.test(trimmed)) return trimmed;
  return null;
}

export function sourceView(
  source: SourceRef | undefined,
): Pick<ReasonView, "sourceTitle" | "sourceUrl"> {
  if (!source) return { sourceTitle: null, sourceUrl: null };
  return { sourceTitle: source.title || null, sourceUrl: safeUrl(source.url) };
}

export function reasonView(reason: Reason): ReasonView {
  return { text: reason.text, ...sourceView(reason.source) };
}

/** One sentence per typed action, e.g. "Deploy checkout 2.3 to staging (canary)". */
export function describeAction(action: Action): string {
  switch (action.type) {
    case "deploy":
      return `Deploy ${action.service} ${action.version} to ${action.environment} (${
        action.strategy === "blue_green" ? "blue-green" : "canary"
      })`;
    case "run_suite":
      return `Run the ${action.suite} ${action.version} suite on ${action.environment}`;
    case "rollback":
      return action.toVersion
        ? `Roll back ${action.service} on ${action.environment} to ${action.toVersion}`
        : `Roll back ${action.service} on ${action.environment} to its last good version`;
    default:
      return "Unknown action";
  }
}

/** The service an action touches (a suite counts as its own service). */
export function actionService(action: Action): string {
  return action.type === "run_suite" ? action.suite : action.service;
}

export function actionVersion(action: Action): string | null {
  switch (action.type) {
    case "deploy":
    case "run_suite":
      return action.version;
    case "rollback":
      return action.toVersion ?? null;
    default:
      return null;
  }
}
