// C5: the Claude implementation of LlmClient (Anthropic Messages API, @anthropic-ai/sdk). One call
// per planning attempt with strict tool schemas. Current models refuse forced tool choice and
// sampling parameters, so the call uses tool_choice "auto" with one tool at most, low effort, and
// the planner checks that exactly one tool was called. The SDK retries once with backoff on 429,
// 5xx, connection errors and timeouts (E4.7); after that the planner reports "Planning is
// unavailable". The API key lives only in this client: never logged, never in an error.
import Anthropic from "@anthropic-ai/sdk";
import { type LlmClient, type LlmRequest, type LlmResponse, LlmUnavailableError } from "./llm.js";

export const DEFAULT_PLANNER_MODEL = "claude-opus-5-5";

export interface AnthropicClientOptions {
  apiKey: string;
  model: string;
  baseUrl?: string;
  /** Per attempt, in milliseconds. */
  timeoutMs?: number;
  /** Retries after the first attempt (E4.7: one). */
  maxRetries?: number;
  /** Test seam: replaces the SDK's fetch, so tests make no network calls. */
  fetch?: typeof globalThis.fetch;
}

/** Models older than these reject `output_config.effort`. */
const NO_EFFORT = /^claude-(3|haiku-4|sonnet-4-5|sonnet-4-0|sonnet-4-1|opus-4-0|opus-4-1)/;
const takesEffort = (model: string) => model.startsWith("claude-") && !NO_EFFORT.test(model);

export function createAnthropicClient(opts: AnthropicClientOptions): LlmClient {
  const client = new Anthropic({
    apiKey: opts.apiKey,
    ...(opts.baseUrl ? { baseURL: opts.baseUrl } : {}),
    timeout: opts.timeoutMs ?? 30_000,
    maxRetries: opts.maxRetries ?? 1,
    ...(opts.fetch ? { fetch: opts.fetch } : {}),
  });
  const model = opts.model;

  return {
    model,
    async complete(req: LlmRequest): Promise<LlmResponse> {
      let message: Anthropic.Message;
      try {
        message = await client.messages.create({
          model,
          max_tokens: req.maxTokens,
          system: req.system,
          messages: [{ role: "user", content: req.user }],
          tools: req.tools.map((t) => ({
            name: t.name,
            description: t.description,
            input_schema: { ...t.inputSchema, type: "object" as const },
            strict: true,
          })),
          tool_choice: { type: "auto", disable_parallel_tool_use: true },
          ...(takesEffort(model) ? { output_config: { effort: "low" as const } } : {}),
        });
      } catch (err) {
        throw unavailable(err);
      }
      return {
        model: message.model,
        stopReason: message.stop_reason,
        toolCalls: message.content
          .filter((b): b is Anthropic.ToolUseBlock => b.type === "tool_use")
          .map((b) => ({ name: b.name, input: b.input })),
        inputTokens: message.usage.input_tokens,
        outputTokens: message.usage.output_tokens,
      };
    },
  };
}

/** The SDK's typed errors, most specific first; only the kind and status leave this file. */
function unavailable(err: unknown): LlmUnavailableError {
  if (err instanceof Anthropic.RateLimitError) return new LlmUnavailableError("rate_limited", 429);
  if (
    err instanceof Anthropic.AuthenticationError ||
    err instanceof Anthropic.PermissionDeniedError
  ) {
    return new LlmUnavailableError("auth", err.status);
  }
  if (err instanceof Anthropic.BadRequestError) return new LlmUnavailableError("rejected", 400);
  if (err instanceof Anthropic.InternalServerError) {
    return new LlmUnavailableError("server", err.status);
  }
  if (err instanceof Anthropic.APIConnectionTimeoutError) return new LlmUnavailableError("timeout");
  if (err instanceof Anthropic.APIConnectionError) return new LlmUnavailableError("network");
  if (err instanceof Anthropic.APIError) {
    return new LlmUnavailableError("server", typeof err.status === "number" ? err.status : null);
  }
  return new LlmUnavailableError("network");
}
