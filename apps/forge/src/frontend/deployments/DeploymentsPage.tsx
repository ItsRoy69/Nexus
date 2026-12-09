// The Deployments project page. Receipts come live from C2 /deployments, which checks the viewer
// may see the project; filters, cursor paging, the fix-version roll-up and the ledger check all
// go through the cloud. Ticket-derived text is shown as text only.
import {
  Button,
  DatePicker,
  DynamicTable,
  EmptyState,
  Heading,
  Inline,
  Label,
  Link,
  List,
  ListItem,
  LoadingButton,
  Lozenge,
  SectionMessage,
  Select,
  Spinner,
  Stack,
  Text,
  Textfield,
  User,
} from "@forge/react";
import type { ChainVerification, PageOf, ReceiptSummary, Rollup } from "@nexus/contracts";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { C2Client } from "../../shared/c2-client";
import {
  type DeploymentFilterDraft,
  type DeploymentRow,
  deploymentRow,
  EMPTY_FILTERS,
  filtersToQuery,
  hasFilters,
  issueLink,
  OUTCOMES,
  parseOutcome,
  rollupView,
  verificationView,
} from "../../viewmodels/deployments";
import { describeError, type ErrorView } from "../../viewmodels/errors";
import type { TimeOptions } from "../../viewmodels/format";
import { outcomeLabel } from "../../viewmodels/labels";
import { ErrorBanner } from "../components/common";
import { ReceiptModal } from "../components/ReceiptModal";

export const PAGE_SIZE = 25;
const FIX_VERSION_MAX = 255;

export interface DeploymentsPageProps {
  projectKey: string;
  /** The site's own URL from the Forge context, for links to work items. */
  siteUrl: string | null;
  client: C2Client;
  viewer: TimeOptions;
}

interface Query {
  filters: DeploymentFilterDraft;
  /** The cursor that loads each page seen so far; page 0 has none. */
  cursors: Array<string | null>;
  page: number;
}

interface Option {
  label: string;
  value: string;
}

const OUTCOME_OPTIONS: Option[] = [
  { label: "Any outcome", value: "" },
  ...OUTCOMES.map((o) => ({ label: outcomeLabel(o).text, value: o })),
];

const HEAD = {
  cells: [
    { key: "when", content: "When" },
    { key: "issue", content: "Work item" },
    { key: "action", content: "Action" },
    { key: "service", content: "Service" },
    { key: "environment", content: "Environment" },
    { key: "version", content: "Version" },
    { key: "outcome", content: "Outcome" },
    { key: "approvedBy", content: "Approved by" },
    { key: "region", content: "Region" },
    { key: "carbon", content: "Carbon" },
    { key: "receipt", content: "Receipt" },
  ],
};

// Cells hold host components only: DynamicTable serialises its rows for the bridge.
function tableRow(row: DeploymentRow, siteUrl: string | null, open: (id: string) => void) {
  const href = issueLink(siteUrl, row.issueKey);
  return {
    key: row.receiptId,
    cells: [
      { key: "when", content: <Text>{row.when}</Text> },
      {
        key: "issue",
        content: href ? <Link href={href}>{row.issueKey}</Link> : <Text>{row.issueKey}</Text>,
      },
      { key: "action", content: <Text>{row.action}</Text> },
      { key: "service", content: <Text>{row.service}</Text> },
      { key: "environment", content: <Text>{row.environment}</Text> },
      { key: "version", content: <Text>{row.version}</Text> },
      {
        key: "outcome",
        content: (
          <Inline space="space.050" shouldWrap>
            <Lozenge appearance={row.outcome.appearance}>{row.outcome.text}</Lozenge>
            {row.sample ? <Lozenge appearance="new">Sample</Lozenge> : null}
          </Inline>
        ),
      },
      {
        key: "approvedBy",
        content:
          row.approvedBy === null ? (
            <Text>—</Text>
          ) : row.approvedBy === "nexus" ? (
            <Text>NEXUS (policy)</Text>
          ) : (
            <User accountId={row.approvedBy} />
          ),
      },
      { key: "region", content: <Text>{row.region}</Text> },
      { key: "carbon", content: <Text>{row.carbon}</Text> },
      {
        key: "receipt",
        content: (
          <Button appearance="subtle" spacing="compact" onClick={() => open(row.receiptId)}>
            {row.auditId}
          </Button>
        ),
      },
    ],
  };
}

