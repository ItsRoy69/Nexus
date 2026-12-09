// C10 ledger (owner M4; D10, D21): hash-chained, signed receipts, one chain per site, append-only.
// Postgres (ledger.receipts) when given a database; with db null, the labelled in-memory ledger
// (STUB_LEDGER=1), which keeps receipts in this process only.
import type { Db } from "../db/types.js";
import { createMemoryLedger } from "./memory.js";
import { createPostgresLedger } from "./postgres.js";
import { signerFrom } from "./receipts.js";
import type { NexusLedger } from "./types.js";

export interface LedgerOptions {
  /** null: in-memory ledger (STUB_LEDGER=1). */
  db: Db | null;
  /** base64url Ed25519 seed for receipt signatures (D21); null leaves receipts unsigned. */
  signingSeed: string | null;
  keyId: string;
}

export function createLedger(opts: LedgerOptions): NexusLedger {
  const signer = signerFrom(opts.signingSeed, opts.keyId);
  return opts.db ? createPostgresLedger(opts.db, signer) : createMemoryLedger(signer);
}

export {
  actionOf,
  historyFrom,
  newAuditId,
  type ReceiptMeta,
  rollupFrom,
  seal,
  signerFrom,
  stripNul,
  summaryOf,
  verifyRows,
} from "./receipts.js";
export {
  MAX_COMMENT_CHARS,
  type RenderOptions,
  renderReceiptAdf,
  renderReceiptMarkdown,
} from "./render.js";
export type { NexusLedger } from "./types.js";
