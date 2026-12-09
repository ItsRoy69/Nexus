// packages/contracts/openapi/c2-panel.yaml documents every C2 route and points at schemas that exist.
import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const OPENAPI = fileURLToPath(
  new URL("../../../../../packages/contracts/openapi/c2-panel.yaml", import.meta.url),
);
const SCHEMAS = fileURLToPath(
  new URL("../../../../../packages/contracts/schemas/", import.meta.url),
);

const ROUTES: [string, string][] = [
  ["get", "/panel/v1/issues/{issueKey}"],
  ["post", "/panel/v1/approvals"],
  ["post", "/panel/v1/runs/{runId}/start-now"],
  ["post", "/panel/v1/tasks/{taskId}/cancel"],
  ["get", "/panel/v1/tasks"],
  ["get", "/panel/v1/settings"],
  ["put", "/panel/v1/settings"],
  ["get", "/panel/v1/nodes"],
  ["post", "/panel/v1/nodes/enrolment-tokens"],
  ["post", "/panel/v1/sandbox/attach"],
  ["post", "/panel/v1/demo/attach"],
  ["get", "/panel/v1/receipts/{receiptId}"],
  ["get", "/panel/v1/deployments"],
  ["get", "/panel/v1/rollup"],
  ["get", "/panel/v1/feed"],
  ["get", "/panel/v1/ledger/verify"],
  ["get", "/panel/v1/outbox"],
  ["post", "/panel/v1/outbox/ack"],
  ["get", "/panel/v1/test/comments"],
];

describe("c2-panel.yaml", () => {
  const text = readFileSync(OPENAPI, "utf8");

  it("is OpenAPI 3.1", () => {
    expect(text).toMatch(/^openapi: 3\.1\.\d+$/m);
  });

  it.each(ROUTES)("documents %s %s", (method, path) => {
    const at = text.indexOf(`\n  ${path}:\n`);
    expect(at, path).toBeGreaterThan(-1);
    const block = text.slice(at + 1).split(/\n {2}\/panel\/v1\//)[0] ?? "";
    expect(block).toMatch(new RegExp(`\\n {4}${method}:\\n`));
  });

  it("references only schemas that exist", () => {
    const refs = [...text.matchAll(/\.\.\/schemas\/([A-Za-z]+)\.schema\.json/g)].map((m) => m[1]);
    expect(refs.length).toBeGreaterThan(10);
    for (const name of new Set(refs))
      expect(existsSync(`${SCHEMAS}${name}.schema.json`), name).toBe(true);
  });
});
