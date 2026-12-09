// The issue panel. It shows what the cloud says and offers only the actions the cloud's `can`
// allows; the cloud still authorises every action (403/409 are shown, never worked around).
import {
  Button,
  EmptyState,
  Heading,
  Inline,
  Label,
  LoadingButton,
  Lozenge,
  Modal,
  ModalBody,
  ModalFooter,
  ModalHeader,
  ModalTitle,
  ModalTransition,
  SectionMessage,
  Spinner,
  Stack,
  Text,
  TextArea,
} from "@forge/react";
import { useMemo, useState } from "react";
import type { C2Client } from "../../shared/c2-client";
import { describeError, type ErrorView } from "../../viewmodels/errors";
import type { TimeOptions } from "../../viewmodels/format";
import {
  buildIssuePanelView,
  decisionNoteProblem,
  type IssuePanelView,
  NOTE_MAX,
} from "../../viewmodels/issue-panel";
import { ErrorBanner, LabelLozenge, NoticeList, Person, ReasonList } from "../components/common";
import { ReceiptModal } from "../components/ReceiptModal";
import type { Scheduler } from "../env";
import { PlanSection } from "./PlanSection";
import { useIssueState } from "./useIssueState";

export interface IssuePanelProps {
  issueKey: string;
  client: C2Client;
  scheduler: Scheduler;
  viewer: TimeOptions;
  newKey: () => string;
}

type Dialog = "approve" | "reject" | "cancel" | null;
type Busy = "approve" | "reject" | "runNow" | "cancel" | null;

function NoteField({
  id,
  label,
  value,
  problem,
  onChange,
}: {
  id: string;
  label: string;
  value: string;
  problem: string | null;
  onChange: (value: string) => void;
}) {
  return (
    <Stack space="space.050">
      <Label labelFor={id}>{label}</Label>
      <TextArea
        id={id}
        value={value}
        maxLength={NOTE_MAX}
        isInvalid={problem !== null && value.length > 0}
        onChange={(e) => onChange(String(e.target.value ?? ""))}
      />
      {problem && value.length > 0 ? <Text color="color.text.danger">{problem}</Text> : null}
    </Stack>
  );
}

function Activity({ view }: { view: IssuePanelView }) {
  return (
    <Stack space="space.050">
      <Heading size="xsmall">Activity</Heading>
      {view.statusLines.map((l) => (
        <Inline key={l.key} space="space.100" alignBlock="center" shouldWrap>
          <Lozenge appearance={l.appearance}>{l.at}</Lozenge>
          <Text>{l.text}</Text>
        </Inline>
      ))}
    </Stack>
  );
}

