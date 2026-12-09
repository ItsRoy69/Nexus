// C3 lifecycle: installed, upgraded and uninstalling, told to the cloud as `{event}` only. The cloud
// takes the site from the Forge token, never from this body.
import type { LifecycleEvent } from "@nexus/contracts";

const EVENT_TYPES: Readonly<Record<string, LifecycleEvent["event"]>> = {
  "avi:forge:installed:app": "installed",
  "avi:forge:upgraded:app": "upgraded",
};

/** The C3 event for a Forge lifecycle trigger payload, or null for anything else. */
export function lifecycleEventFor(payload: unknown): LifecycleEvent["event"] | null {
  if (!payload || typeof payload !== "object") return null;
  const type = (payload as { eventType?: unknown }).eventType;
  return typeof type === "string" ? (EVENT_TYPES[type] ?? null) : null;
}
