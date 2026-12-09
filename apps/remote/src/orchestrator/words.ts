// Words people see (design.md): short full sentences for status lines and reasons.
import type { Action } from "@nexus/contracts";

export function describeAction(a: Action): string {
  switch (a.type) {
    case "deploy":
      return `deploy ${a.service} ${a.version} to ${a.environment}`;
    case "run_suite":
      return `run ${a.suite} ${a.version} in ${a.environment}`;
    case "rollback":
      return `roll ${a.service} back${a.toVersion ? ` to ${a.toVersion}` : ""} in ${a.environment}`;
  }
}

export function doneSentence(a: Action, region: string | null): string {
  const where = region ? ` on ${region}` : "";
  switch (a.type) {
    case "deploy":
      return `Deployed ${a.service} ${a.version} to ${a.environment}${where}.`;
    case "run_suite":
      return `Ran ${a.suite} ${a.version} in ${a.environment}${where}.`;
    case "rollback":
      return `Rolled ${a.service} back${a.toVersion ? ` to ${a.toVersion}` : ""} in ${a.environment}${where}.`;
  }
}

/** A time in the site's time zone with its abbreviation (E6.10), e.g. "02:00 GMT+5:30, Dec 9". */
export function siteTime(iso: string, timeZone: string): string {
  try {
    const d = new Date(iso);
    const time = new Intl.DateTimeFormat("en-GB", {
      hour: "2-digit",
      minute: "2-digit",
      timeZone,
      timeZoneName: "short",
    }).format(d);
    const day = new Intl.DateTimeFormat("en-GB", {
      day: "numeric",
      month: "short",
      timeZone,
    }).format(d);
    return `${time}, ${day}`;
  } catch {
    return `${iso.slice(11, 16)} UTC, ${iso.slice(0, 10)}`;
  }
}

export const shortHash = (hash: string): string => hash.slice(0, 8);

export const capitalise = (s: string): string =>
  s.length > 0 ? s[0]?.toUpperCase() + s.slice(1) : s;
