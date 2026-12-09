// The admin page with the real reconciler and C2 client over a routed fake transport.
import { describe, expect, it } from "vitest";
import { AdminPage } from "../../src/frontend/admin/AdminPage";
import { createC2Client } from "../../src/shared/c2-client";
import { nodeInfo, RECEIPT_ID, receipt, receiptSummary, siteSettings, UTC } from "../fixtures";
import { type Answer, errorBody, json, routedTransport } from "../helpers/fake-transport";
import {
  button,
  byId,
  byType,
  change,
  click,
  type ForgeNode,
  findAll,
  manualScheduler,
  render,
  settle,
  textOf,
  type,
} from "./render";

const SETTINGS = "GET /panel/v1/settings";
const NODES = "GET /panel/v1/nodes";
// Not a real token: the cloud's one-time enrolment token is opaque to the app.
const PLACEHOLDER_TOKEN = "test-token-placeholder";

async function mountAdmin(routes: Record<string, Answer[]>) {
  const fake = routedTransport({
    [SETTINGS]: [json(200, siteSettings())],
    [NODES]: [json(200, { items: [nodeInfo()] })],
    ...routes,
  });
  const clock = manualScheduler();
  const root = await render(
    <AdminPage
      client={createC2Client({ transport: fake.transport })}
      viewer={UTC}
      scheduler={clock.scheduler}
    />,
  );
  await settle();
  return { root, fake };
}

const sectionTitles = (root: ForgeNode) =>
  byType(root, "SectionMessage").map((s) => String(s.props.title ?? ""));

const holds = (root: ForgeNode, value: string) =>
  findAll(root, (n) =>
    Object.values(n.props).some((v) => typeof v === "string" && v.includes(value)),
  ).length > 0;

const named = (root: ForgeNode, type: string, name: string) =>
  findAll(root, (n) => n.type === type && n.props.name === name)[0];

