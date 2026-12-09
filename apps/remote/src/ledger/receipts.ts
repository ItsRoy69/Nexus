// What both ledgers share (C10, D10, D21): sealing a draft into a chained, hashed and signed
// receipt, checking a chain, summaries, service history, release roll-ups and cursors. Pure, apart
// from the random audit ID.

import type { KeyObject } from "node:crypto";
import { createPublicKey, randomInt } from "node:crypto";
import {
  type Action,
  actionTarget,
  CanonicalJsonError,
  type ChainVerification,
  canonicalize,
  check,
  errors,
  NexusError,
  Receipt,
  type ReceiptSummary,
  type Rollup,
} from "@nexus/contracts";
import {
  ed25519PrivateKeyFromSeed,
  receiptHash,
  signCanonical,
  verifyCanonical,
} from "@nexus/contracts/crypto";
import type { ReceiptDraft, ServiceHistory } from "../ports.js";

// ── Keys ─────────────────────────────────────────────────────────────────────────────────

export interface Signer {
  keyId: string;
  privateKey: KeyObject;
  publicKey: KeyObject;
}

/** The receipt signing key (D21), or null when no seed is set: receipts are then unsigned. */
export function signerFrom(seed: string | null, keyId: string): Signer | null {
  if (!seed) return null;
  const privateKey = ed25519PrivateKeyFromSeed(seed);
  return { keyId, privateKey, publicKey: createPublicKey(privateKey) };
}

// ── Extra facts kept beside a receipt, outside its hash ────────────────────────────────

/** Facts the roll-up needs that the Receipt contract doesn't carry. Not hashed or signed. */
export interface ReceiptMeta {
  /** The work item's fix versions, for the release roll-up. */
  fixVersions?: string[];
  /** Grams saved against starting at once (placement savingsVsNow). */
  savedGCO2e?: number | null;
}

// ── Sealing ──────────────────────────────────────────────────────────────────────────────

const CROCKFORD = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
/** A short readable ID, like NX-7F3K-2Q. Unique per site: callers check and retry. */
export function newAuditId(): string {
  const pick = (n: number) => Array.from({ length: n }, () => CROCKFORD[randomInt(32)]).join("");
  return `NX-${pick(4)}-${pick(2)}`;
}

const NUL = String.fromCharCode(0);
export const withoutNul = (s: string): string => s.split(NUL).join("");

/** Postgres text can't hold NUL, and nothing in a receipt needs one. */
export function stripNul<T>(value: T): T {
  if (typeof value === "string") return withoutNul(value) as T;
  if (Array.isArray(value)) return value.map(stripNul) as T;
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) out[withoutNul(k)] = stripNul(v);
    return out as T;
  }
  return value;
}

export interface Link {
  receiptId: string;
  auditId: string;
  chainIndex: number;
  prevHash: string | null;
  createdAt: string;
}

/** The draft with its IDs and chain link, hashed (RFC 8785) and signed (Ed25519). */
export function seal(draft: ReceiptDraft, link: Link, signer: Signer | null): Receipt {
  const base = stripNul({ ...draft, ...link }) as Omit<Receipt, "hash" | "signature">;
  let hash: string;
  try {
    hash = receiptHash(base as unknown as Record<string, unknown>);
  } catch (err) {
    const detail = err instanceof CanonicalJsonError ? err.message : "not JSON";
    throw new NexusError("INVALID", "The receipt can't be saved: it isn't plain JSON.", {
      retryable: false,
      details: { problem: detail },
    });
  }
  const unsigned = { ...base, hash };
  const signature = signer
    ? {
        alg: "Ed25519" as const,
        keyId: signer.keyId,
        sig: signCanonical(unsigned, signer.privateKey),
      }
    : null;
  const receipt: Receipt = { ...unsigned, signature };
  if (!check(Receipt, receipt)) {
    throw new NexusError("INVALID", "The receipt can't be saved: it doesn't match the schema.", {
      retryable: false,
      details: { problems: errors(Receipt, receipt, 5) },
    });
  }
  return receipt;
}

/** The stored text of a receipt: its canonical JSON, exactly what was hashed and signed. */
export const bodyOf = (r: Receipt): string => canonicalize(r);
export const parseBody = (body: string): Receipt => JSON.parse(body) as Receipt;

// ── Checking a chain ─────────────────────────────────────────────────────────────────────

export interface ChainRow {
  /** The chain position as stored beside the receipt. */
  chainIndex: number;
  /** The hash as stored beside the receipt. */
  hash: string;
  body: string;
}

