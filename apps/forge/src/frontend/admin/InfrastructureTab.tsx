// Infrastructure: node health from the fleet (through C2), enrolment tokens whose install
// command is shown once and kept only in this component's state, the shared sandbox and the demo
// project. Every action is authorised by the cloud (Jira admins only).
import {
  Button,
  Code,
  CodeBlock,
  DynamicTable,
  Heading,
  Inline,
  LoadingButton,
  Lozenge,
  SectionMessage,
  Stack,
  Text,
  Tooltip,
  User,
  UserPicker,
} from "@forge/react";
import type { EnrolmentTokenResponse, NodeInfo, SiteSettings } from "@nexus/contracts";
import { useState } from "react";
import type { AttachResult, C2Client } from "../../shared/c2-client";
import { buildDemoRequest } from "../../viewmodels/demo";
import { describeError, type ErrorView } from "../../viewmodels/errors";
import { formatDateTime, plural, type TimeOptions } from "../../viewmodels/format";
import {
  buildEnrolmentRequest,
  type EnrolmentDraft,
  enrolmentView,
  fleetSummary,
  newEnrolmentDraft,
  nodeRow,
  pickRegion,
  TTL_HOURS,
} from "../../viewmodels/nodes";
import { ErrorBanner } from "../components/common";
import { accountIdOf, Problems, SelectField, TextField } from "./fields";

const NODE_HEAD = {
  cells: [
    { key: "name", content: "Server" },
    { key: "kind", content: "Kind" },
    { key: "status", content: "Status" },
    { key: "heartbeat", content: "Last heartbeat" },
    { key: "load", content: "Load" },
    { key: "region", content: "Region" },
    { key: "zone", content: "Grid zone" },
    { key: "environments", content: "Environments" },
    { key: "agent", content: "Agent version" },
    { key: "services", content: "Running" },
  ],
};

function NodesSection({
  nodes,
  loading,
  error,
  viewer,
  nowMs,
  onRefresh,
}: {
  nodes: NodeInfo[] | null;
  loading: boolean;
  error: ErrorView | null;
  viewer: TimeOptions;
  nowMs: number;
  onRefresh: () => void;
}) {
  const rows = nodes ? nodes.map((n) => nodeRow(n, { ...viewer, nowMs })) : [];
  const summary = nodes ? fleetSummary(nodes) : null;
  return (
    <Stack space="space.100">
      <Heading size="small">Servers</Heading>
      <Inline space="space.100" alignBlock="center" shouldWrap>
        {summary ? <Text>{summary.text}</Text> : null}
        <LoadingButton appearance="default" isLoading={loading} onClick={onRefresh}>
          Refresh
        </LoadingButton>
      </Inline>
      {error ? <ErrorBanner error={error} onRetry={onRefresh} /> : null}
      {nodes && nodes.length === 0 ? (
        <Text color="color.text.subtle">
          No servers yet. Enrol one below, or attach the sandbox to try NEXUS.
        </Text>
      ) : null}
      {rows.length > 0 ? (
        <DynamicTable
          caption="Node health"
          head={NODE_HEAD}
          isLoading={loading}
          rows={rows.map((r) => ({
            key: r.nodeId,
            cells: [
              { key: "name", content: <Text>{r.name}</Text> },
              { key: "kind", content: <Text>{r.kind}</Text> },
              {
                key: "status",
                content: <Lozenge appearance={r.status.appearance}>{r.status.text}</Lozenge>,
              },
              {
                key: "heartbeat",
                content: (
                  <Tooltip content={r.lastHeartbeatFull}>
                    <Text>{r.lastHeartbeat}</Text>
                  </Tooltip>
                ),
              },
              { key: "load", content: <Text>{r.load}</Text> },
              { key: "region", content: <Text>{r.region}</Text> },
              { key: "zone", content: <Text>{r.zone}</Text> },
              { key: "environments", content: <Text>{r.environments}</Text> },
              { key: "agent", content: <Text>{r.agentVersion}</Text> },
              { key: "services", content: <Text>{r.services}</Text> },
            ],
          }))}
        />
      ) : null}
    </Stack>
  );
}

