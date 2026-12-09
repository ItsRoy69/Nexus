#!/usr/bin/env node
// nexus-harness: plays Jira against a running NEXUS stack (npm run dev:up) and checks the goldens.
//   npm run e2e                       # every scenario, then the security checks
//   npm run e2e -- --only DEMO-1,DEMO-6
// Needs the stack in test mode (NEXUS_TEST_MODE=1); signs test tokens with NEXUS_TEST_TOKEN_SECRET
// from the environment or the repo's .env. Never prints a secret or a token.
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { mintTestToken, type TestTokenClaims } from "@nexus/contracts/crypto";
import { A2AClient } from "./a2a.js";
import { loadDotEnv } from "./env.js";
import { PanelClient } from "./panel.js";
import { type Actor, type HarnessContext, scenarios, securityChecks } from "./scenarios.js";

const ROOT = fileURLToPath(new URL("../../../", import.meta.url));

const { values } = parseArgs({
  options: {
    url: { type: "string", default: process.env.NEXUS_URL ?? "http://localhost:8080" },
    only: { type: "string" },
    scenario: { type: "string" },
    target: { type: "string", default: "local" },
    site: { type: "string" },
    "step-timeout": { type: "string", default: "90" },
    "run-timeout": { type: "string", default: "420" },
    report: { type: "string", default: path.join(ROOT, ".nexus-dev", "e2e-report.json") },
    help: { type: "boolean", default: false },
  },
});

if (values.help) {
  console.log(
    "usage: nexus-harness [--url http://localhost:8080] [--only DEMO-1,DEMO-6 | --scenario all]\n" +
      "                     [--target local] [--site id]\n" +
      "                     [--step-timeout 90] [--run-timeout 420] [--report file]",
  );
  process.exit(0);
}

if (values.target !== "local") {
  console.error(
    "Only --target local is implemented: it plays Jira over A2A with test tokens. Running the goldens\n" +
      "on a real Jira site needs a deployed Forge app and is done by hand (setup.md).",
  );
  process.exit(2);
}
const selected =
  values.only ?? (values.scenario && values.scenario !== "all" ? values.scenario : undefined);

const env = { ...loadDotEnv(path.join(ROOT, ".env")), ...process.env };
const secret = env.NEXUS_TEST_TOKEN_SECRET;
if (!secret || secret === "change-me") {
  console.error("NEXUS_TEST_TOKEN_SECRET is not set: run `npm run dev:secrets` first.");
  process.exit(2);
}

const baseUrl = (values.url ?? "").replace(/\/$/, "");
const siteId =
  values.site ??
  `harness-${new Date()
    .toISOString()
    .replace(/[-:TZ.]/g, "")
    .slice(0, 14)}`;
const exp = Math.floor(Date.now() / 1000) + 3 * 3600;

function actor(
  accountId: string,
  opts: { site?: string; admin?: boolean; key?: string } = {},
): Actor {
  const claims: TestTokenClaims = {
    siteId: opts.site ?? siteId,
    accountId,
    accountType: "atlassian",
    exp,
    ...(opts.admin ? { admin: true } : {}),
  };
  const token = mintTestToken(opts.key ?? secret ?? "", claims);
  return {
    accountId,
    a2a: new A2AClient(`${baseUrl}/a2a/json-rpc`, token),
    panel: new PanelClient(baseUrl, token),
  };
}

const ctx: HarnessContext = {
  baseUrl,
  siteId,
  goldenDir: path.join(ROOT, "demo", "golden"),
  requester: actor("acc-requester-sam"),
  approver: actor("acc-approver-priya"),
  admin: actor("acc-admin-alex", { admin: true }),
  outsider: actor("acc-outsider-olu"),
  otherSite: actor("acc-requester-sam", { site: `${siteId}-other` }),
  forged: actor("acc-requester-sam", { key: "not-the-secret" }),
  anonymousFetch: fetch,
  stepTimeoutMs: Number(values["step-timeout"]) * 1000,
  runTimeoutMs: Number(values["run-timeout"]) * 1000,
  receipts: [],
};

interface Result {
  key: string;
  title: string;
  ok: boolean;
  seconds: number;
  checks: string[];
  error: string | null;
}

async function run(key: string, title: string, fn: (checks: string[]) => Promise<void>) {
  const t0 = Date.now();
  const checks: string[] = [];
  let error: string | null = null;
  try {
    await fn(checks);
  } catch (err) {
    error = err instanceof Error ? err.message : String(err);
  }
  const r: Result = {
    key,
    title,
    ok: error === null,
    seconds: (Date.now() - t0) / 1000,
    checks,
    error,
  };
  console.log(`${r.ok ? "PASS" : "FAIL"}  ${key.padEnd(8)} ${title}  (${r.seconds.toFixed(1)} s)`);
  for (const c of checks) console.log(`        ✓ ${c}`);
  if (error) console.log(`        ✗ ${error}`);
  return r;
}

async function main() {
  const health = await fetch(`${baseUrl}/healthz`).catch(() => null);
  if (!health?.ok) {
    console.error(
      `NEXUS is not answering at ${baseUrl}/healthz: start it with \`npm run dev:up\`.`,
    );
    process.exit(2);
  }
  console.log(`NEXUS end-to-end harness → ${baseUrl}, site ${siteId}\n`);

  const results: Result[] = [];
  results.push(
    await run("SETUP", "Create demo project (POST /panel/v1/demo/attach)", async (checks) => {
      const r = await ctx.admin.panel.demoAttach("DEMO", ctx.approver.accountId);
      if (r.status !== 200 || !r.body) {
        throw new Error(`demo attach answered ${r.status} ${r.error?.error.message ?? ""}`);
      }
      checks.push(
        `settings v${r.body.settings.version}: ${r.body.settings.services.length} services, ` +
          `${r.body.nodes.length} nodes`,
      );
    }),
  );

  const only = selected ? new Set(selected.split(",").map((s) => s.trim())) : null;
  if (results[0]?.ok) {
    for (const s of scenarios(ctx.goldenDir)) {
      if (only && !only.has(s.key)) continue;
      results.push(await run(s.key, s.title, (checks) => s.flow(ctx, s, checks)));
    }
    if (!only) {
      results.push(
        await run("SECURITY", "Authentication, isolation, webhook HMAC, ledger", (c) =>
          securityChecks(ctx, c),
        ),
      );
    }
  }

  const passed = results.filter((r) => r.ok).length;
  console.log(`\n${passed}/${results.length} passed`);
  mkdirSync(path.dirname(values.report ?? ""), { recursive: true });
  writeFileSync(
    values.report ?? "",
    `${JSON.stringify({ baseUrl, siteId, at: new Date().toISOString(), results }, null, 2)}\n`,
  );
  process.exit(passed === results.length ? 0 : 1);
}

await main();