/** Walks the chain from the start: every hash, link and signature must check out (E8.1). */
export function verifyRows(
  siteId: string,
  rows: readonly ChainRow[],
  signer: Signer | null,
  now: Date,
): ChainVerification {
  const sorted = [...rows].sort((a, b) => a.chainIndex - b.chainIndex);
  const verifiedAt = now.toISOString();
  const result = (
    ok: boolean,
    firstBadIndex: number | null,
    detail: string,
  ): ChainVerification => ({
    siteId,
    ok,
    count: sorted.length,
    firstBadIndex,
    detail,
    verifiedAt,
  });
  let prev: string | null = null;
  for (let i = 0; i < sorted.length; i++) {
    const row = sorted[i] as ChainRow;
    if (i > 0 && sorted[i - 1]?.chainIndex === row.chainIndex) {
      return result(
        false,
        row.chainIndex,
        `Two receipts claim position ${row.chainIndex}: the chain forked.`,
      );
    }
    if (row.chainIndex !== i) return result(false, i, `Receipt ${i} is missing from the chain.`);
    let r: Receipt;
    try {
      r = parseBody(row.body);
    } catch {
      return result(false, i, `Receipt ${i} can't be read any more.`);
    }
    const name = `Receipt ${i}${typeof r.auditId === "string" ? ` (${r.auditId})` : ""}`;
    if (!check(Receipt, r) || r.siteId !== siteId || r.chainIndex !== i || r.sample) {
      return result(false, i, `${name} isn't a valid receipt for this chain any more.`);
    }
    let recomputed: string | null = null;
    try {
      recomputed = receiptHash(r as unknown as Record<string, unknown>);
    } catch {
      recomputed = null;
    }
    if (recomputed !== r.hash || recomputed !== row.hash) {
      return result(false, i, `${name} was changed after it was saved.`);
    }
    if (r.prevHash !== prev) {
      return result(false, i, `${name} doesn't follow the receipt before it.`);
    }
    if (signer) {
      if (!r.signature) return result(false, i, `${name} isn't signed.`);
      if (r.signature.keyId !== signer.keyId) {
        return result(false, i, `${name} is signed with a key this NEXUS doesn't hold.`);
      }
      const { signature, ...signed } = r;
      if (!verifyCanonical(signed, signature.sig, signer.publicKey)) {
        return result(false, i, `${name}'s signature doesn't match it.`);
      }
    }
    prev = r.hash;
  }
  const n = sorted.length;
  return result(
    true,
    null,
    n === 0
      ? "No receipts yet."
      : n === 1
        ? "The one receipt checks out."
        : `All ${n} receipts check out.`,
  );
}

// ── Reading receipts ─────────────────────────────────────────────────────────────────────

export const actionOf = (r: Receipt): Action | null => r.plan?.actions[0] ?? null;
export const versionOf = (a: Action | null): string | null =>
  a === null ? null : a.type === "rollback" ? (a.toVersion ?? null) : a.version;
export const targetOf = (a: Action | null): string | null => (a === null ? null : actionTarget(a));

/** The grams a receipt reports: measured when it ran, else the estimate. */
export const gramsOf = (r: Receipt): number | null =>
  r.actuals?.gCO2e ?? r.estimates?.est_gCO2e ?? null;

export function summaryOf(r: Receipt): ReceiptSummary {
  const a = actionOf(r);
  const approved = [...r.approvals].reverse().find((x) => x.decision === "approved");
  return {
    receiptId: r.receiptId,
    auditId: r.auditId,
    taskId: r.taskId,
    issueKey: r.issueKey,
    projectKey: r.projectKey,
    action: a?.type ?? null,
    service: targetOf(a),
    environment: a?.environment ?? null,
    version: versionOf(a),
    outcome: r.outcome,
    approvedBy: approved?.by ?? null,
    region: r.placement?.region ?? null,
    gCO2e: gramsOf(r),
    createdAt: r.createdAt,
    sample: r.sample,
  };
}

const DAY_MS = 86_400_000;

/** What the ledger knows about one target in one environment, from its receipts, newest first. */
export function historyFrom(
  newestFirst: readonly Receipt[],
  service: string,
  environment: string,
  now: Date,
): ServiceHistory {
  const mine = newestFirst.filter((r) => {
    const a = actionOf(r);
    return a !== null && targetOf(a) === service && a.environment === environment;
  });
  const good = mine.find((r) => r.outcome === "succeeded" && versionOf(actionOf(r)) !== null);
  const since = now.getTime() - 7 * DAY_MS;
  const recentFailures = mine
    .filter((r) => r.outcome === "failed" || r.outcome === "rolled_back")
    .filter((r) => {
      const at = Date.parse(r.createdAt);
      return at >= since && at <= now.getTime();
    })
    .slice(0, 20)
    .map((r) => ({ receiptId: r.receiptId, outcome: r.outcome, at: r.createdAt }));
  // E6.9: the median CPU of the last five successful runs.
  const cpu = mine
    .filter((r) => r.outcome === "succeeded" && r.actuals && r.actuals.cpuSec > 0)
    .slice(0, 5)
    .map((r) => r.actuals?.cpuSec as number)
    .sort((x, y) => x - y);
  const mid = Math.floor(cpu.length / 2);
  const median =
    cpu.length === 0
      ? null
      : cpu.length % 2 === 1
        ? (cpu[mid] as number)
        : ((cpu[mid - 1] as number) + (cpu[mid] as number)) / 2;
  return {
    service,
    environment,
    lastGoodVersion: good ? versionOf(actionOf(good)) : null,
    recentFailures,
    medianCpuSeconds: median === null ? null : Math.round(median * 1000) / 1000,
  };
}

