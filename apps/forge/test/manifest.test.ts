// manifest.yml passes @forge/manifest's own validators (schema, resources, handlers, scopes).
// @forge/manifest is a dev dependency of this app (the version the Forge CLI brings).
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { validate } from "@forge/manifest";
import { describe, expect, it } from "vitest";

const MANIFEST = join(dirname(fileURLToPath(import.meta.url)), "..", "manifest.yml");

describe("manifest.yml", () => {
  it("passes the Forge manifest validators", async () => {
    const result = await validate(false, MANIFEST);
    expect(result.errors ?? []).toEqual([]);
    expect(result.success).toBe(true);
  }, 30_000);

  it("keeps the sign-off note and the labelled placeholders", () => {
    const text = readFileSync(MANIFEST, "utf8");
    expect(text).toContain("SIGN-OFF NEEDED BEFORE ANY DEPLOY");
    expect(text).toMatch(/baseUrl: \$\{REMOTE_BASE_URL\}/);
    expect(text).toContain("default: https://unconfigured.invalid");
    expect(text).toContain("app/00000000-0000-0000-0000-000000000000 # PLACEHOLDER");
  });
});
