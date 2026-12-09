// Receipt viewer: GET /panel/v1/receipts/{id} → buildReceiptView, shown as plain text in a modal.
import {
  Button,
  DynamicTable,
  Heading,
  Inline,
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
} from "@forge/react";
import type { Receipt } from "@nexus/contracts";
import { useCallback, useEffect, useRef, useState } from "react";
import type { C2Client } from "../../shared/c2-client";
import { describeError, type ErrorView } from "../../viewmodels/errors";
import type { TimeOptions } from "../../viewmodels/format";
import { buildReceiptView, type ReceiptView } from "../../viewmodels/receipt";
import { ErrorBanner, Field, HashCode, LabelLozenge, Person, ReasonList } from "./common";

const STEP_HEAD = {
  cells: [
    { key: "step", content: "Step" },
    { key: "phase", content: "Phase" },
    { key: "node", content: "Node" },
    { key: "status", content: "Status" },
    { key: "attempts", content: "Attempts" },
    { key: "error", content: "Error code" },
  ],
};

export function ReceiptBody({ view }: { view: ReceiptView }) {
  return (
    <Stack space="space.200">
      <Inline space="space.100" alignBlock="center" shouldWrap>
        <LabelLozenge label={view.outcome} />
        {view.sample ? <Lozenge appearance="new">Sample</Lozenge> : null}
        <Text>{view.reason}</Text>
      </Inline>
      {view.uncertainNote ? (
        <SectionMessage appearance="warning" title="Outcome not confirmed">
          <Text>{view.uncertainNote}</Text>
        </SectionMessage>
      ) : null}

      <Stack space="space.050">
        <Field label="Audit ID">
          <Text>{view.auditId}</Text>
        </Field>
        <Field label="Requested by">
          <Person accountId={view.requester} />
        </Field>
        <Field label="How">
          <Text>{view.invocation}</Text>
        </Field>
        {view.issueKey ? (
          <Field label="Work item">
            <Text>{view.issueKey}</Text>
          </Field>
        ) : null}
        <Field label="Recorded">
          <Text>{view.created}</Text>
        </Field>
      </Stack>

      {view.plan ? (
        <Stack space="space.050">
          <Heading size="small">Plan</Heading>
          <Text>{view.plan.summary}</Text>
          {view.plan.actions.map((a) => (
            <Text key={a}>{a}</Text>
          ))}
          <Field label="Plan hash">
            <HashCode short={view.plan.hash.short} full={view.plan.hash.full} />
          </Field>
        </Stack>
      ) : null}

      {view.policy ? (
        <Stack space="space.050">
          <Heading size="small">Policy</Heading>
          <Inline space="space.100" shouldWrap>
            <LabelLozenge label={view.policy.verdict} />
            <LabelLozenge label={view.policy.risk} />
            <Text>Rule {view.policy.rule}</Text>
          </Inline>
          <ReasonList reasons={view.policy.reasons} />
        </Stack>
      ) : null}

      {view.approvals.length > 0 ? (
        <Stack space="space.050">
          <Heading size="small">Decisions</Heading>
          {view.approvals.map((a) => (
            <Inline key={`${a.by}-${a.at}`} space="space.100" alignBlock="center" shouldWrap>
              <LabelLozenge label={a.decision} />
              <Person accountId={a.by} />
              <Text>
                {a.via}, {a.at}
              </Text>
              {a.note ? <Text>“{a.note}”</Text> : null}
            </Inline>
          ))}
        </Stack>
      ) : null}

      {view.placement ? (
        <Stack space="space.050">
          <Heading size="small">Placement</Heading>
          <Field label="Mode">
            <Text>{view.placement.mode}</Text>
          </Field>
          <Field label="Region and nodes">
            <Text>
              {view.placement.region}: {view.placement.nodes}
            </Text>
          </Field>
          <Field label="Start">
            <Text>{view.placement.start}</Text>
          </Field>
          <Field label="Carbon data">
            <Text>{view.placement.carbon}</Text>
          </Field>
          <ReasonList reasons={view.placement.reasons} />
        </Stack>
      ) : null}

      {view.run ? (
        <Stack space="space.050">
          <Heading size="small">Run</Heading>
          <Text>
            Started {view.run.started}, finished {view.run.finished}
          </Text>
          <DynamicTable
            caption="Steps"
            head={STEP_HEAD}
            rows={view.run.steps.map((s) => ({
              key: s.stepId,
              cells: [
                { key: "step", content: `${s.label} (${s.kind})` },
                { key: "phase", content: s.phase },
                { key: "node", content: s.nodeId },
                {
                  key: "status",
                  content: <Lozenge appearance={s.status.appearance}>{s.status.text}</Lozenge>,
                },
                { key: "attempts", content: s.attempts },
                { key: "error", content: s.errorCode ?? "" },
              ],
            }))}
          />
        </Stack>
      ) : null}

      {view.estimates.length > 0 || view.actuals.length > 0 ? (
        <Stack space="space.050">
          <Heading size="small">Estimates and measured use</Heading>
          {view.estimates.map((f) => (
            <Field key={`est-${f.label}`} label={`Estimated ${f.label.toLowerCase()}`}>
              <Text>{f.value}</Text>
            </Field>
          ))}
          {view.actuals.map((f) => (
            <Field key={`act-${f.label}`} label={`Measured ${f.label.toLowerCase()}`}>
              <Text>{f.value}</Text>
            </Field>
          ))}
        </Stack>
      ) : null}

      {view.sources.length > 0 ? (
        <Stack space="space.050">
          <Heading size="small">Sources</Heading>
          <ReasonList reasons={view.sources} />
        </Stack>
      ) : null}

      <Stack space="space.050">
        <Heading size="small">Engines</Heading>
        {view.engines.map((e) => (
          <Inline key={e.label} space="space.100" alignBlock="center">
            <Text weight="medium">{e.label}</Text>
            <Text>{e.value}</Text>
            {e.local ? <Lozenge appearance="new">Local implementation</Lozenge> : null}
          </Inline>
        ))}
      </Stack>

      <Stack space="space.050">
        <Heading size="small">Ledger</Heading>
        <Field label="Chain index">
          <Text>{view.ledger.chainIndex}</Text>
        </Field>
        <Field label="Receipt hash">
          <HashCode short={view.ledger.hash.short} full={view.ledger.hash.full} />
        </Field>
        <Field label="Previous hash">
          {view.ledger.prevHash ? (
            <HashCode short={view.ledger.prevHash.short} full={view.ledger.prevHash.full} />
          ) : (
            <Text>None (first in the chain)</Text>
          )}
        </Field>
        <Field label="Signature">
          <Text>{view.ledger.signatureText}</Text>
          {view.ledger.signature ? (
            <HashCode
              short={view.ledger.signature.sig.short}
              full={view.ledger.signature.sig.full}
            />
          ) : null}
        </Field>
      </Stack>
    </Stack>
  );
}

