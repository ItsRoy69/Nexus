import type { Receipt } from "@nexus/contracts";
import type { Ledger, ReceiptDraft } from "../ports.js";
import type { ReceiptMeta } from "./receipts.js";

/** The C10 ledger, plus which store it is and the optional facts kept beside a receipt. */
export interface NexusLedger extends Ledger {
  readonly engine: "postgres" | "memory";
  /** `meta` (fix versions, grams saved) feeds the release roll-up; it isn't hashed or signed. */
  saveReceipt(draft: ReceiptDraft, now?: Date, meta?: ReceiptMeta): Promise<Receipt>;
}
