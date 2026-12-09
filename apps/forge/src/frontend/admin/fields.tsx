// Form fields for the admin screens. List and number fields keep the text being typed and pass a
// parsed value up, so the settings draft only ever holds values of the right type.
import {
  Button,
  CheckboxGroup,
  Inline,
  Label,
  Select,
  Stack,
  Text,
  Textfield,
  Toggle,
  User,
  UserPicker,
} from "@forge/react";
import { useState } from "react";
import {
  addApprover,
  formatList,
  parseList,
  parseWhole,
  removeApprover,
} from "../../viewmodels/settings";

export interface Option {
  label: string;
  value: string;
}

/** The account ID from a UserPicker value. Names, emails and avatars are ignored. */
export function accountIdOf(user: unknown): string {
  if (!user || typeof user !== "object" || Array.isArray(user)) return "";
  const id = (user as { id?: unknown }).id;
  return typeof id === "string" ? id.trim() : "";
}

export function Problems({ messages }: { messages: readonly string[] }) {
  if (messages.length === 0) return null;
  return (
    <Stack space="space.025">
      {[...new Set(messages)].map((m) => (
        <Text key={m} color="color.text.danger">
          {m}
        </Text>
      ))}
    </Stack>
  );
}

function Hint({ text }: { text: string | undefined }) {
  return text ? <Text color="color.text.subtle">{text}</Text> : null;
}

interface FieldBase {
  id: string;
  label: string;
  problems?: readonly string[];
  hint?: string;
}

export function TextField({
  id,
  label,
  value,
  onChange,
  problems = [],
  hint,
  placeholder,
  maxLength,
}: FieldBase & {
  value: string;
  onChange: (value: string) => void;
  placeholder?: string;
  maxLength?: number;
}) {
  return (
    <Stack space="space.050">
      <Label labelFor={id}>{label}</Label>
      <Textfield
        id={id}
        value={value}
        placeholder={placeholder}
        maxLength={maxLength}
        isInvalid={problems.length > 0}
        onChange={(e) => onChange(String(e.target.value ?? ""))}
      />
      <Hint text={hint} />
      <Problems messages={problems} />
    </Stack>
  );
}

/** Comma-separated values; the text stays as typed and the parsed list goes up. */
export function ListField({
  id,
  label,
  value,
  onChange,
  problems = [],
  hint,
  placeholder,
}: FieldBase & {
  value: readonly string[];
  onChange: (value: string[]) => void;
  placeholder?: string;
}) {
  const [text, setText] = useState(() => formatList(value));
  // Follow changes made elsewhere (a reorder or removal) without rewriting what is being typed.
  if (formatList(parseList(text)) !== formatList(value)) setText(formatList(value));
  return (
    <Stack space="space.050">
      <Label labelFor={id}>{label}</Label>
      <Textfield
        id={id}
        value={text}
        placeholder={placeholder}
        isInvalid={problems.length > 0}
        onChange={(e) => {
          const next = String(e.target.value ?? "");
          setText(next);
          onChange(parseList(next));
        }}
      />
      <Hint text={hint} />
      <Problems messages={problems} />
    </Stack>
  );
}

/** A whole number. Text that isn't one stays on screen and is reported through onValidity. */
export function NumberField({
  id,
  label,
  value,
  onChange,
  onValidity,
  problems = [],
  hint,
}: FieldBase & {
  value: number;
  onChange: (value: number) => void;
  onValidity: (valid: boolean) => void;
}) {
  const [text, setText] = useState(() => String(value));
  const parsed = parseWhole(text);
  if (parsed !== null && parsed !== value) setText(String(value));
  const shown = parsed === null ? ["Enter a whole number.", ...problems] : problems;
  return (
    <Stack space="space.050">
      <Label labelFor={id}>{label}</Label>
      <Textfield
        id={id}
        value={text}
        isInvalid={shown.length > 0}
        onChange={(e) => {
          const next = String(e.target.value ?? "");
          setText(next);
          const n = parseWhole(next);
          onValidity(n !== null);
          if (n !== null) onChange(n);
        }}
      />
      <Hint text={hint} />
      <Problems messages={shown} />
    </Stack>
  );
}

export function SelectField({
  id,
  label,
  options,
  value,
  onChange,
  hint,
}: FieldBase & {
  options: readonly Option[];
  value: string;
  onChange: (value: string) => void;
}) {
  const selected = options.find((o) => o.value === value) ?? null;
  return (
    <Stack space="space.050">
      <Label labelFor={id}>{label}</Label>
      <Select
        inputId={id}
        options={[...options]}
        value={selected}
        onChange={(o: Option | null) => onChange(o && typeof o.value === "string" ? o.value : "")}
      />
      <Hint text={hint} />
    </Stack>
  );
}

export function Choices({
  name,
  label,
  options,
  value,
  onChange,
  hint,
}: {
  name: string;
  label: string;
  options: readonly Option[];
  value: readonly string[];
  onChange: (value: string[]) => void;
  hint?: string;
}) {
  return (
    <Stack space="space.050">
      <Text weight="medium">{label}</Text>
      {options.length === 0 ? (
        <Text color="color.text.subtle">Nothing to choose from yet.</Text>
      ) : (
        <CheckboxGroup
          name={name}
          options={[...options]}
          value={[...value]}
          onChange={(values) =>
            onChange(
              Array.isArray(values) ? values.filter((v): v is string => typeof v === "string") : [],
            )
          }
        />
      )}
      <Hint text={hint} />
    </Stack>
  );
}

export function ToggleField({
  id,
  label,
  checked,
  onChange,
}: {
  id: string;
  label: string;
  checked: boolean;
  onChange: (checked: boolean) => void;
}) {
  return (
    <Inline space="space.100" alignBlock="center">
      <Toggle id={id} label={label} isChecked={checked} onChange={() => onChange(!checked)} />
      <Label labelFor={id}>{label}</Label>
    </Inline>
  );
}

/** People by account ID, with a picker to add one. Only the ID is stored. */
export function ApproverList({
  name,
  label,
  approvers,
  onChange,
  hint,
}: {
  name: string;
  label: string;
  approvers: readonly string[];
  onChange: (next: string[]) => void;
  hint?: string;
}) {
  return (
    <Stack space="space.050">
      <Text weight="medium">{label}</Text>
      {approvers.length === 0 ? (
        <Text color="color.text.subtle">No one yet.</Text>
      ) : (
        approvers.map((accountId) => (
          <Inline key={accountId} space="space.100" alignBlock="center">
            <User accountId={accountId} />
            <Button
              appearance="subtle"
              spacing="compact"
              onClick={() => onChange(removeApprover(approvers, accountId))}
            >
              Remove
            </Button>
          </Inline>
        ))
      )}
      {/* Re-keyed after each change so the picker starts empty again. */}
      <UserPicker
        key={`${name}-${approvers.length}`}
        name={name}
        label="Add a person"
        placeholder="Search by name"
        onChange={(user: unknown) => {
          const id = accountIdOf(user);
          if (id) onChange(addApprover(approvers, id));
        }}
      />
      <Hint text={hint} />
    </Stack>
  );
}
