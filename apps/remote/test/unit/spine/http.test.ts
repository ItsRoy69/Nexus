// The HTTP shell: ErrorBody for every failure, request IDs, body limits, health, and the HMAC-checked
// run-event webhook (bad and stale signatures, duplicates, invalid events).
import { check, ErrorBody, NexusError, type RunEvent } from "@nexus/contracts";
import { hmacSignature } from "@nexus/contracts/crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { RUN_EVENTS_PATH, registerRunEvents } from "../../../src/http/run-events.js";
import { createServer, registerHealth } from "../../../src/http/server.js";

const SECRET = "hmac-secret-0123456789";
const NOW = new Date("2026-12-08T10:00:00Z");

const apps: { close(): Promise<unknown> }[] = [];
afterEach(async () => {
  await Promise.all(apps.splice(0).map((a) => a.close()));
});

function server() {
  const app = createServer({ logLevel: "silent", logger: false, bodyLimit: 1024 });
  apps.push(app);
  return app;
}

describe("server", () => {
  it("answers every failure with an ErrorBody and a request ID", async () => {
    const app = server();
    app.get("/boom", async () => {
      throw new NexusError("FORBIDDEN", "No.");
    });
    app.get("/crash", async () => {
      throw new Error("secret ticket text inside");
    });
    app.post("/echo", async (req) => req.body);

    const forbidden = await app.inject({
      method: "GET",
      url: "/boom",
      headers: { "x-request-id": "req-1" },
    });
    expect(forbidden.statusCode).toBe(403);
    expect(forbidden.headers["x-request-id"]).toBe("req-1");
    expect(check(ErrorBody, forbidden.json())).toBe(true);
    expect(forbidden.json().error.code).toBe("FORBIDDEN");

    const crash = await app.inject({ method: "GET", url: "/crash" });
    expect(crash.statusCode).toBe(503);
    expect(crash.body).not.toContain("secret ticket text");
    expect(crash.json()).toEqual({
      error: { code: "UNAVAILABLE", message: expect.any(String), retryable: true },
    });

    const missing = await app.inject({ method: "GET", url: "/nope" });
    expect(missing.statusCode).toBe(404);
    expect(check(ErrorBody, missing.json())).toBe(true);

    const big = await app.inject({
      method: "POST",
      url: "/echo",
      payload: { x: "y".repeat(5000) },
    });
    expect(big.statusCode).toBe(413);
    expect(big.json().error.code).toBe("INVALID");

    const bad = await app.inject({
      method: "POST",
      url: "/echo",
      headers: { "content-type": "application/json" },
      payload: "{nope",
    });
    expect(bad.statusCode).toBe(400);
    expect(check(ErrorBody, bad.json())).toBe(true);
  });

  it("replaces unsafe request IDs", async () => {
    const app = server();
    app.get("/x", async () => ({ ok: true }));
    const res = await app.inject({
      method: "GET",
      url: "/x",
      headers: { "x-request-id": "bad id\nwith newline" },
    });
    expect(res.headers["x-request-id"]).toMatch(/^[0-9a-f-]{36}$/);
  });

  it("reports health and readiness", async () => {
    const app = server();
    let ready = false;
    let dbUp = true;
    registerHealth(app, {
      ready: () => ready,
      ping: async () => {
        if (!dbUp) throw new Error("down");
      },
    });
    expect((await app.inject({ method: "GET", url: "/healthz" })).json()).toEqual({ ok: true });
    expect((await app.inject({ method: "GET", url: "/readyz" })).statusCode).toBe(503);
    ready = true;
    expect((await app.inject({ method: "GET", url: "/readyz" })).statusCode).toBe(200);
    dbUp = false;
    const down = await app.inject({ method: "GET", url: "/readyz" });
    expect(down.statusCode).toBe(503);
    expect(down.json().error.retryable).toBe(true);
  });
});

