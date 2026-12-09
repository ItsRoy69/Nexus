// The cloud service's settings, read once from the environment and validated. Anything unsafe
// stops the service at start (fail closed): test mode in production, stand-ins in production,
// missing secrets, or placeholder secrets outside development.
import { fileURLToPath } from "node:url";

export type NexusEnv = "development" | "staging" | "production";

export interface Config {
  env: NexusEnv;
  /** Accepts harness test tokens and uses the local Jira sink. Never in production. */
  testMode: boolean;
  testTokenSecret: string | null;
  publicUrl: string;
  host: string;
  port: number;
  databaseUrl: string;
  ledger: { signingSeed: string | null; keyId: string };
  forge: { appId: string | null; jwksUrl: string };
  stubs: { context: boolean; fleet: boolean; ecoroute: boolean; ledger: boolean };
  carbon: { source: "replay" | "live"; apiKey: string | null };
  /** null: the rule-based planner (labelled on every plan, D23). */
  llm: { apiKey: string; model: string } | null;
  llmLimits: { monthlyCalls: number; dailyCallsPerSite: number };
  fleet: { url: string; serviceToken: string | null };
  runEventsHmacSecret: string | null;
  callbackUrl: string;
  /** demo/: pack.json, services/catalog.json and golden/ fixtures. */
  demoDir: string;
  fixturesDir: string;
  workers: { concurrency: number; pollMs: number };
  logLevel: string;
}

export class ConfigError extends Error {
  override name = "ConfigError";
}

/** A module that can't be built stops the service at start, naming the module (fail closed). */
export class StartupError extends Error {
  override name = "StartupError";
}

const NOT_BUILT = /not built yet/i;
const isNotBuilt = (err: unknown): boolean => err instanceof Error && NOT_BUILT.test(err.message);

function startupError(module: string, err: unknown): StartupError {
  if (isNotBuilt(err)) {
    return new StartupError(
      `the ${module} module is not built yet (its placeholder is still in place)`,
    );
  }
  // A ConfigError names a setting, never its value; any other message could carry a secret.
  const why = err instanceof ConfigError ? err.message : err instanceof Error ? err.name : "error";
  return new StartupError(`the ${module} module couldn't be built: ${why}`);
}

/** Builds one module; any failure becomes a StartupError that names the module. */
export function buildModule<T>(module: string, make: () => T): T {
  try {
    return make();
  } catch (err) {
    throw startupError(module, err);
  }
}

/**
 * Calls a module function once with harmless input so a leftover placeholder fails at start, not
 * in the middle of a run. Only "not built yet" counts: the input is not meant to be valid.
 */
export function probeModule(module: string, call: () => unknown): void {
  try {
    call();
  } catch (err) {
    if (isNotBuilt(err)) throw startupError(module, err);
  }
}

const DEFAULT_JWKS = "https://forge.cdn.prod.atlassian-dev.net/.well-known/jwks.json";
const PLACEHOLDERS = new Set(["", "change-me", "changeme"]);

type Env = Record<string, string | undefined>;

function str(env: Env, key: string): string | null {
  const v = env[key];
  if (v === undefined) return null;
  const t = v.trim();
  return t === "" ? null : t;
}

function flag(env: Env, key: string, fallback = false): boolean {
  const v = str(env, key);
  if (v === null) return fallback;
  if (v === "1" || v.toLowerCase() === "true") return true;
  if (v === "0" || v.toLowerCase() === "false") return false;
  throw new ConfigError(`${key} must be 0 or 1`);
}

function int(env: Env, key: string, fallback: number, min: number, max: number): number {
  const v = str(env, key);
  if (v === null) return fallback;
  const n = Number(v);
  if (!Number.isInteger(n) || n < min || n > max) {
    throw new ConfigError(`${key} must be an integer from ${min} to ${max}`);
  }
  return n;
}

function url(value: string, key: string): string {
  try {
    const u = new URL(value);
    if (u.protocol !== "http:" && u.protocol !== "https:") throw new Error("scheme");
    return value.replace(/\/+$/, "");
  } catch {
    throw new ConfigError(`${key} must be an http(s) URL`);
  }
}

/** The repo's demo/ folder (src/config.ts and dist/config.js sit at the same depth). */
export function defaultDemoDir(): string {
  return fileURLToPath(new URL("../../../demo", import.meta.url));
}

