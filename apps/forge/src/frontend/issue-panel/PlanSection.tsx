// The plan: what NEXUS will do, why, how risky, where and when, and how far it got.
import { Heading, Inline, Lozenge, ProgressBar, Stack, Text, User } from "@forge/react";
import type { PlanView, StepRow } from "../../viewmodels/issue-panel";
import { Field, HashCode, LabelLozenge, ReasonList } from "../components/common";

function StepLine({ step }: { step: StepRow }) {
  return (
    <Inline space="space.100" alignBlock="center" shouldWrap>
      <Lozenge appearance={step.status.appearance}>{step.status.text}</Lozenge>
      <Text>{step.label}</Text>
      <Text color="color.text.subtle">
        {step.kind} on {step.nodeId}
        {step.attempts ? `, ${step.attempts}` : ""}
      </Text>
    </Inline>
  );
}

export function PlanSection({ plan }: { plan: PlanView }) {
  return (
    <Stack space="space.150">
      <Heading size="small">Plan</Heading>
      <Text>{plan.summary}</Text>
      {plan.actions.map((a) => (
        <Text key={a} weight="medium">
          {a}
        </Text>
      ))}
      <Inline space="space.100" shouldWrap>
        <LabelLozenge label={plan.status} />
        <LabelLozenge label={plan.verdict} />
        <LabelLozenge label={plan.risk} />
        {plan.editedAfterPlanning ? <Lozenge appearance="moved">Work item edited</Lozenge> : null}
      </Inline>

      <Stack space="space.050">
        <Field label="Blast radius">
          <Text>{plan.blastRadius.text}</Text>
          {plan.blastRadius.services.length > 0 ? (
            <Text color="color.text.subtle">({plan.blastRadius.services.join(", ")})</Text>
          ) : null}
        </Field>
        <Field label="Plan hash">
          <HashCode short={plan.hashShort} full={plan.planHash} />
        </Field>
        <Field label="Approval">
          <Text>{plan.approverText}</Text>
        </Field>
        {plan.approvers.length > 0 ? (
          <Field label="Approvers">
            {plan.approvers.map((id) => (
              <User key={id} accountId={id} />
            ))}
          </Field>
        ) : null}
        <Field label={plan.expired ? "Expired" : "Expires"}>
          <Text>{plan.expires}</Text>
        </Field>
      </Stack>

      {plan.reasons.length > 0 ? (
        <Stack space="space.050">
          <Text weight="medium">Why</Text>
          <ReasonList reasons={plan.reasons} />
        </Stack>
      ) : null}

      {plan.rules.length > 0 ? (
        <Stack space="space.050">
          <Text weight="medium">Policy checks</Text>
          {plan.rules.map((r) => (
            <Inline key={`${r.rule}|${r.detail}`} space="space.100" alignBlock="center" shouldWrap>
              <Lozenge appearance={r.outcome.appearance}>{r.outcome.text}</Lozenge>
              <Text>{r.rule}</Text>
              <Text color="color.text.subtle">{r.detail}</Text>
            </Inline>
          ))}
        </Stack>
      ) : null}

      {plan.steps.length > 0 ? (
        <Stack space="space.075">
          <Text weight="medium">Steps</Text>
          {plan.progress ? (
            <Stack space="space.050">
              <ProgressBar value={plan.progress.value} ariaLabel="Run progress" />
              <Text color="color.text.subtle">{plan.progress.text}</Text>
            </Stack>
          ) : null}
          {plan.steps.map((s) => (
            <StepLine key={s.stepId} step={s} />
          ))}
          {plan.rollbackRan ? (
            <Stack space="space.075">
              <Text weight="medium">Rollback</Text>
              {plan.rollbackSteps.map((s) => (
                <StepLine key={s.stepId} step={s} />
              ))}
            </Stack>
          ) : plan.rollbackSteps.length > 0 ? (
            <Text color="color.text.subtle">
              Includes {plan.rollbackSteps.length} rollback{" "}
              {plan.rollbackSteps.length === 1 ? "step that runs" : "steps that run"} only if
              something fails.
            </Text>
          ) : null}
        </Stack>
      ) : null}

      {plan.placement ? (
        <Stack space="space.050">
          <Text weight="medium">Where and when</Text>
          <Field label="Mode">
            <Text>{plan.placement.mode}</Text>
          </Field>
          <Field label="Region">
            <Text>
              {plan.placement.region}, {plan.placement.nodes}
            </Text>
          </Field>
          <Field label="Start">
            <Text>
              {plan.placement.start} ({plan.placement.startRelative})
            </Text>
          </Field>
          {plan.placement.estimates.map((e) => (
            <Field key={e.label} label={`Estimated ${e.label.toLowerCase()}`}>
              <Text>{e.value}</Text>
            </Field>
          ))}
          <Field label="Carbon data">
            <Text>{plan.placement.carbon}</Text>
          </Field>
          <ReasonList reasons={plan.placement.reasons} />
        </Stack>
      ) : null}
    </Stack>
  );
}
