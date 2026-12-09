// Orchestrator task states (design.md "Orchestrator states", plus D22's end states).
import { type Static, Type } from "@sinclair/typebox";

export const TASK_STATES = [
  "received",
  "reading",
  "planning",
  "clarifying",
  "rejected",
  "awaiting_card",
  "awaiting_panel",
  "approved",
  "handed_off",
  "scheduled",
  "running",
  "finalizing",
  "done",
  "canceled",
  "failed",
  "expired",
] as const;
export type TaskState = (typeof TASK_STATES)[number];
export const TaskStateSchema = Type.Union(
  TASK_STATES.map((s) => Type.Literal(s)),
  { title: "TaskState" },
);

/** Terminal: the row never changes state again. */
export const TERMINAL_STATES: readonly TaskState[] = [
  "done",
  "rejected",
  "canceled",
  "failed",
  "expired",
];

/**
 * Every allowed transition. Anything else is a bug and is refused. Cancel is allowed from every
 * non-terminal state; `failed` from every state that does work (E1.3).
 */
export const TRANSITIONS: Readonly<Record<TaskState, readonly TaskState[]>> = {
  received: ["reading", "clarifying", "rejected", "failed", "canceled"],
  reading: ["planning", "failed", "canceled"],
  planning: [
    "clarifying",
    "rejected",
    "awaiting_card",
    "awaiting_panel",
    "approved",
    "done",
    "failed",
    "canceled",
  ],
  clarifying: ["planning", "expired", "failed", "canceled"],
  awaiting_card: ["approved", "rejected", "handed_off", "expired", "failed", "canceled"],
  awaiting_panel: ["approved", "rejected", "handed_off", "expired", "failed", "canceled"],
  handed_off: ["approved", "rejected", "expired", "failed", "canceled"],
  approved: [
    "running",
    "scheduled",
    "planning",
    "rejected",
    "awaiting_card",
    "awaiting_panel",
    "failed",
    "canceled",
  ],
  scheduled: [
    "running",
    "planning",
    "rejected",
    "awaiting_card",
    "awaiting_panel",
    "expired",
    "failed",
    "canceled",
  ],
  running: ["finalizing", "failed", "canceled"],
  finalizing: ["done", "failed", "canceled"],
  done: [],
  rejected: [],
  canceled: [],
  failed: [],
  expired: [],
};

export const canTransition = (from: TaskState, to: TaskState): boolean =>
  TRANSITIONS[from].includes(to);

export const isTerminal = (s: TaskState): boolean => TERMINAL_STATES.includes(s);

/** States in which the task is "active" for E2.1 (one active task per work item). */
export const ACTIVE_STATES: readonly TaskState[] = TASK_STATES.filter(
  (s) => !TERMINAL_STATES.includes(s),
);

/** The Jira (A2A) task state each orchestrator state maps to. */
export const JIRA_TASK_STATE: Readonly<Record<TaskState, JiraTaskState>> = {
  received: "submitted",
  reading: "working",
  planning: "working",
  clarifying: "input-required",
  rejected: "rejected",
  awaiting_card: "input-required",
  awaiting_panel: "working",
  approved: "working",
  handed_off: "completed",
  scheduled: "completed",
  running: "working",
  finalizing: "working",
  done: "completed",
  canceled: "canceled",
  failed: "failed",
  expired: "completed",
};

export const JIRA_TASK_STATES = [
  "submitted",
  "working",
  "input-required",
  "auth-required",
  "completed",
  "canceled",
  "failed",
  "rejected",
] as const;
export type JiraTaskState = (typeof JIRA_TASK_STATES)[number];
export const JiraTaskStateSchema = Type.Union(
  JIRA_TASK_STATES.map((s) => Type.Literal(s)),
  { title: "JiraTaskState" },
);

export const StatusLine = Type.Object(
  {
    at: Type.String(),
    text: Type.String(),
    level: Type.Union([
      Type.Literal("info"),
      Type.Literal("success"),
      Type.Literal("warning"),
      Type.Literal("error"),
    ]),
    stepId: Type.Optional(Type.String()),
  },
  { title: "StatusLine" },
);
export type StatusLine = Static<typeof StatusLine>;
