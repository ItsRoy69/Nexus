// What to tell people when a C2 call fails. Known (code, reason) pairs get this app's wording;
// anything else shows the cloud's own message, which the contracts require to be a short sentence.
import { isPanelApiError } from "../shared/errors";

export type UiAction =
  | "load"
  | "approve"
  | "reject"
  | "runNow"
  | "cancel"
  | "loadSettings"
  | "saveSettings"
  | "loadNodes"
  | "enrol"
  | "sandbox"
  | "demo"
  | "receipt"
  | "deployments"
  | "rollup"
  | "verify";

export interface ErrorView {
  title: string;
  message: string;
  appearance: "error" | "warning";
  /** Safe to try again as it is. */
  retryable: boolean;
  /** The screen's data is out of date; offer a reload. */
  reload: boolean;
  /** Field problems the cloud listed for an INVALID request. */
  problems: string[];
}

const FORBIDDEN: Partial<Record<UiAction, string>> = {
  approve: "You aren't an approver for this plan.",
  reject: "You aren't an approver for this plan.",
  cancel: "Only the person who asked or an approver can cancel this task.",
  saveSettings: "Only Jira admins can change NEXUS settings.",
  enrol: "Only Jira admins can enrol servers.",
  sandbox: "Only Jira admins can attach the sandbox.",
  demo: "Only Jira admins can create the demo project.",
};

function conflict(action: UiAction, reason: string | null): Omit<ErrorView, "problems"> | null {
  switch (reason) {
    case "plan_changed":
      return {
        title: "The plan changed",
        message: "The plan changed after you opened it. Review the new plan, then decide again.",
        appearance: "warning",
        retryable: false,
        reload: true,
      };
    case "plan_expired":
      return {
        title: "This plan expired",
        message: "This plan expired. Ask NEXUS to plan the work again.",
        appearance: "warning",
        retryable: false,
        reload: true,
      };
    case "already_decided":
      return {
        title: "Already decided",
        message: "Someone already decided on this plan.",
        appearance: "warning",
        retryable: false,
        reload: true,
      };
    default:
      break;
  }
  switch (action) {
    case "runNow":
      return {
        title: "Not scheduled any more",
        message: "This run isn't waiting for a scheduled start any more.",
        appearance: "warning",
        retryable: false,
        reload: true,
      };
    case "cancel":
      return {
        title: "Already finished",
        message: "This task already finished, so there is nothing to cancel.",
        appearance: "warning",
        retryable: false,
        reload: true,
      };
    case "saveSettings":
      return {
        title: "Settings changed elsewhere",
        message:
          "Someone saved the settings after you opened them. Reload to see their changes, then make yours again.",
        appearance: "warning",
        retryable: false,
        reload: true,
      };
    case "sandbox":
      return {
        title: "Sandbox busy",
        message: "The sandbox is still being cleaned up. Try again in a minute.",
        appearance: "warning",
        retryable: true,
        reload: false,
      };
    default:
      return null;
  }
}

export function describeError(err: unknown, action: UiAction): ErrorView {
  if (!isPanelApiError(err)) {
    return {
      title: "Something went wrong",
      message: "Something went wrong in the NEXUS app. Reload the page and try again.",
      appearance: "error",
      retryable: true,
      reload: true,
      problems: [],
    };
  }
  const rawProblems = err.details?.problems;
  const problems = Array.isArray(rawProblems)
    ? rawProblems.filter((p): p is string => typeof p === "string").slice(0, 10)
    : [];
  const base = { problems };

  if (err.status === 409 || err.code === "CONFLICT") {
    const c = conflict(action, err.reason);
    if (c) return { ...c, ...base };
  }
  switch (err.code) {
    case "UNAVAILABLE":
      return {
        title: "NEXUS can't be reached",
        message: "NEXUS can't be reached right now. Try again in a moment.",
        appearance: "warning",
        retryable: true,
        reload: false,
        ...base,
      };
    case "RATE_LIMITED":
      return {
        title: "Too many requests",
        message: "Too many requests right now. Try again in a minute.",
        appearance: "warning",
        retryable: true,
        reload: false,
        ...base,
      };
    case "UNAUTHENTICATED":
      return {
        title: "Session expired",
        message: "Your session with NEXUS expired. Reload the page.",
        appearance: "error",
        retryable: false,
        reload: true,
        ...base,
      };
    case "FORBIDDEN": {
      const selfApproval =
        err.reason === "self_approval" || err.reason === "requester_on_production";
      return {
        title: "Not allowed",
        message: selfApproval
          ? "On production, the person who asked can't approve their own plan."
          : (FORBIDDEN[action] ?? err.message),
        appearance: "error",
        retryable: false,
        reload: false,
        ...base,
      };
    }
    case "NOT_FOUND":
      return {
        title: "Not found",
        message:
          action === "receipt"
            ? "That receipt doesn't exist on this site."
            : "NEXUS has no record of this.",
        appearance: "error",
        retryable: false,
        reload: false,
        ...base,
      };
    case "UPSTREAM":
      return {
        title: action === "loadNodes" ? "Fleet unavailable" : "Service problem",
        message:
          action === "loadNodes" && err.status === 502
            ? "The fleet service isn't answering, so node health can't be shown right now."
            : err.message,
        appearance: "error",
        retryable: err.retryable,
        reload: false,
        ...base,
      };
    default:
      return {
        title: err.code === "INVALID" ? "Check the details" : "Not done",
        message: err.message,
        appearance: "error",
        retryable: err.retryable,
        reload: false,
        ...base,
      };
  }
}