function EnrolSection({
  settings,
  client,
  viewer,
}: {
  settings: SiteSettings | null;
  client: Pick<C2Client, "createEnrolmentToken">;
  viewer: TimeOptions;
}) {
  const regions = settings?.regions ?? [];
  const envNames = (settings?.environments ?? []).map((e) => e.name).filter((n) => n.length > 0);
  const [draft, setDraft] = useState<EnrolmentDraft>(() => newEnrolmentDraft(regions));
  const [problems, setProblems] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<ErrorView | null>(null);
  // The response holds a one-time token: kept in memory only, never logged or stored.
  const [result, setResult] = useState<EnrolmentTokenResponse | null>(null);

  const firstRegion = regions[0]?.name ?? "";
  if (!draft.region && firstRegion) setDraft(pickRegion(draft, firstRegion, regions));

  async function create() {
    const built = buildEnrolmentRequest(draft);
    setProblems(built.problems);
    if (!built.request) return;
    setBusy(true);
    setError(null);
    try {
      setResult(await client.createEnrolmentToken(built.request));
    } catch (err) {
      setError(describeError(err, "enrol"));
    } finally {
      setBusy(false);
    }
  }

  const view = result ? enrolmentView(result, viewer) : null;
  return (
    <Stack space="space.150">
      <Heading size="small">Enrol a server</Heading>
      <Text color="color.text.subtle">
        Creates a one-time token for the NEXUS node agent. Run the command it gives you on the
        server to install the agent and enrol it.
      </Text>
      {view ? (
        <SectionMessage appearance="warning" title="Install command (shown once)">
          <Stack space="space.100">
            <Text>{view.warning}</Text>
            <CodeBlock text={view.installCommand} />
            <Inline space="space.100" alignBlock="center" shouldWrap>
              <Text weight="medium">CA fingerprint</Text>
              <Code>{view.caFingerprint}</Code>
            </Inline>
            <Inline space="space.100" alignBlock="center" shouldWrap>
              <Text weight="medium">Fleet</Text>
              <Text>{view.fleetUrl}</Text>
            </Inline>
            <Text>{`The token expires ${view.expires}.`}</Text>
            <Inline space="space.100">
              <Button appearance="primary" onClick={() => setResult(null)}>
                Done, I copied it
              </Button>
            </Inline>
          </Stack>
        </SectionMessage>
      ) : (
        <Stack space="space.100">
          <Inline space="space.200" alignBlock="start" shouldWrap>
            <TextField
              id="nexus-enrol-name"
              label="Server name (optional)"
              value={draft.name}
              placeholder="eu-1-a"
              onChange={(v) => setDraft({ ...draft, name: v })}
            />
            <SelectField
              id="nexus-enrol-region"
              label="Region"
              options={regions.map((r) => ({ label: r.name, value: r.name }))}
              value={draft.region}
              onChange={(v) => setDraft(pickRegion(draft, v, regions))}
            />
            <TextField
              id="nexus-enrol-zone"
              label="Grid zone"
              value={draft.gridZone}
              placeholder="DE"
              onChange={(v) => setDraft({ ...draft, gridZone: v.trim().toUpperCase() })}
            />
            <SelectField
              id="nexus-enrol-ttl"
              label="Token lasts"
              options={TTL_HOURS.map((h) => ({ label: plural(h, "hour"), value: String(h) }))}
              value={String(draft.ttlHours)}
              onChange={(v) => setDraft({ ...draft, ttlHours: Number(v) })}
            />
          </Inline>
          <SelectField
            id="nexus-enrol-environment"
            label="Environment this server runs"
            hint="One per server: NEXUS keeps environments on separate servers."
            options={envNames.map((n) => ({ label: n, value: n }))}
            value={draft.environments[0] ?? ""}
            onChange={(v) => setDraft({ ...draft, environments: v ? [v] : [] })}
          />
          <Problems messages={problems} />
          {error ? <ErrorBanner error={error} onDismiss={() => setError(null)} /> : null}
          <Inline space="space.100">
            <LoadingButton
              appearance="primary"
              isLoading={busy}
              isDisabled={!settings}
              onClick={() => void create()}
            >
              Create enrolment token
            </LoadingButton>
          </Inline>
        </Stack>
      )}
    </Stack>
  );
}

