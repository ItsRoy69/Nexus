// C4: what the context reader returns. Every text field from Jira or Confluence is untrusted.
import { type Static, Type } from "@sinclair/typebox";
import {
  AccountId,
  ContextId,
  DateOnly,
  IssueKey,
  SiteId,
  SourceRef,
  Timestamp,
} from "./common.js";
import { SettingsGoal } from "./settings.js";

export const StatusCategory = Type.Union(
  [Type.Literal("new"), Type.Literal("indeterminate"), Type.Literal("done")],
  { title: "StatusCategory" },
);

export const WorkItem = Type.Object(
  {
    key: IssueKey,
    /** Numeric ID, stable when the item moves project (E3.1). */
    id: Type.String({ pattern: "^[0-9]{1,18}$" }),
    projectKey: Type.String(),
    summary: Type.String(),
    descriptionText: Type.String(),
    descriptionTruncated: Type.Boolean(),
    issueType: Type.String(),
    status: Type.String(),
    statusCategory: StatusCategory,
    priority: Type.Union([Type.String(), Type.Null()]),
    labels: Type.Array(Type.String()),
    components: Type.Array(Type.String()),
    fixVersions: Type.Array(
      Type.Object(
        { name: Type.String(), releaseDate: Type.Union([DateOnly, Type.Null()]) },
        { title: "FixVersion" },
      ),
    ),
    dueDate: Type.Union([DateOnly, Type.Null()]),
    updatedAt: Timestamp,
    url: Type.String(),
    reporterAccountId: Type.Union([AccountId, Type.Null()]),
    componentLeads: Type.Array(AccountId),
  },
  { title: "WorkItem" },
);
export type WorkItem = Static<typeof WorkItem>;

export const IssueLink = Type.Object(
  {
    key: IssueKey,
    relation: Type.String(),
    summary: Type.String(),
    issueType: Type.String(),
    status: Type.String(),
    statusCategory: StatusCategory,
    priority: Type.Union([Type.String(), Type.Null()]),
    labels: Type.Array(Type.String()),
    isOpenIncident: Type.Boolean(),
    url: Type.String(),
  },
  { title: "IssueLink" },
);
export type IssueLink = Static<typeof IssueLink>;

/** One freeze row. Times without a zone are read in the site's time zone (E3.6). */
export const Freeze = Type.Object(
  {
    service: Type.String({ description: 'A service name, or "*" for every service' }),
    environment: Type.String({ description: 'An environment name, or "*"' }),
    from: Timestamp,
    to: Timestamp,
    reason: Type.String(),
    timeZone: Type.String(),
    source: SourceRef,
  },
  { title: "Freeze" },
);
export type Freeze = Static<typeof Freeze>;

/** A freeze row that couldn't be read: production fails closed on it (E3.5). */
export const FreezeError = Type.Object(
  {
    row: Type.Integer({ minimum: 1 }),
    message: Type.String(),
    environment: Type.Union([Type.String(), Type.Null()]),
    source: SourceRef,
  },
  { title: "FreezeError" },
);
export type FreezeError = Static<typeof FreezeError>;

/** Health checks are paths only, probed against the service's own instance (E12.1). */
export const HealthCheck = Type.Object(
  {
    path: Type.String({ pattern: "^/[A-Za-z0-9._~/-]{0,200}$" }),
    expectStatus: Type.Integer({ minimum: 100, maximum: 599 }),
    probes: Type.Integer({ minimum: 1, maximum: 10 }),
    intervalSec: Type.Integer({ minimum: 1, maximum: 60 }),
    timeoutSec: Type.Integer({ minimum: 1, maximum: 30 }),
  },
  { title: "HealthCheck", additionalProperties: false },
);
export type HealthCheck = Static<typeof HealthCheck>;

export const DEFAULT_HEALTH_CHECK = (path: string): HealthCheck => ({
  path,
  expectStatus: 200,
  probes: 4,
  intervalSec: 5,
  timeoutSec: 2,
});

export const Runbook = Type.Object(
  { service: Type.String(), healthChecks: Type.Array(HealthCheck), source: SourceRef },
  { title: "Runbook" },
);
export type Runbook = Static<typeof Runbook>;

export const WorkContext = Type.Object(
  {
    contextId: ContextId,
    siteId: SiteId,
    issue: WorkItem,
    /** The text that started the task, such as the @mention comment. Untrusted (E2.5). */
    triggerText: Type.Union([Type.String(), Type.Null()]),
    links: Type.Array(IssueLink),
    freezes: Type.Array(Freeze),
    freezeErrors: Type.Array(FreezeError),
    runbooks: Type.Array(Runbook),
    residency: Type.Object(
      {
        allowedRegions: Type.Union([Type.Array(Type.String()), Type.Null()]),
        matchedLabels: Type.Array(Type.String()),
      },
      { title: "Residency" },
    ),
    goals: Type.Array(SettingsGoal),
    sources: Type.Array(SourceRef),
    inaccessible: Type.Array(
      Type.Object({ ref: SourceRef, status: Type.Integer() }, { title: "InaccessibleSource" }),
    ),
    unread: Type.Array(SourceRef),
    budget: Type.Object(
      { calls: Type.Integer(), elapsedMs: Type.Integer(), exhausted: Type.Boolean() },
      { title: "ContextBudget" },
    ),
    readAt: Timestamp,
    origin: Type.Union([Type.Literal("jira"), Type.Literal("fixture")]),
  },
  { title: "WorkContext" },
);
export type WorkContext = Static<typeof WorkContext>;
