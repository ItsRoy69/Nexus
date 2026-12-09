// Wires the issue panel to Forge: the work item comes from the host's context, calls go through
// invokeRemote (the host attaches the invocation token), and time is the real clock.
import { SectionMessage, Spinner, Text, useProductContext } from "@forge/react";
import { useMemo } from "react";
import { newRequestId } from "../../shared/ids";
import { contextKey, realScheduler, viewerOptions } from "../env";
import { createUiClient } from "../remote";
import { IssuePanel } from "./IssuePanel";

export function IssuePanelApp() {
  const context = useProductContext();
  const client = useMemo(() => createUiClient(), []);
  const timezone = context?.timezone;
  const locale = context?.locale;
  const viewer = useMemo(() => viewerOptions({ timezone, locale }), [timezone, locale]);

  if (!context) return <Spinner label="Loading NEXUS" />;
  const issueKey = contextKey(context, "issue");
  if (!issueKey) {
    return (
      <SectionMessage appearance="error" title="No work item">
        <Text>NEXUS couldn't tell which work item this panel is on. Reload the page.</Text>
      </SectionMessage>
    );
  }
  return (
    <IssuePanel
      issueKey={issueKey}
      client={client}
      scheduler={realScheduler}
      viewer={viewer}
      newKey={newRequestId}
    />
  );
}