const round3 = (n: number) => Math.round(n * 1000) / 1000;

/** A project's (or one release's) receipts, oldest first, without samples, as a roll-up. */
export function rollupFrom(
  projectKey: string,
  fixVersion: string | null,
  oldestFirst: readonly { receipt: Receipt; savedGCO2e: number | null }[],
): Rollup {
  const totals = {
    requests: 0,
    succeeded: 0,
    failed: 0,
    rolledBack: 0,
    rejected: 0,
    canceled: 0,
    gCO2e: 0,
    savedGCO2e: 0,
  };
  const latest = new Map<string, Rollup["services"][number]>();
  for (const { receipt: r, savedGCO2e } of oldestFirst) {
    if (r.sample) continue;
    totals.requests += 1;
    if (r.outcome === "succeeded") totals.succeeded += 1;
    else if (r.outcome === "failed") totals.failed += 1;
    else if (r.outcome === "rolled_back") totals.rolledBack += 1;
    else if (r.outcome === "rejected") totals.rejected += 1;
    else if (r.outcome === "canceled") totals.canceled += 1;
    totals.gCO2e += r.actuals?.gCO2e ?? 0;
    if (r.outcome === "succeeded" && savedGCO2e !== null && savedGCO2e > 0) {
      totals.savedGCO2e += savedGCO2e;
    }
    const a = actionOf(r);
    const target = targetOf(a);
    const version = versionOf(a);
    if (a && target && version) {
      latest.set(`${target}\u0000${a.environment}`, {
        service: target,
        environment: a.environment,
        version,
        outcome: r.outcome,
        at: r.createdAt,
      });
    }
  }
  totals.gCO2e = round3(totals.gCO2e);
  totals.savedGCO2e = round3(totals.savedGCO2e);
  const services = [...latest.values()].sort(
    (x, y) => x.service.localeCompare(y.service) || x.environment.localeCompare(y.environment),
  );
  return { projectKey, fixVersion, totals, services };
}

// ── Filters and cursors ──────────────────────────────────────────────────────────────────

const badCursor = () => new NexusError("INVALID", "The cursor is not valid.", { retryable: false });

export const encodeCursor = (value: unknown[]): string =>
  Buffer.from(JSON.stringify(value)).toString("base64url");

/** A deployments cursor: the last item's createdAt and receiptId. */
export function decodeListCursor(cursor: string | null): { at: string; id: string } | null {
  if (cursor === null) return null;
  try {
    const v = JSON.parse(Buffer.from(cursor, "base64url").toString("utf8")) as unknown;
    if (
      Array.isArray(v) &&
      v.length === 2 &&
      typeof v[0] === "string" &&
      Number.isFinite(Date.parse(v[0])) &&
      typeof v[1] === "string" &&
      /^rcp_[0-9A-Z]{26}$/.test(v[1])
    ) {
      return { at: v[0], id: v[1] };
    }
  } catch {
    // fall through
  }
  throw badCursor();
}

/** A feed cursor: the last item's position in the site's append order. */
export function decodeFeedCursor(cursor: string | null): number {
  if (cursor === null) return 0;
  try {
    const v = JSON.parse(Buffer.from(cursor, "base64url").toString("utf8")) as unknown;
    if (Array.isArray(v) && v.length === 1 && Number.isSafeInteger(v[0]) && (v[0] as number) >= 0) {
      return v[0] as number;
    }
  } catch {
    // fall through
  }
  throw badCursor();
}

/** A from/to filter as milliseconds; a date alone means its whole day (UTC). */
export function boundOf(value: string | undefined, edge: "from" | "to"): number | null {
  if (value === undefined || value === "") return null;
  if (/^\d{4}-\d{2}-\d{2}$/.test(value)) {
    const ms = Date.parse(`${value}T00:00:00Z`);
    if (Number.isFinite(ms)) return edge === "to" ? ms + DAY_MS - 1 : ms;
  } else if (/^\d{4}-\d{2}-\d{2}T/.test(value)) {
    const ms = Date.parse(value);
    if (Number.isFinite(ms)) return ms;
  }
  throw new NexusError("INVALID", `${edge} must be a date or an ISO timestamp.`, {
    retryable: false,
  });
}

export const PAGE_MAX = 200;
export const clampLimit = (limit: number): number =>
  Math.max(1, Math.min(PAGE_MAX, Number.isFinite(limit) ? Math.trunc(limit) : 50));
