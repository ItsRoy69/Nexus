// C4 context reader (owner M1): the work item and what surrounds it, as a WorkContext.
// "jira" reads Jira and Confluence REST as the invoking user (jira.ts). "fixture" is the labelled
// local implementation behind STUB_CONTEXT=1: it serves the golden contexts (fixture.ts) and every
// context it returns says origin "fixture".
import type { ContextReader } from "../ports.js";
import { createFixtureContextReader } from "./fixture.js";
import { createJiraContextReader, type JiraReaderOptions } from "./jira.js";

export interface ContextReaderOptions {
  /** "fixture" serves demo/golden contexts (STUB_CONTEXT=1); "jira" reads REST as the user. */
  mode: "jira" | "fixture";
  /** Folder holding golden.json and DEMO-n/context.json fixtures. */
  fixturesDir: string;
  fetchImpl?: typeof fetch;
  /** design.md: at most 10 REST calls and 3 s per request. */
  budget?: { maxCalls: number; maxMs: number };
  /** Tests: a clock in milliseconds and a sleep, for the budget and Retry-After. */
  clock?: () => number;
  sleep?: (ms: number) => Promise<void>;
}

export function createContextReader(opts: ContextReaderOptions): ContextReader {
  if (opts.mode === "fixture") return createFixtureContextReader({ fixturesDir: opts.fixturesDir });
  const jira: JiraReaderOptions = {};
  if (opts.fetchImpl) jira.fetchImpl = opts.fetchImpl;
  if (opts.budget) jira.budget = opts.budget;
  if (opts.clock) jira.clock = opts.clock;
  if (opts.sleep) jira.sleep = opts.sleep;
  return createJiraContextReader(jira);
}

export { adfTables, adfToText, DESCRIPTION_LIMIT } from "./adf.js";
export { createFixtureContextReader, fixtureShift } from "./fixture.js";
export { parseWhen, readFreezeDoc } from "./freezes.js";
export { basesOf, createJiraContextReader, DEFAULT_BUDGET } from "./jira.js";
export { healthChecksFrom, isSafeHealthPath, servicesNamedIn } from "./runbooks.js";
export { residencyFor, triggerFor } from "./shared.js";
