// The comment that asks the named approvers to decide (D5): mentions each one, says where to
// decide and by when, and shows the start of the plan hash the panel shows. Plain text only: the
// plan summary is NEXUS's own words, and nothing from the work item is copied in.
import { formatLocal } from "../policy/time.js";

type Node = Record<string, unknown>;

/** The `by` NEXUS uses for its own approvals: never mentioned. */
const NEXUS_ACTOR = "nexus";
const MAX_MENTIONS = 20;
const ACCOUNT_ID = /^[A-Za-z0-9:_-]{1,128}$/;

const text = (t: string, strong = false): Node => ({
  type: "text",
  text: t,
  ...(strong ? { marks: [{ type: "strong" }] } : {}),
});
const para = (...content: Node[]): Node => ({ type: "paragraph", content });
const oneLine = (s: string) => s.replace(/\s+/g, " ").trim();
const clip = (s: string, max: number) => (s.length > max ? `${s.slice(0, max - 1)}…` : s);

export interface ApprovalRequestInput {
  summary: string;
  planHash: string;
  /** Account IDs that may decide. */
  approvers: string[];
  expiresAt: string;
  /** The site's IANA zone for the deadline; UTC when not given. */
  timeZone?: string;
}

export function renderApprovalRequestAdf(input: ApprovalRequestInput): Record<string, unknown> {
  const people = [...new Set(input.approvers)]
    .filter((a) => a !== NEXUS_ACTOR && ACCOUNT_ID.test(a))
    .slice(0, MAX_MENTIONS);
  const who: Node[] = [];
  if (people.length === 0) {
    who.push(text("Anyone the NEXUS settings allow to approve this change can decide."));
  } else {
    who.push(text(people.length === 1 ? "Approver: " : "Approvers: "));
    people.forEach((id, i) => {
      if (i > 0) who.push(text(", "));
      who.push({ type: "mention", attrs: { id } });
    });
  }
  const deadline = formatLocal(input.expiresAt, input.timeZone ?? "UTC");
  const plan = clip(oneLine(input.summary), 300) || "A NEXUS plan";
  return {
    type: "doc",
    version: 1,
    content: [
      para(text("NEXUS needs an approval", true)),
      para(text(plan)),
      para(...who),
      para(
        text(
          `Approve or reject it in the NEXUS panel on this work item by ${deadline}. After that the plan expires and nothing runs.`,
        ),
      ),
      para(
        text(
          `Plan ${input.planHash.slice(0, 12)}…: the panel shows the same plan, so you can check it's the one you approve.`,
        ),
      ),
    ],
  };
}