function SandboxSection({
  settings,
  client,
  viewer,
  onAttached,
}: {
  settings: SiteSettings | null;
  client: Pick<C2Client, "attachSandbox">;
  viewer: TimeOptions;
  onAttached: (result: AttachResult) => void;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<ErrorView | null>(null);
  const sandbox = settings?.sandbox ?? null;

  async function attach() {
    setBusy(true);
    setError(null);
    try {
      onAttached(await client.attachSandbox());
    } catch (err) {
      setError(describeError(err, "sandbox"));
    } finally {
      setBusy(false);
    }
  }

  return (
    <Stack space="space.100">
      <Heading size="small">Sandbox</Heading>
      <Text color="color.text.subtle">
        A shared test server run by NEXUS for trying the app before you enrol your own. It is for
        development only, not for real work.
      </Text>
      {sandbox ? (
        <Inline space="space.100" alignBlock="center" shouldWrap>
          <Lozenge appearance={sandbox.attached ? "new" : "default"}>
            {sandbox.attached ? "Attached (development)" : "Not attached"}
          </Lozenge>
          {sandbox.attachedAt ? (
            <Text color="color.text.subtle">{`since ${formatDateTime(sandbox.attachedAt, viewer)}`}</Text>
          ) : null}
        </Inline>
      ) : null}
      {sandbox?.lastError ? (
        <Text color="color.text.danger">{`The last attempt failed: ${sandbox.lastError}`}</Text>
      ) : null}
      {error ? (
        <ErrorBanner error={error} onRetry={() => void attach()} onDismiss={() => setError(null)} />
      ) : null}
      {sandbox && !sandbox.attached ? (
        <Inline space="space.100">
          <LoadingButton appearance="default" isLoading={busy} onClick={() => void attach()}>
            Attach sandbox
          </LoadingButton>
        </Inline>
      ) : null}
    </Stack>
  );
}

function DemoSection({
  settings,
  client,
  onAttached,
}: {
  settings: SiteSettings | null;
  client: Pick<C2Client, "attachDemo">;
  onAttached: (result: AttachResult) => void;
}) {
  const [projectKey, setProjectKey] = useState("");
  const [approver, setApprover] = useState<string | null>(null);
  const [problems, setProblems] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<ErrorView | null>(null);
  const current = settings?.demo ?? null;

  async function attach() {
    const built = buildDemoRequest(projectKey, approver);
    setProblems(built.problems);
    if (!built.request) return;
    setBusy(true);
    setError(null);
    try {
      onAttached(await client.attachDemo(built.request));
    } catch (err) {
      setError(describeError(err, "demo"));
    } finally {
      setBusy(false);
    }
  }

  return (
    <Stack space="space.100">
      <Heading size="small">Demo project</Heading>
      <SectionMessage appearance="information" title="What this does">
        <Text>
          It tells NEXUS which existing Jira project and approver to use for the demo. This version
          doesn't create the project, sample work items or Confluence pages, so create the project
          in Jira first.
        </Text>
      </SectionMessage>
      {current?.projectKey ? (
        <Inline space="space.100" alignBlock="center" shouldWrap>
          <Lozenge appearance="new">{`Demo in ${current.projectKey}`}</Lozenge>
          {current.approverAccountId ? <User accountId={current.approverAccountId} /> : null}
        </Inline>
      ) : (
        <Text color="color.text.subtle">No demo project yet.</Text>
      )}
      <Inline space="space.200" alignBlock="start" shouldWrap>
        <TextField
          id="nexus-demo-project"
          label="Project key"
          value={projectKey}
          placeholder="DEMO"
          maxLength={10}
          onChange={(v) => setProjectKey(v.trim().toUpperCase())}
        />
        <Stack space="space.050">
          <UserPicker
            name="nexus-demo-approver"
            label="Approver"
            placeholder="Search by name"
            onChange={(user: unknown) => setApprover(accountIdOf(user) || null)}
          />
          {approver ? <User accountId={approver} /> : null}
        </Stack>
      </Inline>
      <Problems messages={problems} />
      {error ? <ErrorBanner error={error} onDismiss={() => setError(null)} /> : null}
      <Inline space="space.100">
        <LoadingButton
          appearance="default"
          isLoading={busy}
          isDisabled={!settings}
          onClick={() => void attach()}
        >
          Attach demo project
        </LoadingButton>
      </Inline>
    </Stack>
  );
}

export interface InfrastructureTabProps {
  settings: SiteSettings | null;
  nodes: NodeInfo[] | null;
  nodesLoading: boolean;
  nodesError: ErrorView | null;
  client: Pick<C2Client, "createEnrolmentToken" | "attachSandbox" | "attachDemo">;
  viewer: TimeOptions;
  nowMs: number;
  onRefreshNodes: () => void;
  onAttached: (result: AttachResult) => void;
}

export function InfrastructureTab(props: InfrastructureTabProps) {
  const { settings, client, viewer, onAttached } = props;
  return (
    <Stack space="space.400">
      <NodesSection
        nodes={props.nodes}
        loading={props.nodesLoading}
        error={props.nodesError}
        viewer={viewer}
        nowMs={props.nowMs}
        onRefresh={props.onRefreshNodes}
      />
      <EnrolSection settings={settings} client={client} viewer={viewer} />
      <SandboxSection settings={settings} client={client} viewer={viewer} onAttached={onAttached} />
      <DemoSection settings={settings} client={client} onAttached={onAttached} />
    </Stack>
  );
}
