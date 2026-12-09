// NEXUS demo checkout service (C14). Node standard library only.
// Reads PORT (default 8080), HOST (default 127.0.0.1), NODE_NAME and REGION. The version comes
// from release.json, which nexus-pack writes into each release. A release may set
// healthFailAfterSec: from that many seconds after start, /healthz answers 500 (checkout 2.4).
"use strict";

const http = require("node:http");
const fs = require("node:fs");
const path = require("node:path");

const release = JSON.parse(fs.readFileSync(path.join(__dirname, "release.json"), "utf8"));
const port = Number.parseInt(process.env.PORT || "8080", 10);
const host = process.env.HOST || "127.0.0.1";
const nodeName = process.env.NODE_NAME || null;
const region = process.env.REGION || null;
const startedAt = Date.now();
const failAfterMs =
  typeof release.healthFailAfterSec === "number" ? release.healthFailAfterSec * 1000 : null;

function send(res, status, body) {
  const data = `${JSON.stringify(body)}\n`;
  res.writeHead(status, {
    "content-type": "application/json",
    "content-length": Buffer.byteLength(data),
    "cache-control": "no-store",
  });
  res.end(data);
}

function healthy() {
  return failAfterMs === null || Date.now() - startedAt < failAfterMs;
}

const server = http.createServer((req, res) => {
  const { pathname } = new URL(req.url, "http://localhost");
  if (req.method !== "GET" && req.method !== "HEAD") {
    send(res, 405, { error: "method not allowed" });
    return;
  }
  if (pathname === "/healthz") {
    send(res, healthy() ? 200 : 500, {
      status: healthy() ? "ok" : "failing",
      service: "checkout",
      version: release.version,
    });
    return;
  }
  if (pathname === "/") {
    send(res, 200, {
      service: "checkout",
      version: release.version,
      node: nodeName,
      region,
      uptimeSec: Math.floor((Date.now() - startedAt) / 1000),
    });
    return;
  }
  if (pathname === "/api/quote") {
    send(res, 200, { currency: "EUR", items: 3, total: 42.5, version: release.version });
    return;
  }
  send(res, 404, { error: "not found" });
});

server.listen(port, host, () => {
  console.log(
    `checkout ${release.version} listening on ${host}:${port} (node ${nodeName}, region ${region})`,
  );
});

for (const signal of ["SIGTERM", "SIGINT"]) {
  process.on(signal, () => {
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 5000).unref();
  });
}