export function loadConfig(env: Env = process.env): Config {
  const envName = (str(env, "NEXUS_ENV") ?? "development") as NexusEnv;
  if (!["development", "staging", "production"].includes(envName)) {
    throw new ConfigError("NEXUS_ENV must be development, staging or production");
  }
  const production = envName === "production";
  const testMode = flag(env, "NEXUS_TEST_MODE");
  if (testMode && production) {
    throw new ConfigError("NEXUS_TEST_MODE=1 is refused in production");
  }

  const secret = (key: string, required: boolean): string | null => {
    const v = str(env, key);
    if (v === null || PLACEHOLDERS.has(v)) {
      if (required) throw new ConfigError(`${key} is required`);
      return null;
    }
    if (production && v.length < 16) throw new ConfigError(`${key} is too short for production`);
    return v;
  };

  const testTokenSecret = testMode ? secret("NEXUS_TEST_TOKEN_SECRET", true) : null;
  if (testTokenSecret !== null && testTokenSecret.length < 16) {
    throw new ConfigError("NEXUS_TEST_TOKEN_SECRET must be at least 16 characters");
  }

  const forgeAppId = str(env, "FORGE_APP_ID");
  if (!testMode && forgeAppId === null) {
    throw new ConfigError("FORGE_APP_ID is required to verify Forge Invocation Tokens");
  }
  if (forgeAppId !== null && !/^[A-Za-z0-9:/._-]{1,200}$/.test(forgeAppId)) {
    throw new ConfigError("FORGE_APP_ID has an unexpected format");
  }

  const stubs = {
    context: flag(env, "STUB_CONTEXT"),
    fleet: flag(env, "STUB_FLEET"),
    ecoroute: flag(env, "STUB_ECOROUTE"),
    ledger: flag(env, "STUB_LEDGER"),
  };
  if (production && Object.values(stubs).some(Boolean)) {
    throw new ConfigError("STUB_* stand-ins are refused in production (D23)");
  }

  const databaseUrl = str(env, "DATABASE_URL");
  if (databaseUrl === null) throw new ConfigError("DATABASE_URL is required");

  const publicUrl = url(
    str(env, "NEXUS_PUBLIC_URL") ?? "http://localhost:8080",
    "NEXUS_PUBLIC_URL",
  );
  const callbackUrl = url(
    str(env, "NEXUS_CALLBACK_URL") ?? `${publicUrl}/internal/v1/run-events`,
    "NEXUS_CALLBACK_URL",
  );

  const carbonSource = (str(env, "CARBON_SOURCE") ?? "replay") as "replay" | "live";
  if (carbonSource !== "replay" && carbonSource !== "live") {
    throw new ConfigError("CARBON_SOURCE must be replay or live");
  }

  const llmKey = secret("ANTHROPIC_API_KEY", false);
  const demoDir = str(env, "NEXUS_DEMO_DIR") ?? defaultDemoDir();

  return {
    env: envName,
    testMode,
    testTokenSecret,
    publicUrl,
    host: str(env, "NEXUS_HOST") ?? "0.0.0.0",
    port: int(env, "NEXUS_CLOUD_PORT", 8080, 1, 65535),
    databaseUrl,
    ledger: {
      signingSeed: secret("LEDGER_SIGNING_SEED", production),
      keyId: str(env, "LEDGER_SIGNING_KEY_ID") ?? "ledger-dev",
    },
    forge: {
      appId: forgeAppId,
      jwksUrl: url(str(env, "FORGE_JWKS_URL") ?? DEFAULT_JWKS, "FORGE_JWKS_URL"),
    },
    stubs,
    carbon: { source: carbonSource, apiKey: secret("CARBON_API_KEY", carbonSource === "live") },
    llm: llmKey
      ? { apiKey: llmKey, model: str(env, "NEXUS_LLM_MODEL") ?? "claude-sonnet-5-5" }
      : null,
    llmLimits: {
      monthlyCalls: int(env, "NEXUS_LLM_MONTHLY_CALLS", 5000, 0, 10_000_000),
      dailyCallsPerSite: int(env, "NEXUS_LLM_DAILY_CALLS_PER_SITE", 200, 0, 1_000_000),
    },
    fleet: {
      url: url(str(env, "FLEET_URL") ?? "http://localhost:8081", "FLEET_URL"),
      serviceToken: secret("FLEET_SERVICE_TOKEN", !stubs.fleet),
    },
    runEventsHmacSecret: secret("RUN_EVENTS_HMAC_SECRET", !stubs.fleet),
    callbackUrl,
    demoDir,
    fixturesDir: str(env, "NEXUS_FIXTURES_DIR") ?? `${demoDir}/golden`,
    workers: {
      concurrency: int(env, "NEXUS_WORKERS", 4, 1, 64),
      pollMs: int(env, "NEXUS_WORK_POLL_MS", 500, 20, 60_000),
    },
    logLevel: str(env, "LOG_LEVEL") ?? "info",
  };
}
