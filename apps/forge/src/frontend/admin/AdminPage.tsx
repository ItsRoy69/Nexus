// The admin page (jira:adminPage): Settings, Infrastructure and Integrations. It loads settings
// and node health once and shares them; attaching the sandbox or demo returns both.
import { Heading, Stack, Tab, TabList, TabPanel, Tabs, Text } from "@forge/react";
import type { NodeInfo, SiteSettings } from "@nexus/contracts";
import { useCallback, useEffect, useRef, useState } from "react";
import type { AttachResult, C2Client } from "../../shared/c2-client";
import { describeError } from "../../viewmodels/errors";
import type { TimeOptions } from "../../viewmodels/format";
import type { Scheduler } from "../env";
import { InfrastructureTab } from "./InfrastructureTab";
import { IntegrationsTab } from "./IntegrationsTab";
import { SettingsTab } from "./SettingsTab";

export interface AdminPageProps {
  client: C2Client;
  viewer: TimeOptions;
  scheduler: Scheduler;
}

export function AdminPage({ client, viewer, scheduler }: AdminPageProps) {
  const [tab, setTab] = useState(0);
  const [settings, setSettings] = useState<SiteSettings | null>(null);
  const [settingsError, setSettingsError] = useState<unknown>(null);
  const [settingsLoading, setSettingsLoading] = useState(true);
  const [nodes, setNodes] = useState<NodeInfo[] | null>(null);
  const [nodesError, setNodesError] = useState<unknown>(null);
  const [nodesLoading, setNodesLoading] = useState(true);
  const settingsSeq = useRef(0);
  const nodesSeq = useRef(0);

  const loadSettings = useCallback(async () => {
    settingsSeq.current += 1;
    const mine = settingsSeq.current;
    setSettingsLoading(true);
    try {
      const s = await client.getSettings();
      if (mine !== settingsSeq.current) return;
      setSettings(s);
      setSettingsError(null);
    } catch (err) {
      if (mine !== settingsSeq.current) return;
      setSettingsError(err);
    } finally {
      if (mine === settingsSeq.current) setSettingsLoading(false);
    }
  }, [client]);

  const loadNodes = useCallback(async () => {
    nodesSeq.current += 1;
    const mine = nodesSeq.current;
    setNodesLoading(true);
    try {
      const n = await client.listNodes();
      if (mine !== nodesSeq.current) return;
      setNodes(n);
      setNodesError(null);
    } catch (err) {
      if (mine !== nodesSeq.current) return;
      setNodesError(err);
    } finally {
      if (mine === nodesSeq.current) setNodesLoading(false);
    }
  }, [client]);

  useEffect(() => {
    void loadSettings();
  }, [loadSettings]);
  useEffect(() => {
    void loadNodes();
  }, [loadNodes]);

  const saved = (next: SiteSettings) => {
    settingsSeq.current += 1;
    setSettings(next);
    setSettingsError(null);
    setSettingsLoading(false);
  };
  const attached = (result: AttachResult) => {
    saved(result.settings);
    nodesSeq.current += 1;
    setNodes(result.nodes);
    setNodesError(null);
    setNodesLoading(false);
  };

  return (
    <Stack space="space.200">
      <Heading size="medium">NEXUS</Heading>
      <Text color="color.text.subtle">
        Settings for this site. Only Jira admins can change them; NEXUS checks that on every save.
      </Text>
      <Tabs id="nexus-admin" selected={tab} onChange={(index: number) => setTab(index)}>
        <TabList>
          <Tab>Settings</Tab>
          <Tab>Infrastructure</Tab>
          <Tab>Integrations</Tab>
        </TabList>
        <TabPanel>
          <SettingsTab
            settings={settings}
            loading={settingsLoading}
            error={settingsError ? describeError(settingsError, "loadSettings") : null}
            client={client}
            onSaved={saved}
            onReload={() => void loadSettings()}
          />
        </TabPanel>
        <TabPanel>
          <InfrastructureTab
            settings={settings}
            nodes={nodes}
            nodesLoading={nodesLoading}
            nodesError={nodesError ? describeError(nodesError, "loadNodes") : null}
            client={client}
            viewer={viewer}
            nowMs={scheduler.now()}
            onRefreshNodes={() => void loadNodes()}
            onAttached={attached}
          />
        </TabPanel>
        <TabPanel>
          {tab === 2 ? (
            <IntegrationsTab
              settings={settings}
              settingsError={settingsError}
              nodes={nodes}
              nodesError={nodesError}
              client={client}
              viewer={viewer}
            />
          ) : null}
        </TabPanel>
      </Tabs>
    </Stack>
  );
}
