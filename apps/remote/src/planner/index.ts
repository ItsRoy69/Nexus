// C5 planner (owner M2). With a model key: one Claude call with the typed actions as tools, behind
// the LlmClient seam, within per-site daily and service-wide monthly budgets (E10.4). Without one:
// the rule-based planner, labelled "rules" on every result (D23). Both return a plan with exactly
// one typed action, one clarifying question, or unsupported with a reason; neither runs anything.
import type { Db } from "../db/types.js";
import type { Planner } from "../ports.js";
import { createAnthropicClient } from "./anthropic.js";
import { type LlmClient, planWithLlm } from "./llm.js";
import { planWithRules } from "./rules.js";
import { type BudgetAlert, createModelBudget } from "./usage.js";

export type { AnthropicClientOptions } from "./anthropic.js";
export { createAnthropicClient, DEFAULT_PLANNER_MODEL } from "./anthropic.js";
export type { Draft } from "./finalise.js";
export { UNSUPPORTED } from "./finalise.js";
export type { LlmClient, LlmFailure, LlmRequest, LlmResponse, LlmTool } from "./llm.js";
export {
  LlmUnavailableError,
  PLANNER_TOOLS,
  PLANNING_UNAVAILABLE,
  SYSTEM_PROMPT,
  userMessage,
} from "./llm.js";
export { looksLikeCommand, looksLikeInjection } from "./read.js";
export { planWithRules, RULES_REASON, sourcesOf } from "./rules.js";
export type { BudgetAlert, ModelBudget } from "./usage.js";
export { createModelBudget, deleteModelUsage, quotaReached } from "./usage.js";

export interface PlannerOptions {
  /** null: the rule-based planner (no model key), labelled on every plan (D23). */
  llm: { apiKey: string; model: string; baseUrl?: string } | null;
  /** Model budgets per site per day and per month (E10.4); null keeps counts in memory. */
  db: Db | null;
  limits: { monthlyCalls: number; dailyCallsPerSite: number };
  /** Another model client (tests use a fake): used instead of building one from `llm`. */
  client?: LlmClient;
  /** Called once when a budget reaches 80% (E10.4), to alert on-call. */
  onBudgetAlert?: (alert: BudgetAlert) => void;
  /** Output token cap per model call. */
  maxTokens?: number;
}

export function createPlanner(opts: PlannerOptions): Planner {
  const client = opts.client ?? (opts.llm ? createAnthropicClient(opts.llm) : null);
  if (!client) {
    return { engine: "rules", plan: async (input) => planWithRules(input) };
  }
  const budget = createModelBudget({
    db: opts.db,
    limits: opts.limits,
    ...(opts.onBudgetAlert ? { onAlert: opts.onBudgetAlert } : {}),
  });
  return {
    engine: "llm",
    plan: (input) =>
      planWithLlm(input, {
        client,
        budget,
        ...(opts.maxTokens !== undefined ? { maxTokens: opts.maxTokens } : {}),
      }),
  };
}
