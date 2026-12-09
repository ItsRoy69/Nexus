// C2 errors as the UI sees them: the contracts' ErrorBody ({error: {code, message, retryable,
// details}}) mapped onto one error class, with the 409 reason (`details.reason`) pulled out.
import { ERROR_HTTP_STATUS, type ErrorCode } from "@nexus/contracts";

const ERROR_CODES = Object.keys(ERROR_HTTP_STATUS) as ErrorCode[];

export class PanelApiError extends Error {
  readonly code: ErrorCode;
  /** HTTP status; 0 when the cloud could not be reached at all. */
  readonly status: number;
  readonly retryable: boolean;
  /** Machine reason for a 409 or 403, e.g. `plan_changed`, `plan_expired`, `already_decided`. */
  readonly reason: string | null;
  readonly details: Record<string, unknown> | undefined;

  constructor(init: {
    code: ErrorCode;
    message: string;
    status: number;
    retryable: boolean;
    reason?: string | null;
    details?: Record<string, unknown>;
    cause?: unknown;
  }) {
    super(init.message, init.cause === undefined ? undefined : { cause: init.cause });
    this.name = "PanelApiError";
    this.code = init.code;
    this.status = init.status;
    this.retryable = init.retryable;
    this.reason = init.reason ?? null;
    this.details = init.details;
  }
}

export function isPanelApiError(err: unknown): err is PanelApiError {
  return err instanceof PanelApiError;
}

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

/** The shared code for an HTTP status when the body carries none. */
export function codeForStatus(status: number): ErrorCode {
  const exact = ERROR_CODES.find((c) => ERROR_HTTP_STATUS[c] === status && c !== "POLICY_DENIED");
  if (exact) return exact;
  if (status === 0) return "UNAVAILABLE";
  if (status >= 500) return "UPSTREAM";
  return "INVALID";
}

/** Builds the error for a non-2xx response, trusting only well-formed ErrorBody fields. */
export function errorFromResponse(status: number, body: unknown): PanelApiError {
  const err = isRecord(body) && isRecord(body.error) ? body.error : null;
  const code =
    err && typeof err.code === "string" && (ERROR_CODES as string[]).includes(err.code)
      ? (err.code as ErrorCode)
      : codeForStatus(status);
  const details = err && isRecord(err.details) ? err.details : undefined;
  const reason = details && typeof details.reason === "string" ? details.reason : null;
  const message =
    err && typeof err.message === "string" && err.message.length > 0
      ? err.message
      : `The NEXUS service answered ${status}.`;
  const retryable =
    err && typeof err.retryable === "boolean"
      ? err.retryable
      : code === "RATE_LIMITED" || code === "UPSTREAM" || code === "UNAVAILABLE";
  return new PanelApiError({ code, message, status, retryable, reason, details });
}
