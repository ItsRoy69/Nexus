// Integrations: what this site is connected to and which parts run on clearly labelled local
// implementations (D23). Read from settings, node health and the newest receipt's engines.
import { DynamicTable, Heading, Inline, LoadingButton, Lozenge, Stack, Text } from "@forge/react";
import type { NodeInfo, Receipt, SiteSettings } from "@nexus/contracts";
import { useCallback, useEffect, useRef, useState } from "react";
import type { C2Client } from "../../shared/c2-client";
import type { TimeOptions } from "../../viewmodels/format";
import { integrationRows } from "../../viewmodels/integrations";

export interface IntegrationsTabProps {
  settings: SiteSettings | null;
  settingsError: unknown;
  nodes: NodeInfo[] | null;
  nodesError: unknown;
  client: Pick<C2Client, "listDeployments" | "getReceipt">;
  viewer: TimeOptions;
}

export function IntegrationsTab({
  settings,
  settingsError,
  nodes,
  nodesError,
  client,
  viewer,
}: IntegrationsTabProps) {
  const [latest, setLatest] = useState<Receipt | null>(null);
  const [latestError, setLatestError] = useState<unknown>(null);
  const [loading, setLoading] = useState(true);
  const seq = useRef(0);

  const load = useCallback(async () => {
    seq.current += 1;
    const mine = seq.current;
    setLoading(true);
    try {
      const page = await client.listDeployments({ limit: 1 });
      const first = page.items[0];
      const receipt = first ? await client.getReceipt(first.receiptId) : null;
      if (mine !== seq.current) return;
      setLatest(receipt);
      setLatestError(null);
    } catch (err) {
      if (mine !== seq.current) return;
      setLatestError(err);
    } finally {
      if (mine === seq.current) setLoading(false);
    }
  }, [client]);

  useEffect(() => {
    void load();
  }, [load]);

  const rows = integrationRows(
    {
      settings,
      settingsError,
      nodes,
      nodesError,
      latestReceipt: latest,
      latestReceiptError: latestError,
    },
    viewer,
  );

  return (
    <Stack space="space.200">
      <Heading size="small">Integrations</Heading>
      <Text color="color.text.subtle">
        Rows marked "Local implementation" or "(development)" run on stand-in code for development
        and demos. They are not production integrations.
      </Text>
      <Inline space="space.100">
        <LoadingButton appearance="default" isLoading={loading} onClick={() => void load()}>
          Refresh
        </LoadingButton>
      </Inline>
      <DynamicTable
        caption="What NEXUS is connected to"
        isLoading={loading}
        head={{
          cells: [
            { key: "name", content: "Integration" },
            { key: "status", content: "Status" },
            { key: "detail", content: "Detail" },
          ],
        }}
        rows={rows.map((r) => ({
          key: r.key,
          cells: [
            { key: "name", content: <Text>{r.name}</Text> },
            {
              key: "status",
              content: <Lozenge appearance={r.status.appearance}>{r.status.text}</Lozenge>,
            },
            { key: "detail", content: <Text>{r.detail}</Text> },
          ],
        }))}
      />
    </Stack>
  );
}
