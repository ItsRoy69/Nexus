// C6: the policy engine's verdict. evaluate() is pure; see apps/remote/src/policy.
import { type Static, Type } from "@sinclair/typebox";
import { AccountId, Reason, SourceRef } from "./common.js";
import { Risk } from "./settings.js";

export const Verdict = Type.Union(
  [Type.Literal("allow"), Type.Literal("needs_approval"), Type.Literal("deny")],
  { title: "Verdict" },
);
export type Verdict = Static<typeof Verdict>;

export const RuleOutcome = Type.Object(
  {
    rule: Type.String(),
    outcome: Type.Union([
      Type.Literal("pass"),
      Type.Literal("deny"),
      Type.Literal("applied"),
      Type.Literal("skipped"),
      Type.Literal("warn"),
    ]),
    detail: Type.String(),
    source: Type.Optional(SourceRef),
  },
  { title: "RuleOutcome" },
);
export type RuleOutcome = Static<typeof RuleOutcome>;

export const BlastRadius = Type.Object(
  {
    nodes: Type.Integer({ minimum: 0 }),
    services: Type.Array(Type.String()),
    dependents: Type.Array(Type.String()),
    configurationItems: Type.Array(Type.String()),
  },
  { title: "BlastRadius" },
);
export type BlastRadius = Static<typeof BlastRadius>;

export const PolicyResult = Type.Object(
  {
    verdict: Verdict,
    /** The rule that decided: the first deny, or the rule that set the approvers. */
    rule: Type.String(),
    approvers: Type.Array(AccountId),
    selfApprovable: Type.Boolean(),
    /** Any one listed approver decides (E5.2). */
    minApprovals: Type.Integer({ minimum: 1 }),
    risk: Risk,
    riskFactors: Type.Array(
      Type.Object({ factor: Type.String(), detail: Type.String() }, { title: "RiskFactor" }),
    ),
    blastRadius: BlastRadius,
    reasons: Type.Array(Reason),
    rules: Type.Array(RuleOutcome),
    policyVersion: Type.String(),
  },
  { title: "PolicyResult" },
);
export type PolicyResult = Static<typeof PolicyResult>;
