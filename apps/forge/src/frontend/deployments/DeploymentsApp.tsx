// Wires the Deployments project page to Forge: the project comes from the host's context and
// calls go through invokeRemote (the host attaches the invocation token).
import { SectionMessage, Spinner, Text, useProductContext } from "@forge/react";
import { useMemo } from "react";
import { contextKey, viewerOptions } from "../env";
import { createUiClient } from "../remote";
import { DeploymentsPage } from "./DeploymentsPage";

export function DeploymentsApp() {
  const context = useProductContext();
  const client = useMemo(() => createUiClient(), []);
  const timezone = context?.timezone;
  const locale = context?.locale;
  const viewer = useMemo(() => viewerOptions({ timezone, locale }), [timezone, locale]);

  if (!context) return <Spinner label="Loading NEXUS" />;
  const projectKey = contextKey(context, "project");
  if (!projectKey) {
    return (
      <SectionMessage appearance="error" title="No project">
        <Text>NEXUS couldn't tell which project this page is in. Reload the page.</Text>
      </SectionMessage>
    );
  }
  const siteUrl = typeof context.siteUrl === "string" ? context.siteUrl : null;
  return (
    <DeploymentsPage projectKey={projectKey} siteUrl={siteUrl} client={client} viewer={viewer} />
  );
}
