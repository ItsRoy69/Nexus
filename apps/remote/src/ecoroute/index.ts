// C7 EcoRoute (owner M4): `decide` places a plan where and when it emits least, within the
// work item's constraints; `buildPlacementRequest` turns a plan and its context into the input.
// `decide(request, snapshot, { timeZone })` also takes the site's time zone for reasons (E6.10).
import type { DecidePlacement } from "../ports.js";
import { decide as decideImpl, decideStub as decideStubImpl } from "./decide.js";

export type { CarbonSourceOptions, LiveCarbonProvider } from "./carbon.js";
export { createCarbonSource, DEFAULT_REPLAY_DIR, replaySnapshot } from "./carbon.js";
export type { DecideOptions } from "./decide.js";
export { LOAD_BUCKET, UTILISATION, windowIntensity } from "./decide.js";
export type { BuildPlacementInput } from "./request.js";
export {
  buildPlacementRequest,
  DEFAULT_CPU_SECONDS,
  DEFAULT_MAX_CARBON_AGE_SEC,
  DEFAULT_NIGHTLY_RESET,
} from "./request.js";

/** Deterministic: the same request and snapshot always give the same decision. */
export const decide: DecidePlacement & typeof decideImpl = decideImpl;

/** STUB_ECOROUTE=1: the first allowed node, starting now (labelled engine "stub"). */
export const decideStub: DecidePlacement = decideStubImpl;