describe("run-event webhook", () => {
  const event: RunEvent = {
    runId: "run_01JZ00000000000000000000AA",
    siteId: "site-1",
    taskId: "tsk_01JZ00000000000000000000AA",
    seq: 1,
    type: "run.ready",
    at: NOW.toISOString(),
  };

  function setup(secret: string | null = SECRET) {
    const app = server();
    const ingest = vi.fn(async (_e: RunEvent) => ({ duplicate: false }));
    registerRunEvents(app, { secret, orchestrator: { ingestRunEvent: ingest }, clock: () => NOW });
    return { app, ingest };
  }

  const send = (
    app: ReturnType<typeof server>,
    body: string,
    opts: { ts?: number; sig?: string | null; secret?: string } = {},
  ) => {
    const ts = String(opts.ts ?? Math.floor(NOW.getTime() / 1000));
    const sig = opts.sig === undefined ? hmacSignature(opts.secret ?? SECRET, ts, body) : opts.sig;
    return app.inject({
      method: "POST",
      url: RUN_EVENTS_PATH,
      headers: {
        "content-type": "application/json",
        "x-nexus-timestamp": ts,
        ...(sig === null ? {} : { "x-nexus-signature": sig }),
      },
      payload: body,
    });
  };

  it("accepts a correctly signed event and hands it to the orchestrator", async () => {
    const { app, ingest } = setup();
    const res = await send(app, JSON.stringify(event));
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ ok: true, duplicate: false });
    expect(ingest).toHaveBeenCalledWith(event);
  });

  it("verifies the exact raw bytes, not a re-serialisation", async () => {
    const { app } = setup();
    const raw = `{ "runId": "${event.runId}", "siteId": "site-1", "taskId": "${event.taskId}", "seq": 1, "type": "run.ready", "at": "${event.at}" }`;
    expect((await send(app, raw)).statusCode).toBe(200);
  });

  it("rejects a bad, missing or wrongly keyed signature", async () => {
    const { app, ingest } = setup();
    const body = JSON.stringify(event);
    expect((await send(app, body, { sig: "sha256=deadbeef" })).statusCode).toBe(401);
    expect((await send(app, body, { sig: null })).statusCode).toBe(401);
    expect((await send(app, body, { secret: "another-secret-0123456789" })).statusCode).toBe(401);
    // A valid signature over different bytes.
    const ts = String(Math.floor(NOW.getTime() / 1000));
    const res = await send(app, JSON.stringify({ ...event, seq: 2 }), {
      sig: hmacSignature(SECRET, ts, body),
    });
    expect(res.statusCode).toBe(401);
    expect(check(ErrorBody, res.json())).toBe(true);
    expect(ingest).not.toHaveBeenCalled();
  });

  it("rejects stale and future timestamps (300 s)", async () => {
    const { app, ingest } = setup();
    const body = JSON.stringify(event);
    const now = Math.floor(NOW.getTime() / 1000);
    expect((await send(app, body, { ts: now - 301 })).statusCode).toBe(401);
    expect((await send(app, body, { ts: now + 301 })).statusCode).toBe(401);
    expect((await send(app, body, { ts: now - 299 })).statusCode).toBe(200);
    expect(ingest).toHaveBeenCalledTimes(1);
  });

  it("refuses every call when no secret is configured", async () => {
    const { app } = setup(null);
    expect((await send(app, JSON.stringify(event))).statusCode).toBe(401);
  });

  it("rejects signed but invalid events with 400", async () => {
    const { app, ingest } = setup();
    expect((await send(app, "{not json")).statusCode).toBe(400);
    expect((await send(app, JSON.stringify({ ...event, type: "run.exploded" }))).statusCode).toBe(
      400,
    );
    expect((await send(app, JSON.stringify({ ...event, seq: 0 }))).statusCode).toBe(400);
    expect(ingest).not.toHaveBeenCalled();
  });

  it("reports duplicates with a 2xx so the fleet stops resending", async () => {
    const { app, ingest } = setup();
    ingest.mockResolvedValueOnce({ duplicate: true });
    const res = await send(app, JSON.stringify(event));
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ ok: true, duplicate: true });
  });

  it("passes unknown-run errors through as 404", async () => {
    const { app, ingest } = setup();
    ingest.mockRejectedValueOnce(new NexusError("NOT_FOUND", "No such run."));
    expect((await send(app, JSON.stringify(event))).statusCode).toBe(404);
  });
});
