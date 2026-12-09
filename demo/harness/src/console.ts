#!/usr/bin/env node
// NEXUS local operator console (development only). Serves a small web UI on 127.0.0.1 that shows
// the same surfaces as the Forge app (issue panel, Deployments, Infrastructure, Settings, receipts)
// against a running stack in test mode. The browser never sees a token: this server signs each
// call with a test token for the chosen persona and forwards it to the real C1/C2 APIs.
//   npm run console -w @nexus/harness     → http://127.0.0.1:5173
import { readFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { mintTestToken } from "@nexus/contracts/crypto";
import { A2AClient, chatReply, jiraTrigger } from "./a2a.js";
import { loadDotEnv } from "./env.js";
import { scenarios } from "./scenarios.js";

const ROOT = fileURLToPath(new URL("../../../", import.meta.url));
const STATIC = fileURLToPath(new URL("../console/", import.meta.url));

const { values } = parseArgs({
  options: {
    url: { type: "string", default: process.env.NEXUS_URL ?? "http://localhost:8080" },
    port: { type: "string", default: process.env.CONSOLE_PORT ?? "5173" },
    site: { type: "string", default: process.env.CONSOLE_SITE ?? "local-console" },
  },
});

const env = { ...loadDotEnv(path.join(ROOT, ".env")), ...process.env };
const secret = env.NEXUS_TEST_TOKEN_SECRET;
if (!secret || secret === "change-me") {
  console.error("NEXUS_TEST_TOKEN_SECRET is not set: run `npm run dev:secrets` first.");
  process.exit(2);
}
const baseUrl = (values.url ?? "").replace(/\/$/, "");
const siteId = values.site ?? "local-console";

const PERSONAS = {
  requester: { accountId: "acc-requester-sam", name: "Sam (requester)", admin: false },
  approver: { accountId: "acc-approver-priya", name: "Priya (approver)", admin: false },
  admin: { accountId: "acc-admin-alex", name: "Alex (Jira admin)", admin: true },
} as const;
type Persona = keyof typeof PERSONAS;

function tokenFor(p: Persona): string {
  const who = PERSONAS[p];
  return mintTestToken(secret ?? "", {
    siteId,
    accountId: who.accountId,
    accountType: "atlassian",
    exp: Math.floor(Date.now() / 1000) + 600,
    ...(who.admin ? { admin: true } : {}),
  });
}

const issues = new Map(scenarios(path.join(ROOT, "demo", "golden")).map((s) => [s.key, s]));

function send(res: ServerResponse, status: number, body: unknown) {
  res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" });
  res.end(JSON.stringify(body));
}

async function readBody(req: IncomingMessage): Promise<string> {
  let raw = "";
  for await (const chunk of req) {
    raw += chunk;
    if (raw.length > 1_000_000) throw new Error("body too large");
  }
  return raw;
}

const TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
};

async function serveStatic(res: ServerResponse, urlPath: string) {
  const name = urlPath === "/" ? "index.html" : urlPath.slice(1);
  if (!/^[a-z0-9._-]+$/i.test(name)) return send(res, 404, { error: "not found" });
  try {
    const file = await readFile(path.join(STATIC, name));
    res.writeHead(200, {
      "content-type": TYPES[path.extname(name)] ?? "application/octet-stream",
      "cache-control": "no-store",
      "content-security-policy": "default-src 'self'; style-src 'self'; img-src 'self' data:",
    });
    res.end(file);
  } catch {
    send(res, 404, { error: "not found" });
  }
}

async function handle(req: IncomingMessage, res: ServerResponse) {
  const url = new URL(req.url ?? "/", "http://127.0.0.1");
  if (!url.pathname.startsWith("/api/")) return serveStatic(res, url.pathname);

  if (url.pathname === "/api/meta") {
    return send(res, 200, {
      siteId,
      baseUrl,
      personas: PERSONAS,
      issues: [...issues.values()]
        .sort((a, b) => a.key.localeCompare(b.key, "en", { numeric: true }))
        .map((s) => ({
          key: s.key,
          title: s.title,
          summary: s.issue.summary,
        })),
    });
  }

  const m = url.pathname.match(/^\/api\/(requester|approver|admin)\/(.+)$/);
  if (!m) return send(res, 404, { error: { code: "NOT_FOUND", message: "unknown route" } });
  const persona = m[1] as Persona;
  const rest = `/${m[2]}`;
  const token = tokenFor(persona);

  // C2: forward as-is, with the persona's token.
  if (rest.startsWith("/panel/v1/")) {
    const body = req.method === "GET" || req.method === "HEAD" ? undefined : await readBody(req);
    const upstream = await fetch(`${baseUrl}${rest}${url.search}`, {
      method: req.method,
      headers: {
        authorization: `Bearer ${token}`,
        ...(body ? { "content-type": "application/json" } : {}),
      },
      body,
    });
    res.writeHead(upstream.status, {
      "content-type": upstream.headers.get("content-type") ?? "application/json",
      "cache-control": "no-store",
    });
    res.end(Buffer.from(await upstream.arrayBuffer()));
    return;
  }

  // C1: play Jira (assign a demo work item, reply in the agent chat, read a task).
  const a2a = new A2AClient(`${baseUrl}/a2a/json-rpc`, token);
  if (rest === "/jira/assign" && req.method === "POST") {
    const { issueKey } = JSON.parse(await readBody(req)) as { issueKey: string };
    const s = issues.get(issueKey);
    if (!s) return send(res, 404, { error: { code: "NOT_FOUND", message: "unknown demo item" } });
    const msg = jiraTrigger({
      issue: s.issue,
      invocationType: s.invocation,
      userAccountId: PERSONAS[persona].accountId,
    });
    return send(res, 200, await a2a.sendMessage(msg));
  }
  if (rest === "/jira/reply" && req.method === "POST") {
    const { contextId, text } = JSON.parse(await readBody(req)) as {
      contextId: string;
      text: string;
    };
    return send(res, 200, await a2a.sendMessage(chatReply(contextId, String(text).slice(0, 2000))));
  }
  const t = rest.match(/^\/a2a\/tasks\/([A-Za-z0-9_-]+)$/);
  if (t && req.method === "GET") return send(res, 200, await a2a.getTask(t[1] ?? ""));
  return send(res, 404, { error: { code: "NOT_FOUND", message: "unknown route" } });
}

const server = createServer((req, res) => {
  handle(req, res).catch((err: unknown) => {
    const message = err instanceof Error ? err.message : String(err);
    send(res, 502, { error: { code: "UPSTREAM", message } });
  });
});
server.listen(Number(values.port), "127.0.0.1", () => {
  console.log(
    `NEXUS console (development only) → http://127.0.0.1:${values.port}  site ${siteId}, API ${baseUrl}`,
  );
});
