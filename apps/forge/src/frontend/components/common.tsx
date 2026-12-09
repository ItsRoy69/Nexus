// Small presentational pieces shared by every screen. Everything from the cloud or a ticket is
// rendered as text children of Text, Code or Link, never as markup, Markdown or ADF.
import {
  Button,
  Code,
  Inline,
  Link,
  List,
  ListItem,
  Lozenge,
  SectionMessage,
  Stack,
  Text,
  Tooltip,
  User,
} from "@forge/react";
import type { ReactNode } from "react";
import type { ReasonView } from "../../viewmodels/common";
import type { ErrorView } from "../../viewmodels/errors";
import type { Notice } from "../../viewmodels/issue-panel";
import type { Label } from "../../viewmodels/labels";

export function LabelLozenge({ label }: { label: Label }) {
  return <Lozenge appearance={label.appearance}>{label.text}</Lozenge>;
}

/** A short hash in code with the full value in a tooltip. */
export function HashCode({ short, full }: { short: string; full: string }) {
  return (
    <Tooltip content={full}>
      <Code>{short}</Code>
    </Tooltip>
  );
}

export function Field({ label, children }: { label: string; children: ReactNode }) {
  return (
    <Inline space="space.100" alignBlock="center" shouldWrap>
      <Text weight="medium">{label}</Text>
      {children}
    </Inline>
  );
}

/** An account, or NEXUS itself for automatic and policy decisions. */
export function Person({ accountId }: { accountId: string }) {
  if (!accountId || accountId === "nexus") return <Text>NEXUS</Text>;
  return <User accountId={accountId} />;
}

export function ReasonList({ reasons }: { reasons: ReasonView[] }) {
  if (reasons.length === 0) return null;
  return (
    <List type="unordered">
      {reasons.map((r) => (
        <ListItem key={`${r.text}|${r.sourceTitle ?? ""}`}>
          <Inline space="space.050" shouldWrap>
            <Text>{r.text}</Text>
            {r.sourceUrl ? (
              <Link href={r.sourceUrl} openNewTab>
                {r.sourceTitle ?? "Source"}
              </Link>
            ) : r.sourceTitle ? (
              <Text color="color.text.subtle">({r.sourceTitle})</Text>
            ) : null}
          </Inline>
        </ListItem>
      ))}
    </List>
  );
}

export function ErrorBanner({
  error,
  onRetry,
  onReload,
  onDismiss,
}: {
  error: ErrorView;
  onRetry?: () => void;
  onReload?: () => void;
  onDismiss?: () => void;
}) {
  const problems = [...new Set(error.problems)];
  return (
    <SectionMessage appearance={error.appearance} title={error.title}>
      <Stack space="space.100">
        <Text>{error.message}</Text>
        {problems.length > 0 ? (
          <List type="unordered">
            {problems.map((p) => (
              <ListItem key={p}>
                <Text>{p}</Text>
              </ListItem>
            ))}
          </List>
        ) : null}
        <Inline space="space.100">
          {error.retryable && onRetry ? (
            <Button appearance="default" onClick={onRetry}>
              Try again
            </Button>
          ) : null}
          {error.reload && onReload ? (
            <Button appearance="default" onClick={onReload}>
              Reload
            </Button>
          ) : null}
          {onDismiss ? (
            <Button appearance="subtle" onClick={onDismiss}>
              Dismiss
            </Button>
          ) : null}
        </Inline>
      </Stack>
    </SectionMessage>
  );
}

export function NoticeList({ notices }: { notices: Notice[] }) {
  return (
    <>
      {notices.map((n) => (
        <SectionMessage key={n.title} appearance={n.appearance} title={n.title}>
          <Text>{n.message}</Text>
        </SectionMessage>
      ))}
    </>
  );
}
