// Wires the admin page to Forge: calls go through invokeRemote (the host attaches the invocation
// token) and the cloud checks the caller is a Jira admin.
import { Spinner, useProductContext } from "@forge/react";
import { useMemo } from "react";
import { realScheduler, viewerOptions } from "../env";
import { createUiClient } from "../remote";
import { AdminPage } from "./AdminPage";

export function AdminApp() {
  const context = useProductContext();
  const client = useMemo(() => createUiClient(), []);
  const timezone = context?.timezone;
  const locale = context?.locale;
  const viewer = useMemo(() => viewerOptions({ timezone, locale }), [timezone, locale]);
  if (!context) return <Spinner label="Loading NEXUS" />;
  return <AdminPage client={client} viewer={viewer} scheduler={realScheduler} />;
}
