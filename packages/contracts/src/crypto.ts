// Hashing and signing helpers for Node services. Not for the Forge UI bundle.
import {
  createHash,
  createHmac,
  createPrivateKey,
  createPublicKey,
  type KeyObject,
  sign as nodeSign,
  verify as nodeVerify,
  timingSafeEqual,
} from "node:crypto";
import type { Action } from "./actions.js";
import { canonicalize, isIntegerOnly } from "./canonical.js";
import type { Step } from "./fleet.js";
import type { PlacementChosen } from "./placement.js";

export function sha256Hex(data: string | Uint8Array): string {
  return createHash("sha256").update(data).digest("hex");
}

export const hashCanonical = (value: unknown): string => sha256Hex(canonicalize(value));

/** planHash: sha256 of the RFC 8785 JSON of {actions, steps, chosen} (design.md, D3, D27). */
export function planHash(actions: Action[], steps: Step[], chosen: PlacementChosen | null): string {
  const doc = { actions, steps, chosen };
  if (!isIntegerOnly(doc)) {
    throw new Error("planHash input must carry integers only (D27)");
  }
  return hashCanonical(doc);
}

/** A receipt's hash: canonical JSON of the receipt without `hash` and `signature`. */
export function receiptHash(receipt: Record<string, unknown>): string {
  const { hash: _h, signature: _s, ...rest } = receipt;
  return hashCanonical(rest);
}

export const toBase64Url = (buf: Uint8Array): string => Buffer.from(buf).toString("base64url");
export const fromBase64Url = (s: string): Buffer => Buffer.from(s, "base64url");

/** Ed25519 key from a base64url 32-byte seed (how secrets are stored in env and secret stores). */
export function ed25519PrivateKeyFromSeed(seedB64u: string): KeyObject {
  const seed = fromBase64Url(seedB64u);
  if (seed.length !== 32) throw new Error("Ed25519 seed must be 32 bytes");
  // PKCS#8 DER prefix for an Ed25519 private key, followed by the 32-byte seed.
  const der = Buffer.concat([Buffer.from("302e020100300506032b657004220420", "hex"), seed]);
  return createPrivateKey({ key: der, format: "der", type: "pkcs8" });
}

export function ed25519PublicKeyRaw(key: KeyObject): string {
  const pub = key.type === "private" ? createPublicKey(key) : key;
  const der = pub.export({ format: "der", type: "spki" });
  return toBase64Url(der.subarray(der.length - 32));
}

export function ed25519PublicKeyFromRaw(rawB64u: string): KeyObject {
  const raw = fromBase64Url(rawB64u);
  if (raw.length !== 32) throw new Error("Ed25519 public key must be 32 bytes");
  const der = Buffer.concat([Buffer.from("302a300506032b6570032100", "hex"), raw]);
  return createPublicKey({ key: der, format: "der", type: "spki" });
}

export function signCanonical(value: unknown, key: KeyObject): string {
  return toBase64Url(nodeSign(null, Buffer.from(canonicalize(value)), key));
}

export function verifyCanonical(value: unknown, sigB64u: string, key: KeyObject): boolean {
  try {
    return nodeVerify(null, Buffer.from(canonicalize(value)), key, fromBase64Url(sigB64u));
  } catch {
    return false;
  }
}

/** X-Nexus-Signature for fleet ↔ cloud webhooks: sha256=<hex HMAC of "<timestamp>.<body>">. */
export function hmacSignature(secret: string, timestamp: string, body: string): string {
  return `sha256=${createHmac("sha256", secret).update(`${timestamp}.${body}`).digest("hex")}`;
}

export function verifyHmacSignature(
  secret: string,
  timestamp: string,
  body: string,
  header: string | undefined,
  nowMs: number = Date.now(),
  maxSkewSec = 300,
): boolean {
  if (!header) return false;
  const ts = Number(timestamp);
  if (!Number.isInteger(ts) || Math.abs(nowMs / 1000 - ts) > maxSkewSec) return false;
  const expected = Buffer.from(hmacSignature(secret, timestamp, body));
  const given = Buffer.from(header);
  return expected.length === given.length && timingSafeEqual(expected, given);
}

/**
 * Test-mode tokens (design.md: Test mode). Accepted only when NEXUS_TEST_MODE=1, which the cloud
 * refuses in production. Format: `nexus-test.<base64url JSON claims>.<base64url HMAC-SHA256>`.
 */
export interface TestTokenClaims {
  siteId: string;
  accountId: string;
  accountType: "atlassian" | "app" | "customer" | "unknown";
  /** Seconds since the epoch. */
  exp: number;
  /** Optional: is the account a Jira admin on the site (for PUT /settings). */
  admin?: boolean;
}

export function mintTestToken(secret: string, claims: TestTokenClaims): string {
  const body = toBase64Url(Buffer.from(JSON.stringify(claims)));
  const mac = toBase64Url(createHmac("sha256", secret).update(`nexus-test.${body}`).digest());
  return `nexus-test.${body}.${mac}`;
}

export function verifyTestToken(
  secret: string,
  token: string,
  nowMs: number = Date.now(),
): TestTokenClaims | null {
  const parts = token.split(".");
  if (parts.length !== 3 || parts[0] !== "nexus-test") return null;
  const expected = createHmac("sha256", secret).update(`nexus-test.${parts[1]}`).digest();
  const given = fromBase64Url(parts[2] ?? "");
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) return null;
  try {
    const claims = JSON.parse(fromBase64Url(parts[1] ?? "").toString("utf8")) as TestTokenClaims;
    if (typeof claims.exp !== "number" || claims.exp * 1000 < nowMs) return null;
    if (typeof claims.siteId !== "string" || typeof claims.accountId !== "string") return null;
    return claims;
  } catch {
    return null;
  }
}
