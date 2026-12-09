// Carbon sources for EcoRoute. This build ships the replay source only: recorded-style hourly
// profiles from demo/carbon, replayed from the current hour and labelled replay everywhere.
// A live provider needs a key and a licence check (build.md 0.3); its adapter is an interface here.
import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { type CarbonPoint, type CarbonSnapshot, NexusError } from "@nexus/contracts";
import { isoSeconds } from "../policy/time.js";
import type { CarbonSource } from "../ports.js";

const HOUR_MS = 3_600_000;

/** The default replay folder: <repo>/demo/carbon (src/ecoroute and dist/ecoroute are both 4 deep). */
export const DEFAULT_REPLAY_DIR = fileURLToPath(
  new URL("../../../../demo/carbon", import.meta.url),
);

interface ReplayFile {
  source?: string;
  stepSec?: number;
  zones: Record<string, number[]>;
}

/** What a live carbon provider must offer. None is bundled with this build. */
export interface LiveCarbonProvider {
  readonly name: string;
  /** Hourly forecast per zone, the first point at or before `now`. Throws when the provider fails. */
  forecast(zones: string[], now: Date, apiKey: string): Promise<Record<string, CarbonPoint[]>>;
}

export interface CarbonSourceOptions {
  mode: "replay" | "live";
  apiKey?: string;
  /** Replay folder holding replay.json; defaults to demo/carbon in the repository. */
  dir?: string;
  /** Live mode only: the provider adapter. */
  provider?: LiveCarbonProvider;
}

export function createCarbonSource(opts: CarbonSourceOptions): CarbonSource {
  if (opts.mode === "live") return createLiveSource(opts);
  return createReplaySource(opts.dir ?? DEFAULT_REPLAY_DIR);
}

function createReplaySource(dir: string): CarbonSource {
  let loaded: Promise<ReplayFile | null> | null = null;
  const load = () => {
    loaded ??= readFile(path.join(dir, "replay.json"), "utf8")
      .then((text) => parseReplay(JSON.parse(text)))
      .catch(() => null);
    return loaded;
  };
  return {
    name: "replay",
    async snapshot(zones: string[], now: Date): Promise<CarbonSnapshot | null> {
      const file = await load();
      if (!file) return null;
      return replaySnapshot(file, zones, now);
    },
  };
}

function parseReplay(raw: unknown): ReplayFile | null {
  if (!raw || typeof raw !== "object") return null;
  const zones = (raw as { zones?: unknown }).zones;
  if (!zones || typeof zones !== "object") return null;
  const out: Record<string, number[]> = {};
  for (const [zone, values] of Object.entries(zones as Record<string, unknown>)) {
    if (!Array.isArray(values)) return null;
    if (!values.every((v) => typeof v === "number" && Number.isFinite(v) && v >= 0)) return null;
    out[zone] = values as number[];
  }
  return { zones: out };
}

/** Anchors the profile to the current hour: point i is at the top of this hour plus i hours. */
export function replaySnapshot(file: ReplayFile, zones: string[], now: Date): CarbonSnapshot {
  const hourStart = Math.floor(now.getTime() / HOUR_MS) * HOUR_MS;
  const out: Record<string, CarbonPoint[]> = {};
  for (const zone of [...new Set(zones)].sort()) {
    const values = file.zones[zone];
    if (!values) continue;
    out[zone] = values.map((v, i) => ({
      at: isoSeconds(hourStart + i * HOUR_MS),
      intensity_gPerKWh: v,
    }));
  }
  return { source: "replay", fetchedAt: isoSeconds(now.getTime()), replay: true, zones: out };
}

function createLiveSource(opts: CarbonSourceOptions): CarbonSource {
  const apiKey = opts.apiKey;
  if (!apiKey) {
    throw new NexusError("UNAVAILABLE", "Live carbon data needs a provider API key.", {
      retryable: false,
    });
  }
  const provider = opts.provider;
  if (!provider) {
    throw new NexusError(
      "UNAVAILABLE",
      "No live carbon provider is built into this version; use CARBON_SOURCE=replay.",
      { retryable: false },
    );
  }
  return {
    name: provider.name,
    async snapshot(zones: string[], now: Date): Promise<CarbonSnapshot | null> {
      try {
        const series = await provider.forecast(zones, now, apiKey);
        return {
          source: provider.name,
          fetchedAt: isoSeconds(now.getTime()),
          replay: false,
          zones: series,
        };
      } catch {
        // E6.5: a provider outage means "carbon data unavailable", never a failed plan.
        return null;
      }
    },
  };
}
