// The UI transport over the real @forge/bridge invokeRemote, answered by the fake host bridge.
import { afterEach, describe, expect, it } from "vitest";
import { createUiClient, normalizeRemoteResponse } from "../../src/frontend/remote";
import { isPanelApiError } from "../../src/shared/errors";
import { issueState, PLAN_HASH, PLAN_ID } from "../fixtures";
import { bridge } from "./render";

afterEach(() => {
  bridge.answer = null;
});

describe("bridge transport", () => {
  it("sends C2 calls through invokeRemote with no credentials of its own", async () => {
    bridge.answer = (cmd) =>
      cmd === "invoke"
        ? {
            success: true,
            payload: {
              status: 200,
              headers: { "content-type": ["application/json"] },
              body: issueState(),
            },
          }
        : undefined;
    const before = bridge.calls.length;
    const state = await createUiClient().getIssueState("DEMO-1");
    expect(state?.issueKey).toBe("DEMO-1");
    const call = bridge.calls.slice(before).find((c) => c.cmd === "invoke");
    expect(call?.data).toMatchObject({
      path: "/panel/v1/issues/DEMO-1",
      method: "GET",
      invokeType: "ui-remote-fetch",
    });
    expect(JSON.stringify(call?.data)).not.toMatch(/token|authorization|cookie/i);
  });

  it("maps an error payload onto the cloud's ErrorBody", async () => {
    bridge.answer = () => ({
      success: false,
      error: {
        status: 409,
        headers: {},
        body: {
          error: {
            code: "CONFLICT",
            message: "The plan changed.",
            retryable: false,
            details: { reason: "plan_changed" },
          },
        },
      },
    });
    const err: unknown = await createUiClient()
      .decideApproval({ planId: PLAN_ID, planHash: PLAN_HASH, decision: "approved" })
      .catch((e: unknown) => e);
    expect(isPanelApiError(err) ? err.reason : null).toBe("plan_changed");
  });

  it("treats no response as unreachable", async () => {
    bridge.answer = () => undefined;
    const err: unknown = await createUiClient()
      .verifyLedger()
      .catch((e: unknown) => e);
    expect(isPanelApiError(err) ? err.code : null).toBe("UNAVAILABLE");
  });

  it("parses JSON text bodies and rejects responses without a status", () => {
    expect(
      normalizeRemoteResponse({ status: 200, headers: {}, body: '{"ok":true}' }),
    ).toMatchObject({
      status: 200,
      body: { ok: true },
    });
    expect(normalizeRemoteResponse({ status: 200, headers: {}, body: "not json" }).body).toBe(
      "not json",
    );
    expect(normalizeRemoteResponse(null).status).toBe(0);
    expect(normalizeRemoteResponse({ status: "200" }).status).toBe(0);
  });
});
