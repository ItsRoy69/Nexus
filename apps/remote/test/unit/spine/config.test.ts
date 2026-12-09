// The service refuses unsafe settings at start (fail closed).
import { describe, expect, it } from "vitest";
import {
  buildModule,
  ConfigError,
  loadConfig,
  probeModule,
  StartupError,
} from "../../../src/config.js";

const base = {
  DATABASE_URL: "postgres://nexus_cloud:pw@localhost:5432/nexus",
  FORGE_APP_ID: "11111111-2222-3333-4444-555555555555",
  FLEET_SERVICE_TOKEN: "fleet-token-0123456789",
  RUN_EVENTS_HMAC_SECRET: "hmac-secret-0123456789",
};

describe("loadConfig", () => {
  it("loads safe defaults for development", () => {
    const c = loadConfig(base);
    expect(c.env).toBe("development");
    expect(c.testMode).toBe(false);
    expect(c.callbackUrl).toBe("http://localhost:8080/internal/v1/run-events");
    expect(c.llm).toBeNull();
    expect(c.stubs).toEqual({ context: false, fleet: false, ecoroute: false, ledger: false });
  });

  it("refuses test mode in production", () => {
    expect(() =>
      loadConfig({
        ...base,
        NEXUS_ENV: "production",
        NEXUS_TEST_MODE: "1",
        NEXUS_TEST_TOKEN_SECRET: "x".repeat(32),
      }),
    ).toThrow(/refused in production/);
  });

  it("refuses stand-ins in production", () => {
    expect(() =>
      loadConfig({
        ...base,
        NEXUS_ENV: "production",
        STUB_FLEET: "1",
        LEDGER_SIGNING_SEED: "s".repeat(43),
      }),
    ).toThrow(ConfigError);
  });

  it("requires the Forge app ID outside test mode, and a test token secret in test mode", () => {
    const { FORGE_APP_ID: _drop, ...noApp } = base;
    expect(() => loadConfig(noApp)).toThrow(/FORGE_APP_ID/);
    expect(() => loadConfig({ ...noApp, NEXUS_TEST_MODE: "1" })).toThrow(/NEXUS_TEST_TOKEN_SECRET/);
    expect(() =>
      loadConfig({ ...noApp, NEXUS_TEST_MODE: "1", NEXUS_TEST_TOKEN_SECRET: "short" }),
    ).toThrow(/16/);
    expect(
      loadConfig({ ...noApp, NEXUS_TEST_MODE: "1", NEXUS_TEST_TOKEN_SECRET: "t".repeat(24) })
        .testMode,
    ).toBe(true);
  });

  it("requires the fleet secrets unless the fleet is stubbed, and refuses placeholders", () => {
    expect(() => loadConfig({ ...base, FLEET_SERVICE_TOKEN: undefined })).toThrow(
      /FLEET_SERVICE_TOKEN/,
    );
    expect(() => loadConfig({ ...base, RUN_EVENTS_HMAC_SECRET: "change-me" })).toThrow(
      /RUN_EVENTS_HMAC_SECRET/,
    );
    const c = loadConfig({
      ...base,
      STUB_FLEET: "1",
      FLEET_SERVICE_TOKEN: undefined,
      RUN_EVENTS_HMAC_SECRET: undefined,
    });
    expect(c.fleet.serviceToken).toBeNull();
  });

  it("requires the ledger seed in production and rejects short secrets there", () => {
    expect(() => loadConfig({ ...base, NEXUS_ENV: "production" })).toThrow(/LEDGER_SIGNING_SEED/);
    expect(() =>
      loadConfig({
        ...base,
        NEXUS_ENV: "production",
        LEDGER_SIGNING_SEED: "s".repeat(43),
        FLEET_SERVICE_TOKEN: "short",
      }),
    ).toThrow(/too short/);
  });

  it("rejects bad values", () => {
    expect(() => loadConfig({ ...base, NEXUS_ENV: "prod" })).toThrow(ConfigError);
    expect(() => loadConfig({ ...base, NEXUS_TEST_MODE: "yes" })).toThrow(/0 or 1/);
    expect(() => loadConfig({ ...base, NEXUS_CLOUD_PORT: "99999" })).toThrow(/NEXUS_CLOUD_PORT/);
    expect(() => loadConfig({ ...base, FLEET_URL: "file:///etc/passwd" })).toThrow(/FLEET_URL/);
    expect(() => loadConfig({ ...base, CARBON_SOURCE: "live" })).toThrow(/CARBON_API_KEY/);
    expect(() => loadConfig({ ...base, DATABASE_URL: undefined })).toThrow(/DATABASE_URL/);
  });

  it("never puts a secret value in its error messages", () => {
    try {
      loadConfig({
        ...base,
        NEXUS_ENV: "production",
        LEDGER_SIGNING_SEED: "s".repeat(43),
        FLEET_SERVICE_TOKEN: "leaky-123",
      });
    } catch (e) {
      expect(String((e as Error).message)).not.toContain("leaky-123");
    }
  });
});

describe("module start-up", () => {
  const placeholder = () => {
    throw new Error("C11 Jira writer is not built yet");
  };

  it("names a module that is still a placeholder", () => {
    expect(() => buildModule("jira-writer", placeholder)).toThrow(StartupError);
    expect(() => buildModule("jira-writer", placeholder)).toThrow(
      "the jira-writer module is not built yet (its placeholder is still in place)",
    );
    expect(buildModule("ledger", () => 42)).toBe(42);
  });

  it("names a module that fails, without the cause's message unless it is a ConfigError", () => {
    const leaky = () => {
      throw new TypeError("bad seed leaky-123");
    };
    expect(() => buildModule("ledger", leaky)).toThrow(
      "the ledger module couldn't be built: TypeError",
    );
    try {
      buildModule("ledger", leaky);
    } catch (e) {
      expect((e as Error).message).not.toContain("leaky-123");
    }
    const config = () => {
      throw new ConfigError("LEDGER_SIGNING_SEED is required");
    };
    expect(() => buildModule("ledger", config)).toThrow(
      "the ledger module couldn't be built: LEDGER_SIGNING_SEED is required",
    );
  });

  it("probes catch only placeholders", () => {
    expect(() => probeModule("jira-writer approval comment", placeholder)).toThrow(StartupError);
    expect(() =>
      probeModule("ledger receipt renderer", () => {
        throw new TypeError("cannot read properties of undefined");
      }),
    ).not.toThrow();
    expect(() => probeModule("ledger receipt renderer", () => "rendered")).not.toThrow();
  });
});
