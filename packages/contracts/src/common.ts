// Shared conventions from design.md "Shared conventions". Every contract uses these.
import { type Static, type TSchema, Type } from "@sinclair/typebox";

/** Crockford base32 ULID body: 26 characters. */
export const ULID_BODY = "[0-9A-HJKMNP-TV-Z]{26}";

/** Type prefixes for every NEXUS ID (design.md: IDs). */
export const ID_PREFIX = {
  task: "tsk",
  context: "ctx",
  plan: "pln",
  approval: "apr",
  run: "run",
  job: "job",
  node: "nod",
  receipt: "rcp",
  execution: "exe",
  dispatch: "dsp",
  event: "evt",
  outbox: "obx",
  enrolment: "enr",
} as const;
export type IdPrefix = (typeof ID_PREFIX)[keyof typeof ID_PREFIX];

export const idPattern = (prefix: IdPrefix): string => `^${prefix}_${ULID_BODY}$`;
const Id = (prefix: IdPrefix) => Type.String({ pattern: idPattern(prefix) });

export const TaskId = Id("tsk");
export const ContextId = Id("ctx");
export const PlanId = Id("pln");
export const ApprovalId = Id("apr");
export const RunId = Id("run");
export const JobId = Id("job");
export const NodeId = Id("nod");
export const ReceiptId = Id("rcp");
export const ExecutionId = Id("exe");
export const DispatchId = Id("dsp");

/** One per installation, from the verified Forge token. Never from a request body. */
export const SiteId = Type.String({ minLength: 1, maxLength: 200, pattern: "^[A-Za-z0-9:/._-]+$" });
export const AccountId = Type.String({ minLength: 1, maxLength: 128 });
export const IssueKey = Type.String({ pattern: "^[A-Z][A-Z0-9_]{0,9}-[0-9]{1,9}$" });

/** ISO 8601 in UTC, e.g. 2026-12-08T20:30:00Z. */
export const Timestamp = Type.String({
  pattern: "^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}(\\.[0-9]{1,9})?Z$",
});
/** A calendar date, YYYY-MM-DD, read in the site's time zone. */
export const DateOnly = Type.String({ pattern: "^[0-9]{4}-[0-9]{2}-[0-9]{2}$" });

export const EnvName = Type.String({ pattern: "^[a-z][a-z0-9-]{1,31}$" });
export const ServiceName = Type.String({ pattern: "^[a-z][a-z0-9-]{1,39}$" });
export const Version = Type.String({ pattern: "^[0-9A-Za-z][0-9A-Za-z.+_-]{0,63}$" });
export const Sha256Hex = Type.String({ pattern: "^[a-f0-9]{64}$" });

export const SourceKind = Type.Union(
  [
    Type.Literal("issue"),
    Type.Literal("link"),
    Type.Literal("page"),
    Type.Literal("freeze"),
    Type.Literal("runbook"),
    Type.Literal("settings"),
    Type.Literal("catalog"),
    Type.Literal("history"),
    Type.Literal("goal"),
    Type.Literal("fixture"),
  ],
  { title: "SourceKind" },
);

/** A link to where a reason came from (design.md: Words people see). */
export const SourceRef = Type.Object(
  {
    kind: SourceKind,
    title: Type.String(),
    url: Type.Optional(Type.String()),
    id: Type.Optional(Type.String()),
  },
  { title: "SourceRef" },
);
export type SourceRef = Static<typeof SourceRef>;

/** A short full sentence, optionally linked to its source. */
export const Reason = Type.Object(
  {
    text: Type.String({ minLength: 1 }),
    code: Type.Optional(Type.String()),
    source: Type.Optional(SourceRef),
  },
  { title: "Reason" },
);
export type Reason = Static<typeof Reason>;

export const Money = Type.Object(
  { amount: Type.Number(), currency: Type.Literal("USD") },
  { title: "Money" },
);
export type Money = Static<typeof Money>;

/** The shared error codes and their HTTP statuses (design.md: Errors). */
export const ERROR_HTTP_STATUS = {
  INVALID: 400,
  UNAUTHENTICATED: 401,
  FORBIDDEN: 403,
  POLICY_DENIED: 403,
  NOT_FOUND: 404,
  CONFLICT: 409,
  RATE_LIMITED: 429,
  UPSTREAM: 502,
  UNAVAILABLE: 503,
} as const;
export type ErrorCode = keyof typeof ERROR_HTTP_STATUS;

export const ErrorCodeSchema = Type.Union(
  (Object.keys(ERROR_HTTP_STATUS) as ErrorCode[]).map((c) => Type.Literal(c)),
  { title: "ErrorCode" },
);

export const ErrorBody = Type.Object(
  {
    error: Type.Object(
      {
        code: ErrorCodeSchema,
        message: Type.String(),
        retryable: Type.Boolean(),
        details: Type.Optional(Type.Record(Type.String(), Type.Unknown())),
      },
      { title: "ErrorDetail" },
    ),
  },
  { title: "ErrorBody" },
);
export type ErrorBody = Static<typeof ErrorBody>;

/** `{items, nextCursor}` paging; `nextCursor` is null on the last page. */
export const Page = <T extends TSchema>(item: T, title: string) =>
  Type.Object(
    { items: Type.Array(item), nextCursor: Type.Union([Type.String(), Type.Null()]) },
    { title },
  );
export interface PageOf<T> {
  items: T[];
  nextCursor: string | null;
}

export const PAGE_LIMIT_DEFAULT = 50;
export const PAGE_LIMIT_MAX = 200;
