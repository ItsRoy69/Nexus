import {
  check,
  errors,
  IssueState,
  NodeInfo,
  OutboxItem,
  Receipt,
  ReceiptSummary,
  SiteSettings,
} from "@nexus/contracts";
import { describe, expect, it } from "vitest";
import {
  issueState,
  nodeInfo,
  outboxItem,
  receipt,
  receiptSummary,
  siteSettings,
} from "./fixtures";

describe("test fixtures match the frozen contracts", () => {
  const cases = [
    ["IssueState", IssueState, issueState()],
    ["Receipt", Receipt, receipt()],
    ["ReceiptSummary", ReceiptSummary, receiptSummary()],
    ["SiteSettings", SiteSettings, siteSettings()],
    ["NodeInfo", NodeInfo, nodeInfo()],
    ["OutboxItem", OutboxItem, outboxItem()],
  ] as const;

  for (const [name, schema, value] of cases) {
    it(name, () => {
      expect(errors(schema, value)).toEqual([]);
      expect(check(schema, value)).toBe(true);
    });
  }
});