export function IssuePanel({ issueKey, client, scheduler, viewer, newKey }: IssuePanelProps) {
  const issue = useIssueState(issueKey, client, scheduler);
  const [dialog, setDialog] = useState<Dialog>(null);
  const [busy, setBusy] = useState<Busy>(null);
  const [note, setNote] = useState("");
  const [actionError, setActionError] = useState<ErrorView | null>(null);
  const [done, setDone] = useState<string | null>(null);
  const [receiptId, setReceiptId] = useState<string | null>(null);

  const view = useMemo(
    () => buildIssuePanelView(issueKey, issue.state, { ...viewer, nowMs: scheduler.now() }),
    [issueKey, issue.state, viewer, scheduler],
  );

  const open = (d: Exclude<Dialog, null>) => {
    setNote("");
    setActionError(null);
    setDone(null);
    setDialog(d);
  };

  async function decide(decision: "approved" | "rejected") {
    const plan = issue.state?.plan;
    if (!plan) return;
    const action = decision === "approved" ? "approve" : "reject";
    if (decisionNoteProblem(note, decision === "rejected")) return;
    setBusy(action);
    setActionError(null);
    try {
      const trimmed = note.trim();
      // Bound to the hash of the plan on screen: if it changed, the cloud answers 409 plan_changed.
      await client.decideApproval(
        {
          planId: plan.planId,
          planHash: plan.planHash,
          decision,
          ...(trimmed ? { note: trimmed } : {}),
        },
        newKey(),
      );
      setDone(
        decision === "approved"
          ? "You approved the plan. NEXUS goes ahead from here."
          : "You rejected the plan. NEXUS won't run it.",
      );
    } catch (err) {
      setActionError(describeError(err, action));
    } finally {
      setDialog(null);
      setBusy(null);
      issue.pollNow();
    }
  }

  async function runNow() {
    const run = issue.state?.run;
    if (!run) return;
    setBusy("runNow");
    setActionError(null);
    setDone(null);
    try {
      issue.replace(await client.startNow(run.runId));
      setDone("Starting now instead of waiting for the scheduled window.");
    } catch (err) {
      setActionError(describeError(err, "runNow"));
      issue.pollNow();
    } finally {
      setBusy(null);
    }
  }

  async function cancel() {
    const task = issue.state?.task;
    if (!task) return;
    if (decisionNoteProblem(note, false)) return;
    setBusy("cancel");
    setActionError(null);
    try {
      await client.cancelTask(task.taskId, note);
      setDone("You canceled this task.");
    } catch (err) {
      setActionError(describeError(err, "cancel"));
    } finally {
      setDialog(null);
      setBusy(null);
      issue.pollNow();
    }
  }

  if (!issue.loaded) return <Spinner label="Loading NEXUS" />;

  if (!issue.state) {
    return (
      <Stack space="space.200">
        {issue.error ? <ErrorBanner error={issue.error} onRetry={issue.pollNow} /> : null}
        {issue.error ? null : (
          <EmptyState
            header="NEXUS hasn't worked on this yet"
            description="Assign this work item to NEXUS, or mention it in a comment, to plan a deploy, a test run or a rollback."
          />
        )}
      </Stack>
    );
  }

  const noteProblem = decisionNoteProblem(note, dialog === "reject");
  const plan = view.plan;

  return (
    <Stack space="space.200">
      {issue.error ? <ErrorBanner error={issue.error} onRetry={issue.pollNow} /> : null}

      {view.task ? (
        <Stack space="space.050">
          <Inline space="space.100" alignBlock="center" shouldWrap>
            <LabelLozenge label={view.task.state} />
            <Text>{view.task.statusLine}</Text>
          </Inline>
          <Text color="color.text.subtle">Updated {view.task.updated}</Text>
        </Stack>
      ) : null}

      {view.dataLabels.length > 0 ? (
        <Inline space="space.100" shouldWrap>
          {view.dataLabels.map((l) => (
            <LabelLozenge key={l.text} label={l} />
          ))}
        </Inline>
      ) : null}

      <NoticeList notices={view.notices} />

      {done ? (
        <SectionMessage appearance="success" title="Done">
          <Text>{done}</Text>
        </SectionMessage>
      ) : null}
      {actionError ? (
        <ErrorBanner
          error={actionError}
          onReload={issue.pollNow}
          onDismiss={() => setActionError(null)}
        />
      ) : null}

      {view.can.approve || view.can.reject || view.can.runNow || view.can.cancel ? (
        <Inline space="space.100" shouldWrap>
          {view.can.approve && plan ? (
            <Button appearance="primary" isDisabled={busy !== null} onClick={() => open("approve")}>
              Approve
            </Button>
          ) : null}
          {view.can.reject && plan ? (
            <Button appearance="warning" isDisabled={busy !== null} onClick={() => open("reject")}>
              Reject
            </Button>
          ) : null}
          {view.can.runNow && view.run ? (
            <LoadingButton
              appearance="default"
              isLoading={busy === "runNow"}
              isDisabled={busy !== null && busy !== "runNow"}
              onClick={() => void runNow()}
            >
              Run now
            </LoadingButton>
          ) : null}
          {view.can.cancel && view.task ? (
            <Button appearance="subtle" isDisabled={busy !== null} onClick={() => open("cancel")}>
              Cancel task
            </Button>
          ) : null}
        </Inline>
      ) : null}

      {plan ? <PlanSection plan={plan} /> : null}

      {view.run ? (
        <Inline space="space.100" alignBlock="center" shouldWrap>
          <Text weight="medium">Run</Text>
          <LabelLozenge label={view.run.status} />
          {view.run.queue ? <Text>Queue position {view.run.queue}</Text> : null}
          {view.run.notBefore ? (
            <Text>
              Not before {view.run.notBefore} ({view.run.notBeforeRelative})
            </Text>
          ) : null}
        </Inline>
      ) : null}

      {view.statusLines.length > 0 ? <Activity view={view} /> : null}

      {view.approvals.length > 0 ? (
        <Stack space="space.050">
          <Heading size="xsmall">Decisions</Heading>
          {view.approvals.map((a) => (
            <Inline key={a.approvalId} space="space.100" alignBlock="center" shouldWrap>
              <LabelLozenge label={a.decision} />
              <Person accountId={a.by} />
              <Text color="color.text.subtle">
                {a.via}, {a.at}
              </Text>
              {a.note ? <Text>“{a.note}”</Text> : null}
            </Inline>
          ))}
        </Stack>
      ) : null}

      {view.receipts.length > 0 ? (
        <Stack space="space.050">
          <Heading size="xsmall">Receipts</Heading>
          {view.receipts.map((r) => (
            <Inline key={r.receiptId} space="space.100" alignBlock="center" shouldWrap>
              <LabelLozenge label={r.outcome} />
              {r.sample ? <Lozenge appearance="new">Sample</Lozenge> : null}
              <Text>{r.auditId}</Text>
              <Text color="color.text.subtle">{r.when}</Text>
              <Button
                appearance="subtle"
                spacing="compact"
                onClick={() => setReceiptId(r.receiptId)}
              >
                View receipt
              </Button>
            </Inline>
          ))}
        </Stack>
      ) : null}

      {view.context ? (
        <Stack space="space.050">
          <Heading size="xsmall">What NEXUS read</Heading>
          <ReasonList reasons={view.context.sources} />
          {view.context.inaccessible.length > 0 ? (
            <Text color="color.text.subtle">
              Not readable with the requester's permissions: {view.context.inaccessible.join(", ")}
            </Text>
          ) : null}
          <Text color="color.text.subtle">Read {view.context.readAt}</Text>
        </Stack>
      ) : null}

      {dialog === "approve" && plan ? (
        <ModalTransition>
          <Modal onClose={() => setDialog(null)} label="Approve the plan">
            <ModalHeader>
              <ModalTitle>Approve this plan?</ModalTitle>
            </ModalHeader>
            <ModalBody>
              <Stack space="space.150">
                <Text>{plan.summary}</Text>
                {plan.actions.map((a) => (
                  <Text key={a} weight="medium">
                    {a}
                  </Text>
                ))}
                <Text>
                  You are approving plan {plan.hashShort}. If it changes before you confirm, NEXUS
                  asks you to look again.
                </Text>
                <NoteField
                  id="nexus-approve-note"
                  label="Note (optional)"
                  value={note}
                  problem={noteProblem}
                  onChange={setNote}
                />
              </Stack>
            </ModalBody>
            <ModalFooter>
              <Button appearance="subtle" onClick={() => setDialog(null)}>
                Back
              </Button>
              <LoadingButton
                appearance="primary"
                isLoading={busy === "approve"}
                isDisabled={noteProblem !== null}
                onClick={() => void decide("approved")}
              >
                Approve plan
              </LoadingButton>
            </ModalFooter>
          </Modal>
        </ModalTransition>
      ) : null}

      {dialog === "reject" && plan ? (
        <ModalTransition>
          <Modal onClose={() => setDialog(null)} label="Reject the plan">
            <ModalHeader>
              <ModalTitle>Reject this plan?</ModalTitle>
            </ModalHeader>
            <ModalBody>
              <Stack space="space.150">
                <Text>{plan.summary}</Text>
                <NoteField
                  id="nexus-reject-reason"
                  label="Reason (required)"
                  value={note}
                  problem={noteProblem}
                  onChange={setNote}
                />
              </Stack>
            </ModalBody>
            <ModalFooter>
              <Button appearance="subtle" onClick={() => setDialog(null)}>
                Back
              </Button>
              <LoadingButton
                appearance="warning"
                isLoading={busy === "reject"}
                isDisabled={noteProblem !== null}
                onClick={() => void decide("rejected")}
              >
                Reject plan
              </LoadingButton>
            </ModalFooter>
          </Modal>
        </ModalTransition>
      ) : null}

      {dialog === "cancel" && view.task ? (
        <ModalTransition>
          <Modal onClose={() => setDialog(null)} label="Cancel the task">
            <ModalHeader>
              <ModalTitle>Cancel this task?</ModalTitle>
            </ModalHeader>
            <ModalBody>
              <Stack space="space.150">
                <Text>
                  NEXUS stops this task. If a run already started, it finishes or rolls back the
                  current step first.
                </Text>
                <NoteField
                  id="nexus-cancel-reason"
                  label="Reason (optional)"
                  value={note}
                  problem={noteProblem}
                  onChange={setNote}
                />
              </Stack>
            </ModalBody>
            <ModalFooter>
              <Button appearance="subtle" onClick={() => setDialog(null)}>
                Back
              </Button>
              <LoadingButton
                appearance="danger"
                isLoading={busy === "cancel"}
                isDisabled={noteProblem !== null}
                onClick={() => void cancel()}
              >
                Cancel the task
              </LoadingButton>
            </ModalFooter>
          </Modal>
        </ModalTransition>
      ) : null}

      {receiptId ? (
        <ReceiptModal
          receiptId={receiptId}
          client={client}
          viewer={viewer}
          onClose={() => setReceiptId(null)}
        />
      ) : null}
    </Stack>
  );
}
