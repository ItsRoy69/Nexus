// The demo attach request (C2 POST /panel/v1/demo/attach): an existing Jira project and the
// approver's account ID. Only the ID is sent; names and emails from the picker are not kept.
import type { DemoAttachRequest } from "@nexus/contracts";

const DEMO_PROJECT_KEY = /^[A-Z][A-Z0-9_]{1,9}$/;

export interface DemoResult {
  request: DemoAttachRequest | null;
  problems: string[];
}

export function buildDemoRequest(projectKey: string, approverAccountId: string | null): DemoResult {
  const problems: string[] = [];
  const key = projectKey.trim().toUpperCase();
  if (!DEMO_PROJECT_KEY.test(key)) {
    problems.push(
      "A project key is 2 to 10 capital letters, digits or underscores, starting with a letter, like DEMO.",
    );
  }
  const approver = (approverAccountId ?? "").trim();
  if (!approver) problems.push("Pick the approver for the demo project.");
  if (problems.length > 0) return { request: null, problems };
  return { request: { projectKey: key, approverAccountId: approver }, problems };
}
