import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  ed25519PrivateKeyFromSeed,
  ed25519PublicKeyFromRaw,
  ed25519PublicKeyRaw,
  hmacSignature,
  planHash,
  receiptHash,
  sha256Hex,
  signCanonical,
  verifyCanonical,
  verifyHmacSignature,
} from "../src/crypto.js";
import {
  ACTIVE_STATES,
  Action,
  canonicalize,
  canTransition,
  check,
  isId,
  newId,
  PlannerResult,
  parse,
  TASK_STATES,
  TERMINAL_STATES,
  TRANSITIONS,
} from "../src/index.js";

const vectors = JSON.parse(
  readFileSync(new URL("../testdata/jcs/vectors.json", import.meta.url), "utf8"),
);

describe("canonical JSON (RFC 8785)", () => {
  it("sorts keys by UTF-16 code units, as in RFC 8785 section 3.2.3", () => {
    const input = JSON.parse(
      '{"\\u20ac":"Euro","\\r":"CR","\\ufb33":"Hebrew","1":"One","\\ud83d\\ude00":"Smiley","\\u0080":"Control","\\u00f6":"Latin"}',
    );
    // Compare the text: JS objects would move the integer-like key "1" to the front.
    const keys = [...canonicalize(input).matchAll(/"((?:[^"\\]|\\.)*)":/g)].map((m) =>
      JSON.parse(`"${m[1]}"`),
    );
    expect(keys).toEqual(["\r", "1", "\u0080", "\u00f6", "\u20ac", "\ud83d\ude00", "\ufb33"]);
  });

  it("matches every stored vector", () => {
    for (const v of vectors.canonical) {
      const c = canonicalize(JSON.parse(v.input));
      expect(c, v.name).toBe(v.canonical);
      expect(sha256Hex(c)).toBe(v.sha256);
    }
  });

  it("formats numbers the ECMAScript way and refuses what JSON can't hold", () => {
    expect(canonicalize([1e21, 1e-7, -0, 0.1])).toBe("[1e+21,1e-7,0,0.1]");
    expect(() => canonicalize({ a: Number.NaN })).toThrow();
    expect(() => canonicalize([undefined])).toThrow();
    expect(() => canonicalize({ d: new Date(0) })).toThrow();
    expect(canonicalize({ a: undefined, b: 1 })).toBe('{"b":1}');
  });
});

describe("plan hash and signatures", () => {
  it("reproduces the stored plan hash", () => {
    const { actions, steps, chosen, expected } = vectors.planHash;
    expect(planHash(actions, steps, chosen)).toBe(expected);
  });

  it("changes when any action, step or placement changes (D3)", () => {
    const { actions, steps, chosen, expected } = vectors.planHash;
    expect(planHash([{ ...actions[0], version: "2.4" }], steps, chosen)).not.toBe(expected);
    expect(planHash(actions, [{ ...steps[0], timeoutSec: 121 }], chosen)).not.toBe(expected);
    expect(planHash(actions, steps, { ...chosen, region: "in-1" })).not.toBe(expected);
  });

  it("refuses fractional numbers in hashed plans (D27)", () => {
    const { actions, steps, chosen } = vectors.planHash;
    expect(() => planHash(actions, [{ ...steps[0], timeoutSec: 1.5 }], chosen)).toThrow();
  });

  it("signs deterministically and verifies, and a tampered job fails", () => {
    const s = vectors.signing;
    const key = ed25519PrivateKeyFromSeed(s.seedB64u);
    expect(ed25519PublicKeyRaw(key)).toBe(s.publicKeyB64u);
    expect(signCanonical(s.job, key)).toBe(s.sig);
    const pub = ed25519PublicKeyFromRaw(s.publicKeyB64u);
    expect(verifyCanonical(s.job, s.sig, pub)).toBe(true);
    expect(verifyCanonical({ ...s.job, nodeId: "nod_X" }, s.sig, pub)).toBe(false);
  });

  it("hashes a receipt without its hash and signature", () => {
    const r = { a: 1, hash: "x", signature: { sig: "y" } };
    expect(receiptHash(r)).toBe(sha256Hex('{"a":1}'));
  });

  it("checks webhook HMACs with a timestamp window", () => {
    const now = 1_800_000_000_000;
    const ts = String(now / 1000);
    const sig = hmacSignature("secret", ts, '{"x":1}');
    expect(verifyHmacSignature("secret", ts, '{"x":1}', sig, now)).toBe(true);
    expect(verifyHmacSignature("secret", ts, '{"x":2}', sig, now)).toBe(false);
    expect(verifyHmacSignature("wrong", ts, '{"x":1}', sig, now)).toBe(false);
    expect(verifyHmacSignature("secret", ts, '{"x":1}', sig, now + 301_000)).toBe(false);
    expect(verifyHmacSignature("secret", ts, '{"x":1}', undefined, now)).toBe(false);
  });
});

