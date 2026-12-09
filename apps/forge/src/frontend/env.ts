// What a screen needs from its surroundings, injected so tests can drive time and the cloud.
import type { C2Client } from "../shared/c2-client";
import { isIssueKey, isProjectKey } from "../shared/query";
import type { TimeOptions } from "../viewmodels/format";

export interface Scheduler {
  now(): number;
  setTimeout(callback: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
}

export const realScheduler: Scheduler = {
  now: () => Date.now(),
  setTimeout: (callback, ms) => globalThis.setTimeout(callback, ms),
  clearTimeout: (handle) => globalThis.clearTimeout(handle as ReturnType<typeof setTimeout>),
};

export interface ScreenEnv {
  client: C2Client;
  scheduler: Scheduler;
  viewer: TimeOptions;
  /** A fresh idempotency key per user action. */
  newKey: () => string;
}

/** Forge passes locales like en-US (or en_US); Intl needs a supported BCP 47 tag. */
export function viewerOptions(
  context: { timezone?: unknown; locale?: unknown } | undefined,
): TimeOptions {
  const tz = typeof context?.timezone === "string" && context.timezone ? context.timezone : "UTC";
  const rawLocale = typeof context?.locale === "string" ? context.locale.replace(/_/g, "-") : "";
  let locale = "en-US";
  try {
    if (rawLocale && Intl.DateTimeFormat.supportedLocalesOf([rawLocale]).length > 0)
      locale = rawLocale;
  } catch {
    locale = "en-US";
  }
  let timeZone = tz;
  try {
    new Intl.DateTimeFormat("en-US", { timeZone });
  } catch {
    timeZone = "UTC";
  }
  return { timeZone, locale };
}

/**
 * The work item or project a module was opened on, from the Forge context (set by the host from
 * the page, never from a request body). The cloud still checks the caller may see it.
 */
export function contextKey(
  context: { extension?: unknown } | undefined,
  kind: "issue" | "project",
): string | null {
  const extension = context?.extension;
  if (!extension || typeof extension !== "object") return null;
  const entry = (extension as Record<string, unknown>)[kind];
  if (!entry || typeof entry !== "object") return null;
  const key = (entry as Record<string, unknown>).key;
  if (typeof key !== "string") return null;
  return (kind === "issue" ? isIssueKey(key) : isProjectKey(key)) ? key : null;
}