function LedgerStatus({
  client,
  viewer,
}: {
  client: Pick<C2Client, "verifyLedger">;
  viewer: TimeOptions;
}) {
  const [result, setResult] = useState<ChainVerification | null>(null);
  const [error, setError] = useState<ErrorView | null>(null);
  const [busy, setBusy] = useState(true);
  const seq = useRef(0);

  const verify = useCallback(async () => {
    seq.current += 1;
    const mine = seq.current;
    setBusy(true);
    try {
      const v = await client.verifyLedger();
      if (mine !== seq.current) return;
      setResult(v);
      setError(null);
    } catch (err) {
      if (mine !== seq.current) return;
      setError(describeError(err, "verify"));
    } finally {
      if (mine === seq.current) setBusy(false);
    }
  }, [client]);

  useEffect(() => {
    void verify();
  }, [verify]);

  const view = result ? verificationView(result, viewer) : null;
  return (
    <Stack space="space.100">
      <Heading size="small">Ledger</Heading>
      {error ? <ErrorBanner error={error} onRetry={() => void verify()} /> : null}
      {view ? (
        <SectionMessage appearance={view.appearance} title={view.title}>
          <Stack space="space.050">
            <Text>{view.message}</Text>
            <Text color="color.text.subtle">{view.checked}</Text>
          </Stack>
        </SectionMessage>
      ) : busy ? (
        <Spinner label="Checking the ledger" />
      ) : null}
      <Inline space="space.100">
        <LoadingButton appearance="default" isLoading={busy} onClick={() => void verify()}>
          Check again
        </LoadingButton>
      </Inline>
    </Stack>
  );
}

function RollupSection({
  client,
  projectKey,
  viewer,
}: {
  client: Pick<C2Client, "getRollup">;
  projectKey: string;
  viewer: TimeOptions;
}) {
  const [fixVersion, setFixVersion] = useState("");
  const [rollup, setRollup] = useState<Rollup | null>(null);
  const [error, setError] = useState<ErrorView | null>(null);
  const [busy, setBusy] = useState(true);
  const seq = useRef(0);

  const load = useCallback(
    async (version: string | null) => {
      seq.current += 1;
      const mine = seq.current;
      setBusy(true);
      try {
        const r = await client.getRollup(projectKey, version);
        if (mine !== seq.current) return;
        setRollup(r);
        setError(null);
      } catch (err) {
        if (mine !== seq.current) return;
        setError(describeError(err, "rollup"));
      } finally {
        if (mine === seq.current) setBusy(false);
      }
    },
    [client, projectKey],
  );

  useEffect(() => {
    void load(null);
  }, [load]);

  const show = () => void load(fixVersion.trim().slice(0, FIX_VERSION_MAX) || null);
  const view = rollup ? rollupView(rollup, viewer) : null;

  return (
    <Stack space="space.100">
      <Heading size="small">Roll-up by fix version</Heading>
      <Inline space="space.100" alignBlock="end" shouldWrap>
        <Stack space="space.050">
          <Label labelFor="nexus-rollup-version">Fix version</Label>
          <Textfield
            id="nexus-rollup-version"
            value={fixVersion}
            maxLength={FIX_VERSION_MAX}
            placeholder="All requests"
            onChange={(e) => setFixVersion(String(e.target.value ?? ""))}
          />
        </Stack>
        <LoadingButton appearance="default" isLoading={busy} onClick={show}>
          Show roll-up
        </LoadingButton>
      </Inline>
      {error ? <ErrorBanner error={error} onRetry={show} /> : null}
      {view ? (
        <Stack space="space.100">
          <Text weight="medium">{view.title}</Text>
          {view.empty ? (
            <Text color="color.text.subtle">No requests yet.</Text>
          ) : (
            <Stack space="space.100">
              <Inline space="space.200" shouldWrap>
                {view.totals.map((t) => (
                  <Text key={t.label}>
                    {t.label}: {t.value}
                  </Text>
                ))}
              </Inline>
              {view.services.length > 0 ? (
                <DynamicTable
                  caption="Latest result per service and environment"
                  head={{
                    cells: [
                      { key: "service", content: "Service" },
                      { key: "environment", content: "Environment" },
                      { key: "version", content: "Version" },
                      { key: "outcome", content: "Outcome" },
                      { key: "at", content: "When" },
                    ],
                  }}
                  rows={view.services.map((s) => ({
                    key: s.key,
                    cells: [
                      { key: "service", content: <Text>{s.service}</Text> },
                      { key: "environment", content: <Text>{s.environment}</Text> },
                      { key: "version", content: <Text>{s.version}</Text> },
                      {
                        key: "outcome",
                        content: (
                          <Lozenge appearance={s.outcome.appearance}>{s.outcome.text}</Lozenge>
                        ),
                      },
                      { key: "at", content: <Text>{s.at}</Text> },
                    ],
                  }))}
                />
              ) : null}
            </Stack>
          )}
        </Stack>
      ) : null}
    </Stack>
  );
}

