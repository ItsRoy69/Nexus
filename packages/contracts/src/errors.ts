// NexusError: modules throw it with the shared codes; HTTP layers map it (design.md: Errors).
import { ERROR_HTTP_STATUS, type ErrorBody, type ErrorCode } from "./common.js";

const RETRYABLE_BY_DEFAULT: ReadonlySet<ErrorCode> = new Set([
  "RATE_LIMITED",
  "UPSTREAM",
  "UNAVAILABLE",
]);

export class NexusError extends Error {
  override name = "NexusError";
  readonly code: ErrorCode;
  readonly retryable: boolean;
  readonly details: Record<string, unknown> | undefined;

  constructor(
    code: ErrorCode,
    message: string,
    opts: { retryable?: boolean; details?: Record<string, unknown>; cause?: unknown } = {},
  ) {
    super(message, opts.cause === undefined ? undefined : { cause: opts.cause });
    this.code = code;
    this.retryable = opts.retryable ?? RETRYABLE_BY_DEFAULT.has(code);
    this.details = opts.details;
  }

  get httpStatus(): number {
    return ERROR_HTTP_STATUS[this.code];
  }

  toBody(): ErrorBody {
    return {
      error: {
        code: this.code,
        message: this.message,
        retryable: this.retryable,
        ...(this.details ? { details: this.details } : {}),
      },
    };
  }
}

export const isNexusError = (e: unknown): e is NexusError => e instanceof NexusError;
