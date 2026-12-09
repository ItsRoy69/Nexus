// The Deployments project page with the real reconciler and C2 client over a routed transport.
import { describe, expect, it } from "vitest";
import { DeploymentsPage } from "../../src/frontend/deployments/DeploymentsPage";
import { createC2Client } from "../../src/shared/c2-client";
import type { TimeOptions } from "../../src/viewmodels/format";
import { RECEIPT_ID, receipt, receiptSummary, UTC } from "../fixtures";
import {
  type Answer,
  json,
  type RoutedTransport,
  routedTransport,
} from "../helpers/fake-transport";
import {
  button,
  byId,
  byType,
  change,
  click,
  type ForgeNode,
  render,
  settle,
  textOf,
  type,
} from "./render";

const LIST = "GET /panel/v1/deployments";
const ROLLUP = "GET /panel/v1/rollup";
const VERIFY = "GET /panel/v1/ledger/verify";

const rollup = {
  projectKey: "DEMO",
  fixVersion: null,
  totals: {
    requests: 3,
    succeeded: 2,
    failed: 1,
    rolledBack: 0,
    rejected: 0,
    canceled: 0,
    gCO2e: 3.6,
    savedGCO2e: 1.1,
  },
  services: [
    {
      service: "checkout",
      environment: "production",
      version: "2.3",
      outcome: "succeeded",
      at: "2026-12-08T10:05:00Z",
    },
  ],
};
const verified = {
  siteId: "site-1",
  ok: true,
  count: 5,
  firstBadIndex: null,
  detail: "",
  verifiedAt: "2026-12-08T10:01:00Z",
};
const broken = { ...verified, ok: false, firstBadIndex: 3, detail: "Hash mismatch." };
const page = (items = [receiptSummary()], nextCursor: string | null = null) =>
  json(200, { items, nextCursor });

async function mount(routes: Record<string, Answer[]>, viewer: TimeOptions = UTC) {
  const fake = routedTransport({
    [LIST]: [page()],
    [ROLLUP]: [json(200, rollup)],
    [VERIFY]: [json(200, verified)],
    ...routes,
  });
  const root = await render(
    <DeploymentsPage
      projectKey="DEMO"
      siteUrl="https://example.atlassian.net"
      client={createC2Client({ transport: fake.transport })}
      viewer={viewer}
    />,
  );
  await settle();
  return { root, fake };
}

const lists = (fake: RoutedTransport) =>
  fake.requests.filter((r) => r.path.startsWith("/panel/v1/deployments"));
const query = (path: string | undefined) =>
  Object.fromEntries(new URLSearchParams((path ?? "").split("?")[1] ?? ""));
const sectionTitles = (root: ForgeNode) =>
  byType(root, "SectionMessage").map((s) => String(s.props.title ?? ""));

describe("DeploymentsPage", () => {
  it("lists the project's receipts with the roll-up and the ledger check", async () => {
    const { root, fake } = await mount({});
    expect(query(lists(fake)[0]?.path)).toEqual({ projectKey: "DEMO", limit: "25" });
    const summary = receiptSummary();
    expect(button(root, summary.auditId)).toBeDefined();
    const link = byType(root, "Link").find((l) => textOf(l) === summary.issueKey);
    expect(link?.props.href).toBe(`https://example.atlassian.net/browse/${summary.issueKey}`);
    expect(textOf(root)).toContain("All requests in DEMO");
    expect(sectionTitles(root)).toContain("Ledger verified");
    expect(fake.unexpected).toEqual([]);
  });

  it("sends whole days in the viewer's zone as UTC and starts again at page 1", async () => {
    const { root, fake } = await mount({}, { timeZone: "Asia/Kolkata", locale: "en-GB" });
    await type(byId(root, "nexus-filter-service"), "checkout");
    await change(byId(root, "nexus-filter-outcome"), { label: "Failed", value: "failed" });
    await change(byId(root, "nexus-filter-from"), "2026-12-02");
    await change(byId(root, "nexus-filter-to"), "2026-12-05");
    await click(button(root, "Apply filters"));
    expect(query(lists(fake).at(-1)?.path)).toEqual({
      projectKey: "DEMO",
      service: "checkout",
      outcome: "failed",
      from: "2026-12-01T18:30:00Z",
      to: "2026-12-05T18:30:00Z",
      limit: "25",
    });
  });

  it("checks the filters before asking the cloud", async () => {
    const { root, fake } = await mount({});
    const before = lists(fake).length;
    await type(byId(root, "nexus-filter-service"), "Checkout Service");
    await click(button(root, "Apply filters"));
    expect(sectionTitles(root)).toContain("Check the filters");
    expect(lists(fake)).toHaveLength(before);
  });

  it("pages forward with the cloud's cursor and back again", async () => {
    const second = receiptSummary({ auditId: "NX-PAGE-2" });
    const { root, fake } = await mount({
      [LIST]: [page([receiptSummary()], "cursor-2"), page([second], null), page()],
    });
    expect(button(root, "Previous")?.props.isDisabled).toBe(true);
    await click(button(root, "Next"));
    expect(query(lists(fake)[1]?.path).cursor).toBe("cursor-2");
    expect(button(root, "NX-PAGE-2")).toBeDefined();
    expect(button(root, "Next")?.props.isDisabled).toBe(true);
    await click(button(root, "Previous"));
    expect(query(lists(fake)[2]?.path).cursor).toBeUndefined();
    expect(textOf(root)).toContain("Page 1");
  });

  it("opens the signed receipt from a row", async () => {
    const { root, fake } = await mount({
      [`GET /panel/v1/receipts/${RECEIPT_ID}`]: [json(200, receipt())],
    });
    await click(button(root, receiptSummary().auditId));
    expect(fake.requests.some((r) => r.path === `/panel/v1/receipts/${RECEIPT_ID}`)).toBe(true);
    const modal = byType(root, "Modal")[0];
    expect(modal?.props.label).toBe("NEXUS receipt");
    expect(textOf(modal ?? root)).toContain("Signed with Ed25519");
    await click(button(modal ?? root, "Close"));
    expect(byType(root, "Modal")).toHaveLength(0);
  });

  it("shows a broken ledger plainly and checks again on request", async () => {
    const { root, fake } = await mount({ [VERIFY]: [json(200, broken), json(200, verified)] });
    expect(sectionTitles(root)).toContain("Ledger check failed");
    expect(textOf(root)).toContain("Hash mismatch.");
    await click(button(root, "Check again"));
    expect(fake.requests.filter((r) => r.path === "/panel/v1/ledger/verify")).toHaveLength(2);
    expect(sectionTitles(root)).toContain("Ledger verified");
  });

  it("rolls up by fix version", async () => {
    const { root, fake } = await mount({
      [ROLLUP]: [json(200, rollup), json(200, { ...rollup, fixVersion: "2.3" })],
    });
    await type(byId(root, "nexus-rollup-version"), " 2.3 ");
    await click(button(root, "Show roll-up"));
    const last = fake.requests.filter((r) => r.path.startsWith("/panel/v1/rollup")).at(-1);
    expect(query(last?.path)).toEqual({ projectKey: "DEMO", fixVersion: "2.3" });
    expect(textOf(root)).toContain("Release 2.3 in DEMO");
  });
});
