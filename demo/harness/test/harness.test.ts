import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { A2AClient, A2AError, chatReply, jiraTrigger } from "../src/a2a.js";
import { parseDotEnv } from "../src/env.js";
import { SseParser } from "../src/sse.js";
import { Fatal, TimeoutError, waitFor } from "../src/wait.js";

describe("parseDotEnv", () => {
  test("strips inline comments and quotes, skips junk", () => {
    const env = parseDotEnv(
      [
        "# comment",
        "A=1                     # inline",
        'B="x # not a comment"',
        "C=",
        "not a line",
        "1BAD=x",
        "D=a=b",
        "E=                      # an empty value with a comment",
      ].join("\n"),
    );
    expect(env).toEqual({ A: "1", B: "x # not a comment", C: "", D: "a=b", E: "" });
  });
});

describe("SseParser", () => {
  test("joins data lines, splits events across chunks, ignores comments", () => {
    const p = new SseParser();
    expect(p.push(': keep-alive\n\ndata: {"a":')).toEqual([]);
    expect(p.push("1}\r\n\r\nevent: x\ndata: one\ndata: two\n\n")).toEqual([
      { event: "message", data: '{"a":1}' },
      { event: "x", data: "one\ntwo" },
    ]);
  });
});

describe("waitFor", () => {
  test("returns the first truthy value and stops at once on Fatal", async () => {
    let n = 0;
    await expect(
      waitFor("n", async () => (++n === 3 ? n : undefined), { timeoutMs: 2000, intervalMs: 1 }),
    ).resolves.toBe(3);
    await expect(
      waitFor(
        "x",
        async () => {
          throw new Fatal("stop");
        },
        { timeoutMs: 2000, intervalMs: 1 },
      ),
    ).rejects.toThrow("stop");
    await expect(
      waitFor("never", async () => undefined, { timeoutMs: 5, intervalMs: 1 }),
    ).rejects.toBeInstanceOf(TimeoutError);
  });
});

describe("A2AClient against a local JSON-RPC server", () => {
  let url = "";
  const seen: { auth?: string; body: { method: string; params: unknown } }[] = [];
  const server = createServer((req, res) => {
    let raw = "";
    req.on("data", (c) => {
      raw += c;
    });
    req.on("end", () => {
      const body = JSON.parse(raw);
      seen.push({ auth: req.headers.authorization, body });
      if (body.method === "SendStreamingMessage") {
        res.writeHead(200, { "content-type": "text/event-stream" });
        const task = { id: "t1", contextId: "c1", status: { state: "TASK_STATE_WORKING" } };
        res.write(`data: ${JSON.stringify({ jsonrpc: "2.0", id: body.id, result: { task } })}\n\n`);
        const upd = { taskId: "t1", contextId: "c1", status: { state: "TASK_STATE_REJECTED" } };
        res.end(
          `data: ${JSON.stringify({ jsonrpc: "2.0", id: body.id, result: { statusUpdate: upd } })}\n\n`,
        );
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      if (body.method === "GetTask") {
        res.end(
          JSON.stringify({
            jsonrpc: "2.0",
            id: body.id,
            error: { code: -32001, message: "Task not found" },
          }),
        );
        return;
      }
      const task = { id: "t1", contextId: "c1", status: { state: "TASK_STATE_SUBMITTED" } };
      res.end(JSON.stringify({ jsonrpc: "2.0", id: body.id, result: { task } }));
    });
  });
  beforeAll(async () => {
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/a2a/json-rpc`;
  });
  afterAll(() => new Promise<void>((r) => server.close(() => r())));

  test("sends Jira-shaped triggers with the bearer token", async () => {
    const c = new A2AClient(url, "tok");
    const msg = jiraTrigger({
      issue: { id: "1", key: "DEMO-1", summary: "Deploy checkout 2.3 to staging", description: "" },
      invocationType: "ISSUE_ASSIGNMENT",
      userAccountId: "acc-1",
    });
    const r = await c.sendMessage(msg);
    expect(r.task?.id).toBe("t1");
    const last = seen.at(-1);
    expect(last?.auth).toBe("Bearer tok");
    expect(last?.body.method).toBe("SendMessage");
    const params = last?.body.params as
      | { message: { parts: { data?: { invocationType?: string } }[] } }
      | undefined;
    const parts = params?.message.parts ?? [];
    expect(parts[1]?.data?.invocationType).toBe("ISSUE_ASSIGNMENT");
    expect(chatReply("c1", "approve")).toMatchObject({
      contextId: "c1",
      parts: [{ text: "approve" }],
    });
  });

  test("maps JSON-RPC errors and streams SSE results", async () => {
    const c = new A2AClient(url, "tok");
    await expect(c.getTask("nope")).rejects.toMatchObject({ code: -32001 });
    await expect(c.getTask("nope")).rejects.toBeInstanceOf(A2AError);
    const states: string[] = [];
    for await (const ev of c.stream(chatReply("c1", "hi"), 5000)) {
      states.push(ev.task?.status.state ?? ev.statusUpdate?.status.state ?? "?");
    }
    expect(states).toEqual(["TASK_STATE_WORKING", "TASK_STATE_REJECTED"]);
  });
});