describe("state machine", () => {
  it("lets every non-terminal state cancel, and terminal states go nowhere", () => {
    for (const s of TASK_STATES) {
      if (TERMINAL_STATES.includes(s)) expect(TRANSITIONS[s]).toEqual([]);
      else expect(canTransition(s, "canceled"), s).toBe(true);
    }
    expect(ACTIVE_STATES).not.toContain("done");
  });

  it("can reject from the card, the panel and a hand-off (E1.1)", () => {
    for (const s of ["awaiting_card", "awaiting_panel", "handed_off"] as const) {
      expect(canTransition(s, "rejected")).toBe(true);
    }
    expect(canTransition("done", "running")).toBe(false);
    expect(canTransition("received", "running")).toBe(false);
  });
});

describe("schemas", () => {
  it("accepts the three action types and nothing else (D1)", () => {
    expect(
      check(Action, {
        type: "deploy",
        service: "checkout",
        version: "2.3",
        environment: "staging",
        strategy: "canary",
      }),
    ).toBe(true);
    expect(check(Action, { type: "shell", command: "rm -rf /" })).toBe(false);
    expect(
      check(Action, {
        type: "deploy",
        service: "checkout",
        version: "2.3",
        environment: "staging",
        strategy: "canary",
        command: "curl evil",
      }),
    ).toBe(false);
  });

  it("caps a plan at one action (E4.4) and explains schema failures", () => {
    const meta = { engine: "rules", attempts: 1 };
    const a = { type: "run_suite", suite: "regression", version: "4.2", environment: "staging" };
    expect(
      check(PlannerResult, {
        kind: "plan",
        actions: [a, a],
        summary: "x",
        reasons: [],
        aliases: [],
        meta,
      }),
    ).toBe(false);
    expect(() => parse(Action, { type: "deploy" }, "action")).toThrow(/contract/);
  });

  it("makes prefixed ULIDs", () => {
    const id = newId("tsk");
    expect(isId("tsk", id)).toBe(true);
    expect(isId("pln", id)).toBe(false);
    const a = newId("run", 1000);
    const b = newId("run", 1000);
    expect(a < b).toBe(true);
  });
});

import { mintTestToken, verifyTestToken } from "../src/crypto.js";

describe("test-mode tokens", () => {
  it("round-trips and refuses tampering, other secrets and expiry", () => {
    const now = 1_800_000_000_000;
    const t = mintTestToken("s3cret", {
      siteId: "site-a",
      accountId: "acc-1",
      accountType: "atlassian",
      exp: now / 1000 + 60,
    });
    expect(verifyTestToken("s3cret", t, now)?.siteId).toBe("site-a");
    expect(verifyTestToken("other", t, now)).toBeNull();
    expect(verifyTestToken("s3cret", t, now + 120_000)).toBeNull();
    const [p, , m] = t.split(".");
    const forged = `${p}.${Buffer.from('{"siteId":"site-b","accountId":"x","accountType":"atlassian","exp":9999999999}').toString("base64url")}.${m}`;
    expect(verifyTestToken("s3cret", forged, now)).toBeNull();
  });
});