describe("AdminPage", () => {
  it("loads settings and node health into the tabs", async () => {
    const { root, fake } = await mountAdmin({});
    expect(fake.unexpected).toEqual([]);
    expect(byType(root, "Tab").map(textOf)).toEqual(["Settings", "Infrastructure", "Integrations"]);
    expect(byId(root, "nexus-settings-timezone")?.props.value).toBe("Europe/Berlin");
    expect(byId(root, "nexus-env-1-aliases")?.props.value).toBe("prod, live");
    expect(textOf(root)).toContain("eu-1-a");
    expect(button(root, "Save settings")?.props.isDisabled).toBe(true);
  });

  it("saves the draft with the version it was read at", async () => {
    const saved = siteSettings({ version: 4, timeZone: "Asia/Kolkata" });
    const { root, fake } = await mountAdmin({ "PUT /panel/v1/settings": [json(200, saved)] });
    await type(byId(root, "nexus-settings-timezone"), "Asia/Kolkata");
    expect(button(root, "Save settings")?.props.isDisabled).toBe(false);
    await click(button(root, "Save settings"));
    const put = fake.requests.find((r) => r.method === "PUT");
    expect(put?.path).toBe("/panel/v1/settings");
    expect(put?.body).toMatchObject({ version: 3, timeZone: "Asia/Kolkata" });
    expect(textOf(root)).toContain("Saved as version 4.");
    expect(button(root, "Save settings")?.props.isDisabled).toBe(true);
  });

  it("asks for a reload when someone else saved first, then drops the local edit", async () => {
    const theirs = siteSettings({ version: 5, timeZone: "America/New_York" });
    const { root, fake } = await mountAdmin({
      [SETTINGS]: [json(200, siteSettings()), json(200, theirs)],
      "PUT /panel/v1/settings": [
        errorBody(409, "CONFLICT", "Stale version.", { reason: "stale_version" }),
      ],
    });
    await type(byId(root, "nexus-settings-timezone"), "Asia/Kolkata");
    await click(button(root, "Save settings"));
    expect(sectionTitles(root)).toContain("Settings changed elsewhere");
    await click(button(root, "Reload"));
    const loads = fake.requests.filter(
      (r) => r.method === "GET" && r.path === "/panel/v1/settings",
    );
    expect(loads).toHaveLength(2);
    expect(byId(root, "nexus-settings-timezone")?.props.value).toBe("America/New_York");
    expect(sectionTitles(root)).not.toContain("Settings changed elsewhere");
    expect(button(root, "Save settings")?.props.isDisabled).toBe(true);
    expect(fake.unexpected).toEqual([]);
  });

  it("won't save settings that break the rules", async () => {
    const { root, fake } = await mountAdmin({});
    await type(byId(root, "nexus-env-0-name"), "x");
    expect(sectionTitles(root)).toContain("Fix these before saving");
    expect(textOf(root)).toContain(
      "Use 2 to 32 lowercase letters, digits or dashes, starting with a letter.",
    );
    expect(button(root, "Save settings")?.props.isDisabled).toBe(true);
    expect(fake.requests.some((r) => r.method === "PUT")).toBe(false);
  });

  it("creates an enrolment token and shows the install command only once", async () => {
    const token = {
      token: PLACEHOLDER_TOKEN,
      expiresAt: "2026-12-08T11:02:00Z",
      fleetUrl: "https://fleet.example.com",
      caFingerprint: `sha256:${"ab".repeat(32)}`,
      installCommand: `nexus-node enrol --fleet https://fleet.example.com --token ${PLACEHOLDER_TOKEN}`,
    };
    const { root, fake } = await mountAdmin({
      "POST /panel/v1/nodes/enrolment-tokens": [json(201, token)],
    });
    await click(button(root, "Create enrolment token"));
    expect(textOf(root)).toContain("Pick the environment this server runs.");
    expect(fake.requests.some((r) => r.method === "POST")).toBe(false);

    await change(byId(root, "nexus-enrol-environment"), { label: "staging", value: "staging" });
    await click(button(root, "Create enrolment token"));
    const post = fake.requests.find((r) => r.method === "POST");
    expect(post?.path).toBe("/panel/v1/nodes/enrolment-tokens");
    expect(post?.body).toEqual({
      ttlSec: 3600,
      region: "eu-1",
      gridZone: "DE",
      environments: ["staging"],
    });
    expect(post?.headers["idempotency-key"]).toBeTruthy();
    expect(byType(root, "CodeBlock")[0]?.props.text).toBe(token.installCommand);
    expect(textOf(root)).toContain(token.caFingerprint);
    expect(sectionTitles(root)).toContain("Install command (shown once)");

    await click(button(root, "Done, I copied it"));
    expect(byType(root, "CodeBlock")).toHaveLength(0);
    expect(holds(root, PLACEHOLDER_TOKEN)).toBe(false);
  });

  it("says when the fleet is down", async () => {
    const { root } = await mountAdmin({ [NODES]: [errorBody(502, "UPSTREAM", "Fleet down.")] });
    expect(sectionTitles(root)).toContain("Fleet unavailable");
    expect(textOf(root)).toContain("The fleet service isn't answering");
  });

  it("attaches the sandbox and labels it as development", async () => {
    const detached = siteSettings({
      sandbox: { attached: false, attachedAt: null, lastError: null },
    });
    const attached = siteSettings({
      version: 4,
      sandbox: { attached: true, attachedAt: "2026-12-08T10:01:00Z", lastError: null },
    });
    const { root, fake } = await mountAdmin({
      [SETTINGS]: [json(200, detached)],
      [NODES]: [json(200, { items: [] })],
      "POST /panel/v1/sandbox/attach": [json(200, { settings: attached, nodes: [nodeInfo()] })],
    });
    expect(textOf(root)).toContain("No servers yet.");
    await click(button(root, "Attach sandbox"));
    expect(fake.requests.find((r) => r.method === "POST")?.path).toBe("/panel/v1/sandbox/attach");
    expect(textOf(root)).toContain("Attached (development)");
    expect(textOf(root)).toContain("eu-1-a");
    expect(button(root, "Attach sandbox")).toBeUndefined();
  });

  it("attaches a demo project with the approver's account ID only", async () => {
    const after = siteSettings({
      version: 4,
      demo: { projectKey: "DEMO", approverAccountId: "acc-demo" },
    });
    const { root, fake } = await mountAdmin({
      "POST /panel/v1/demo/attach": [json(200, { settings: after, nodes: [nodeInfo()] })],
    });
    await type(byId(root, "nexus-demo-project"), "demo");
    await change(named(root, "UserPicker", "nexus-demo-approver"), {
      id: "acc-demo",
      name: "Dee Mo",
      email: "dee@example.com",
      avatarUrl: "",
      type: "user",
    });
    await click(button(root, "Attach demo project"));
    const post = fake.requests.find((r) => r.method === "POST");
    expect(post?.path).toBe("/panel/v1/demo/attach");
    expect(post?.body).toEqual({ projectKey: "DEMO", approverAccountId: "acc-demo" });
    expect(textOf(root)).toContain("Demo in DEMO");
    expect(holds(root, "dee@example.com")).toBe(false);
  });

  it("lists integrations and labels local implementations when the tab opens", async () => {
    const { root, fake } = await mountAdmin({
      "GET /panel/v1/deployments": [json(200, { items: [receiptSummary()], nextCursor: null })],
      [`GET /panel/v1/receipts/${RECEIPT_ID}`]: [json(200, receipt())],
    });
    expect(fake.requests.some((r) => r.path.startsWith("/panel/v1/deployments"))).toBe(false);
    await change(byType(root, "Tabs")[0], 2);
    const list = fake.requests.find((r) => r.path.startsWith("/panel/v1/deployments"));
    expect(list?.path).toBe("/panel/v1/deployments?limit=1");
    const text = textOf(root);
    expect(text).toContain("NEXUS service (Forge Remote)");
    expect(text).toContain("Local implementation");
    expect(text).toContain("Teamwork Graph connector");
    expect(fake.unexpected).toEqual([]);
  });
});