export function DeploymentsPage({ projectKey, siteUrl, client, viewer }: DeploymentsPageProps) {
  const [draft, setDraft] = useState<DeploymentFilterDraft>(EMPTY_FILTERS);
  const [problems, setProblems] = useState<string[]>([]);
  const [query, setQuery] = useState<Query>({ filters: EMPTY_FILTERS, cursors: [null], page: 0 });
  const [result, setResult] = useState<PageOf<ReceiptSummary> | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<ErrorView | null>(null);
  const [receiptId, setReceiptId] = useState<string | null>(null);
  const seq = useRef(0);

  const loadPage = useCallback(
    async (q: Query) => {
      seq.current += 1;
      const mine = seq.current;
      const { filter } = filtersToQuery(
        projectKey,
        q.filters,
        viewer.timeZone,
        q.cursors[q.page] ?? null,
        PAGE_SIZE,
      );
      setLoading(true);
      setError(null);
      try {
        const page = await client.listDeployments(filter);
        if (mine !== seq.current) return;
        setResult(page);
      } catch (err) {
        if (mine !== seq.current) return;
        setError(describeError(err, "deployments"));
      } finally {
        if (mine === seq.current) setLoading(false);
      }
    },
    [client, projectKey, viewer.timeZone],
  );

  useEffect(() => {
    void loadPage(query);
  }, [loadPage, query]);

  const rows = useMemo(
    () =>
      result
        ? result.items.map((s) => tableRow(deploymentRow(s, viewer), siteUrl, setReceiptId))
        : [],
    [result, viewer, siteUrl],
  );

  const set = <K extends keyof DeploymentFilterDraft>(key: K, value: DeploymentFilterDraft[K]) =>
    setDraft((d) => ({ ...d, [key]: value }));

  const apply = () => {
    const check = filtersToQuery(projectKey, draft, viewer.timeZone);
    setProblems(check.problems);
    if (check.problems.length > 0) return;
    setQuery({ filters: draft, cursors: [null], page: 0 });
  };
  const clear = () => {
    setDraft(EMPTY_FILTERS);
    setProblems([]);
    setQuery({ filters: EMPTY_FILTERS, cursors: [null], page: 0 });
  };
  const next = () => {
    const cursor = result?.nextCursor;
    if (!cursor) return;
    setQuery((q) => ({
      filters: q.filters,
      cursors: [...q.cursors.slice(0, q.page + 1), cursor],
      page: q.page + 1,
    }));
  };
  const previous = () => setQuery((q) => (q.page === 0 ? q : { ...q, page: q.page - 1 }));
  const reload = () => setQuery((q) => ({ ...q }));

  const outcome = OUTCOME_OPTIONS.find((o) => o.value === draft.outcome) ?? OUTCOME_OPTIONS[0];

  return (
    <Stack space="space.300">
      <Stack space="space.100">
        <Heading size="medium">Deployments</Heading>
        <Text color="color.text.subtle">
          Every request NEXUS handled in {projectKey}, with its signed receipt.
        </Text>
      </Stack>

      <Stack space="space.100">
        <Inline space="space.200" alignBlock="end" shouldWrap>
          <Stack space="space.050">
            <Label labelFor="nexus-filter-service">Service</Label>
            <Textfield
              id="nexus-filter-service"
              value={draft.service}
              placeholder="checkout"
              onChange={(e) => set("service", String(e.target.value ?? ""))}
            />
          </Stack>
          <Stack space="space.050">
            <Label labelFor="nexus-filter-environment">Environment</Label>
            <Textfield
              id="nexus-filter-environment"
              value={draft.environment}
              placeholder="production"
              onChange={(e) => set("environment", String(e.target.value ?? ""))}
            />
          </Stack>
          <Stack space="space.050">
            <Label labelFor="nexus-filter-outcome">Outcome</Label>
            <Select
              inputId="nexus-filter-outcome"
              options={OUTCOME_OPTIONS}
              value={outcome}
              onChange={(o: Option | null) => set("outcome", parseOutcome(o?.value))}
            />
          </Stack>
          <Stack space="space.050">
            <Label labelFor="nexus-filter-from">From</Label>
            <DatePicker
              id="nexus-filter-from"
              value={draft.from}
              onChange={(v) => set("from", v ?? "")}
            />
          </Stack>
          <Stack space="space.050">
            <Label labelFor="nexus-filter-to">To</Label>
            <DatePicker
              id="nexus-filter-to"
              value={draft.to}
              onChange={(v) => set("to", v ?? "")}
            />
          </Stack>
        </Inline>
        <Inline space="space.100">
          <Button appearance="primary" onClick={apply}>
            Apply filters
          </Button>
          <Button appearance="subtle" onClick={clear}>
            Clear
          </Button>
        </Inline>
        {problems.length > 0 ? (
          <SectionMessage appearance="warning" title="Check the filters">
            <List type="unordered">
              {problems.map((p) => (
                <ListItem key={p}>
                  <Text>{p}</Text>
                </ListItem>
              ))}
            </List>
          </SectionMessage>
        ) : null}
      </Stack>

      {error ? <ErrorBanner error={error} onRetry={reload} /> : null}

      {!loading && result && result.items.length === 0 ? (
        <EmptyState
          header="No deployments match"
          description={
            hasFilters(query.filters)
              ? "Nothing matches these filters. Clear them to see every request."
              : "NEXUS hasn't handled a request in this project yet."
          }
        />
      ) : (
        <DynamicTable caption="Requests and receipts" head={HEAD} rows={rows} isLoading={loading} />
      )}

      <Inline space="space.100" alignBlock="center">
        <Button appearance="default" isDisabled={loading || query.page === 0} onClick={previous}>
          Previous
        </Button>
        <Text>Page {query.page + 1}</Text>
        <Button appearance="default" isDisabled={loading || !result?.nextCursor} onClick={next}>
          Next
        </Button>
      </Inline>

      <RollupSection client={client} projectKey={projectKey} viewer={viewer} />
      <LedgerStatus client={client} viewer={viewer} />

      {receiptId ? (
        <ReceiptModal
          receiptId={receiptId}
          client={client}
          viewer={viewer}
          onClose={() => setReceiptId(null)}
        />
      ) : null}
    </Stack>
  );
}
