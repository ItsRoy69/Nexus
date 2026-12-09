// The C8 client: auth header, contract-checked responses, bounded retries for idempotent calls only;
// and the labelled stub fleet: plan-hash check, idempotent dispatch, ToolResults through run events.
import {
  type CreateRunRequest,
  check,
  NexusError,
  type RunEvent,
  ToolResult,
} from "@nexus/contracts";
import { planHash } from "@nexus/contracts/crypto";
import { describe, expect, it, vi } from "vitest";
import { expandSteps } from "../../../src/fleet-client/expand.js";
import { FakeFleet, STUB_NODES } from "../../../src/fleet-client/fake.js";
import { createHttpFleetClient } from "../../../src/fleet-client/http.js";

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

function client(responses: (Response | Error)[]) {
  const fetchImpl = vi.fn(async () => {
    const next = responses.shift();
    if (!next) throw new Error("no more responses");
    if (next instanceof Error) throw next;
    return next;
  });
  return {
    fetchImpl,
    fleet: createHttpFleetClient({
      baseUrl: "http://fleet:8081/",
      serviceToken: "svc-token",
      fetchImpl: fetchImpl as unknown as typeof fetch,
      retryDelaysMs: [1, 1],
    }),
  };
}

async function codeOf(p: Promise<unknown>): Promise<string | null> {
  try {
    await p;
    return null;
  } catch (e) {
    return e instanceof NexusError ? e.code : "not-nexus";
  }
}

describe("HTTP fleet client", () => {
  it("sends the service token and checks responses against the contract", async () => {
    const { fleet, fetchImpl } = client([json(200, { items: STUB_NODES })]);
    expect(await fleet.getNodes("site/1")).toHaveLength(3);
    const [url, init] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("http://fleet:8081/fleet/v1/nodes?siteId=site%2F1");
    expect((init.headers as Record<string, string>).authorization).toBe("Bearer svc-token");

    const bad = client([json(200, { items: [{ nodeId: 1 }] })]);
    expect(await codeOf(bad.fleet.getNodes("s"))).toBe("UPSTREAM");
  });

  it("maps the fleet's ErrorBody to the same error code", async () => {
    const { fleet } = client([
      json(409, { error: { code: "CONFLICT", message: "hash", retryable: false } }),
    ]);
    expect(await codeOf(fleet.getRun("run_1"))).toBe("CONFLICT");
  });

  it("retries idempotent calls on 503 and network errors, a bounded number of times", async () => {
    const ok = client([json(503, {}), new Error("reset"), json(200, { items: [] })]);
    expect(await ok.fleet.getNodes("s")).toEqual([]);
    expect(ok.fetchImpl).toHaveBeenCalledTimes(3);
    const down = client([json(503, {}), json(503, {}), json(503, {}), json(200, { items: [] })]);
    expect(await codeOf(down.fleet.getNodes("s"))).toBe("UPSTREAM");
    expect(down.fetchImpl).toHaveBeenCalledTimes(3);
  });

  it("never retries a call that isn't idempotent", async () => {
    const { fleet, fetchImpl } = client([json(503, {}), json(200, {})]);
    expect(await codeOf(fleet.startNow("run_1"))).toBe("UPSTREAM");
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });
});

describe("stub fleet", () => {
  const action = {
    type: "deploy" as const,
    service: "checkout",
    version: "2.4",
    environment: "staging",
    strategy: "canary" as const,
  };
  const art = (v: string) => ({
    type: "tarball" as const,
    ref: `http://a/${v}.tgz`,
    sha256: "a".repeat(64),
  });
  const nodeIds = [STUB_NODES[0]!.nodeId];
  const placement = { region: "eu-1", nodeIds, notBefore: "2026-12-08T10:00:00Z" };
  const services = [
    {
      name: "checkout",
      kind: "service" as const,
      runtime: { type: "node" as const, manager: "supervised" as const },
      port: 8080,
      artifacts: [
        { version: "2.3", artifact: art("2.3") },
        { version: "2.4", artifact: art("2.4") },
      ],
      current: [{ nodeId: nodeIds[0]!, version: "2.3" }],
    },
  ];

  function request(): CreateRunRequest {
    const steps = expandSteps(
      { siteId: "site-1", actions: [action], placement, services, healthChecks: [] },
      (id) => STUB_NODES.find((n) => n.nodeId === id)?.name ?? id,
    );
    return {
      runId: "run_01JZ00000000000000000000R1",
      siteId: "site-1",
      taskId: "tsk_01JZ00000000000000000000T1",
      issueKey: "OPS-1",
      planHash: planHash([action], steps, placement),
      actions: [action],
      placement,
      services,
      healthChecks: [],
      environment: "staging",
      notBefore: null,
      callbackUrl: "http://cloud/internal/v1/run-events",
    };
  }

  async function until(events: RunEvent[], pred: (e: RunEvent) => boolean) {
    for (let i = 0; i < 200 && !events.some(pred); i++) await new Promise((r) => setTimeout(r, 5));
    return events.find(pred);
  }

  it("refuses a run whose plan hash doesn't match its own expansion", async () => {
    const fleet = new FakeFleet({ emit: () => {}, stepDelayMs: 1 });
    expect(await codeOf(fleet.createRun({ ...request(), planHash: "0".repeat(64) }))).toBe(
      "CONFLICT",
    );
    fleet.shutdown();
  });

  it("reports each attempt as a ToolResult, with the demo's scripted health-check failure", async () => {
    const events: RunEvent[] = [];
    const fleet = new FakeFleet({ emit: (e) => void events.push(e), stepDelayMs: 1 });
    const run = await fleet.createRun(request());
    expect(run.status).toBe("ready");
    expect(await fleet.createRun(request())).toEqual(run);
    const first = await fleet.dispatch(run.runId, {
      dispatchId: "dsp_1",
      stepIds: ["s01"],
      attempt: 1,
    });
    expect(
      await fleet.dispatch(run.runId, { dispatchId: "dsp_1", stepIds: ["s01"], attempt: 1 }),
    ).toEqual(first);
    expect(
      await codeOf(
        fleet.dispatch(run.runId, { dispatchId: "dsp_2", stepIds: ["s01"], attempt: 1 }),
      ),
    ).toBe("CONFLICT");
    const result = await until(events, (e) => e.type === "step.result" && e.stepId === "s01");
    expect(check(ToolResult, result?.result)).toBe(true);
    expect(result?.result?.classification).toBe("success");

    await fleet.dispatch(run.runId, { dispatchId: "dsp_3", stepIds: ["s02"], attempt: 1 });
    await until(events, (e) => e.type === "step.result" && e.stepId === "s02");
    await fleet.dispatch(run.runId, { dispatchId: "dsp_4", stepIds: ["s03"], attempt: 1 });
    const health = await until(events, (e) => e.type === "step.result" && e.stepId === "s03");
    expect(health?.result).toMatchObject({
      classification: "permanent_failure",
      error: { code: "HEALTH_CHECK_FAILED" },
    });
    expect(events.map((e) => e.seq)).toEqual(events.map((_, i) => i + 1));
    fleet.shutdown();
  });
});