export function ReceiptModal({
  receiptId,
  client,
  viewer,
  onClose,
}: {
  receiptId: string;
  client: Pick<C2Client, "getReceipt">;
  viewer: TimeOptions;
  onClose: () => void;
}) {
  const [receipt, setReceipt] = useState<Receipt | null>(null);
  const [error, setError] = useState<ErrorView | null>(null);
  const live = useRef(true);
  useEffect(() => {
    live.current = true;
    return () => {
      live.current = false;
    };
  }, []);

  const load = useCallback(() => {
    setError(null);
    client.getReceipt(receiptId).then(
      (r) => {
        if (live.current) setReceipt(r);
      },
      (err: unknown) => {
        if (live.current) setError(describeError(err, "receipt"));
      },
    );
  }, [client, receiptId]);

  useEffect(() => {
    load();
  }, [load]);

  const view = receipt ? buildReceiptView(receipt, viewer) : null;

  return (
    <ModalTransition>
      <Modal onClose={onClose} width="large" label="NEXUS receipt">
        <ModalHeader>
          <ModalTitle>{view ? view.title : "Receipt"}</ModalTitle>
        </ModalHeader>
        <ModalBody>
          {error ? (
            <ErrorBanner error={error} onRetry={load} />
          ) : view ? (
            <ReceiptBody view={view} />
          ) : (
            <Spinner label="Loading the receipt" />
          )}
        </ModalBody>
        <ModalFooter>
          <Button appearance="subtle" onClick={onClose}>
            Close
          </Button>
        </ModalFooter>
      </Modal>
    </ModalTransition>
  );
}
