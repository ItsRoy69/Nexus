// Settings: a draft edited with the pure helpers in viewmodels/settings, validated before saving
// and saved with the version it was read at. The cloud rejects a stale version (409), and the
// admin is asked to reload rather than overwrite someone else's change.
import {
  Button,
  DynamicTable,
  Heading,
  Inline,
  Label,
  List,
  ListItem,
  LoadingButton,
  Lozenge,
  Range,
  SectionMessage,
  Spinner,
  Stack,
  Text,
  User,
} from "@forge/react";
import type { ApprovalPolicyRule, SiteSettings } from "@nexus/contracts";
import { useMemo, useState } from "react";
import type { C2Client } from "../../shared/c2-client";
import { describeError, type ErrorView } from "../../viewmodels/errors";
import { formatDuration } from "../../viewmodels/format";
import {
  ACTION_TYPE_TEXT,
  catalogRows,
  ECO_MODE_TEXT,
  ECO_MODES,
  isDirty,
  movePolicy,
  newEnvironment,
  newPolicy,
  newRegion,
  POLICY_EFFECT_TEXT,
  POLICY_EFFECTS,
  policyMatchText,
  problemsAt,
  removeAt,
  setEcoMode,
  updateEnvironment,
  updatePolicy,
  updateRegion,
  validateSettings,
} from "../../viewmodels/settings";
import { ErrorBanner } from "../components/common";
import {
  ApproverList,
  Choices,
  ListField,
  NumberField,
  type Option,
  Problems,
  SelectField,
  TextField,
  ToggleField,
} from "./fields";

type Match = ApprovalPolicyRule["match"];
type ActionType = NonNullable<Match["actionTypes"]>[number];
type Tier = NonNullable<Match["serviceTiers"]>[number];
type RiskLevel = NonNullable<Match["minRisk"]>;
type Impact = NonNullable<Match["dependencyImpact"]>;

const ACTION_TYPES = Object.keys(ACTION_TYPE_TEXT) as ActionType[];
const ACTION_OPTIONS: Option[] = ACTION_TYPES.map((t) => ({
  label: ACTION_TYPE_TEXT[t],
  value: t,
}));
const TIERS: readonly Tier[] = ["critical", "standard", "low"];
const TIER_OPTIONS: Option[] = [
  { label: "Critical", value: "critical" },
  { label: "Standard", value: "standard" },
  { label: "Low", value: "low" },
];
const RISKS: readonly RiskLevel[] = ["low", "medium", "high"];
const RISK_OPTIONS: Option[] = [
  { label: "Any risk", value: "" },
  { label: "Low or higher", value: "low" },
  { label: "Medium or higher", value: "medium" },
  { label: "High", value: "high" },
];
const IMPACTS: readonly Impact[] = ["none", "some", "critical"];
const IMPACT_OPTIONS: Option[] = [
  { label: "Any", value: "" },
  { label: "None", value: "none" },
  { label: "Some", value: "some" },
  { label: "Critical", value: "critical" },
];
const EFFECT_OPTIONS: Option[] = POLICY_EFFECTS.map((e) => ({
  label: POLICY_EFFECT_TEXT[e],
  value: e,
}));
const ECO_OPTIONS: Option[] = ECO_MODES.map((m) => ({ label: ECO_MODE_TEXT[m], value: m }));
const BLAST_STEPS = [1, 2, 3, 5, 10, 25, 50];

function blastOptions(current: number | undefined): Option[] {
  const steps =
    current !== undefined && !BLAST_STEPS.includes(current)
      ? [...BLAST_STEPS, current].sort((a, b) => a - b)
      : BLAST_STEPS;
  return [
    { label: "Any size", value: "" },
    ...steps.map((n) => ({ label: `${n} or more nodes`, value: String(n) })),
  ];
}

const pick = <T extends string>(allowed: readonly T[], value: string): T | undefined =>
  (allowed as readonly string[]).includes(value) ? (value as T) : undefined;

const pickAll = <T extends string>(allowed: readonly T[], values: readonly string[]): T[] =>
  values.filter((v): v is T => (allowed as readonly string[]).includes(v));

/** Sets one match condition; an empty list or no value removes it ("any"). */
function setMatch<K extends keyof Match>(
  draft: SiteSettings,
  index: number,
  key: K,
  value: Match[K] | undefined,
): SiteSettings {
  const policy = draft.approvalPolicies[index];
  if (!policy) return draft;
  const match: Match = { ...policy.match };
  if (value === undefined || (Array.isArray(value) && value.length === 0)) delete match[key];
  else match[key] = value as Match[K];
  return updatePolicy(draft, index, { match });
}

interface SectionProps {
  draft: SiteSettings;
  edit: (next: SiteSettings) => void;
  at: (path: string) => string[];
}

function GeneralSection({ draft, edit, at }: SectionProps) {
  return (
    <Stack space="space.100">
      <Heading size="small">General</Heading>
      <TextField
        id="nexus-settings-timezone"
        label="Time zone"
        value={draft.timeZone}
        placeholder="Europe/Berlin"
        hint="Used for schedules and change windows."
        problems={at("timeZone")}
        onChange={(v) => edit({ ...draft, timeZone: v.trim() })}
      />
    </Stack>
  );
}

function EnvironmentsSection({ draft, edit, at }: SectionProps) {
  return (
    <Stack space="space.200">
      <Heading size="small">Environments</Heading>
      <Text color="color.text.subtle">
        The names people can use in requests, who approves changes, and which environments are
        production.
      </Text>
      {draft.environments.map((env, i) => (
        // biome-ignore lint/suspicious/noArrayIndexKey: rows are edited in place and every field follows its value
        <Stack key={i} space="space.100">
          <Inline space="space.200" alignBlock="start" shouldWrap>
            <TextField
              id={`nexus-env-${i}-name`}
              label="Name"
              value={env.name}
              placeholder="staging"
              problems={at(`environments[${i}].name`)}
              onChange={(v) => edit(updateEnvironment(draft, i, { name: v.trim().toLowerCase() }))}
            />
            <ListField
              id={`nexus-env-${i}-aliases`}
              label="Also called"
              value={env.aliases}
              placeholder="stage, pre-prod"
              problems={at(`environments[${i}].aliases`)}
              onChange={(v) => edit(updateEnvironment(draft, i, { aliases: v }))}
            />
          </Inline>
          <Inline space="space.300" shouldWrap>
            <ToggleField
              id={`nexus-env-${i}-production`}
              label="Production"
              checked={env.production}
              onChange={(v) => edit(updateEnvironment(draft, i, { production: v }))}
            />
            <ToggleField
              id={`nexus-env-${i}-named`}
              label="Needs a named approver"
              checked={env.requireNamedApprover}
              onChange={(v) => edit(updateEnvironment(draft, i, { requireNamedApprover: v }))}
            />
            <ToggleField
              id={`nexus-env-${i}-self`}
              label="The requester may approve"
              checked={env.allowSelfApproval}
              onChange={(v) => edit(updateEnvironment(draft, i, { allowSelfApproval: v }))}
            />
          </Inline>
          <ApproverList
            name={`nexus-env-${i}-approvers`}
            label="Approvers"
            approvers={env.approvers}
            onChange={(v) => edit(updateEnvironment(draft, i, { approvers: v }))}
          />
          <Problems messages={at(`environments[${i}].approvers`)} />
          <Inline space="space.100">
            <Button appearance="subtle" onClick={() => edit(removeAt(draft, "environments", i))}>
              Remove environment
            </Button>
          </Inline>
        </Stack>
      ))}
      <Inline space="space.100">
        <Button
          appearance="default"
          onClick={() =>
            edit({ ...draft, environments: [...draft.environments, newEnvironment()] })
          }
        >
          Add environment
        </Button>
      </Inline>
    </Stack>
  );
}

function RegionsSection({ draft, edit, at }: SectionProps) {
  return (
    <Stack space="space.200">
      <Heading size="small">Regions and residency</Heading>
      <Text color="color.text.subtle">
        Where servers run, the electricity grid zone used for carbon data, and the residency labels
        requests can require.
      </Text>
      {draft.regions.map((region, i) => (
        // biome-ignore lint/suspicious/noArrayIndexKey: rows are edited in place and every field follows its value
        <Inline key={i} space="space.200" alignBlock="end" shouldWrap>
          <TextField
            id={`nexus-region-${i}-name`}
            label="Region"
            value={region.name}
            placeholder="eu-1"
            problems={at(`regions[${i}].name`)}
            onChange={(v) => edit(updateRegion(draft, i, { name: v.trim() }))}
          />
          <TextField
            id={`nexus-region-${i}-zone`}
            label="Grid zone"
            value={region.gridZone}
            placeholder="DE"
            problems={at(`regions[${i}].gridZone`)}
            onChange={(v) => edit(updateRegion(draft, i, { gridZone: v.trim().toUpperCase() }))}
          />
          <ListField
            id={`nexus-region-${i}-residency`}
            label="Residency labels"
            value={region.residencyLabels}
            placeholder="eu"
            problems={at(`regions[${i}].residencyLabels`)}
            onChange={(v) => edit(updateRegion(draft, i, { residencyLabels: v }))}
          />
          <Button appearance="subtle" onClick={() => edit(removeAt(draft, "regions", i))}>
            Remove region
          </Button>
        </Inline>
      ))}
      <Inline space="space.100">
        <Button
          appearance="default"
          onClick={() => edit({ ...draft, regions: [...draft.regions, newRegion()] })}
        >
          Add region
        </Button>
      </Inline>
    </Stack>
  );
}

function CatalogSection({ draft }: { draft: SiteSettings }) {
  const rows = catalogRows(draft.services);
  return (
    <Stack space="space.100">
      <Heading size="small">Service catalog</Heading>
      <Text color="color.text.subtle">
        Read-only here: what NEXUS may deploy or run, and how. Commands come from the catalog, never
        from a work item.
      </Text>
      {rows.length === 0 ? (
        <Text>No services yet.</Text>
      ) : (
        <DynamicTable
          caption="Services and test suites"
          head={{
            cells: [
              { key: "name", content: "Name" },
              { key: "kind", content: "Kind" },
              { key: "tier", content: "Tier" },
              { key: "runtime", content: "Runtime" },
              { key: "environments", content: "Environments" },
              { key: "versions", content: "Versions" },
              { key: "dependencies", content: "Depends on" },
              { key: "owner", content: "Owner" },
            ],
          }}
          rows={rows.map((r) => ({
            key: r.name,
            cells: [
              { key: "name", content: <Text>{r.displayName}</Text> },
              { key: "kind", content: <Text>{r.kind}</Text> },
              { key: "tier", content: <Text>{r.tier}</Text> },
              { key: "runtime", content: <Text>{r.runtime}</Text> },
              { key: "environments", content: <Text>{r.environments}</Text> },
              { key: "versions", content: <Text>{r.versions}</Text> },
              { key: "dependencies", content: <Text>{r.dependencies}</Text> },
              {
                key: "owner",
                content: r.owner ? <User accountId={r.owner} /> : <Text>—</Text>,
              },
            ],
          }))}
        />
      )}
    </Stack>
  );
}

function PoliciesSection({ draft, edit, at }: SectionProps) {
  const envOptions: Option[] = draft.environments
    .map((e) => e.name)
    .filter((n) => n.length > 0)
    .map((n) => ({ label: n, value: n }));
  const last = draft.approvalPolicies.length - 1;
  return (
    <Stack space="space.200">
      <Heading size="small">Approval policies</Heading>
      <Text color="color.text.subtle">
        Rules are checked in this order, after the built-in guardrails. A condition left empty
        matches anything.
      </Text>
      {draft.approvalPolicies.map((p, i) => (
        // biome-ignore lint/suspicious/noArrayIndexKey: rules are reordered and edited in place; every field follows its value
        <Stack key={i} space="space.100">
          <Inline space="space.100" alignBlock="center" shouldWrap>
            <Text weight="medium">{`${i + 1}.`}</Text>
            <Lozenge appearance={p.effect === "deny" ? "removed" : "default"}>
              {POLICY_EFFECT_TEXT[p.effect]}
            </Lozenge>
            <Text color="color.text.subtle">{policyMatchText(p.match)}</Text>
          </Inline>
          <Inline space="space.200" alignBlock="start" shouldWrap>
            <TextField
              id={`nexus-policy-${i}-id`}
              label="Rule ID"
              value={p.id}
              problems={at(`approvalPolicies[${i}].id`)}
              onChange={(v) => edit(updatePolicy(draft, i, { id: v.trim().toLowerCase() }))}
            />
            <TextField
              id={`nexus-policy-${i}-description`}
              label="Description"
              value={p.description}
              onChange={(v) => edit(updatePolicy(draft, i, { description: v }))}
            />
            <SelectField
              id={`nexus-policy-${i}-effect`}
              label="Effect"
              options={EFFECT_OPTIONS}
              value={p.effect}
              onChange={(v) =>
                edit(updatePolicy(draft, i, { effect: pick(POLICY_EFFECTS, v) ?? p.effect }))
              }
            />
          </Inline>
          <TextField
            id={`nexus-policy-${i}-reason`}
            label="Reason people see"
            value={p.reason}
            problems={at(`approvalPolicies[${i}].reason`)}
            onChange={(v) => edit(updatePolicy(draft, i, { reason: v }))}
          />
          <Inline space="space.300" alignBlock="start" shouldWrap>
            <Choices
              name={`nexus-policy-${i}-environments`}
              label="Environments"
              options={envOptions}
              value={p.match.environments ?? []}
              onChange={(v) => edit(setMatch(draft, i, "environments", v))}
            />
            <Choices
              name={`nexus-policy-${i}-actions`}
              label="Actions"
              options={ACTION_OPTIONS}
              value={p.match.actionTypes ?? []}
              onChange={(v) => edit(setMatch(draft, i, "actionTypes", pickAll(ACTION_TYPES, v)))}
            />
            <Choices
              name={`nexus-policy-${i}-tiers`}
              label="Service tiers"
              options={TIER_OPTIONS}
              value={p.match.serviceTiers ?? []}
              onChange={(v) => edit(setMatch(draft, i, "serviceTiers", pickAll(TIERS, v)))}
            />
          </Inline>
          <Inline space="space.200" alignBlock="start" shouldWrap>
            <ListField
              id={`nexus-policy-${i}-services`}
              label="Services"
              value={p.match.services ?? []}
              placeholder="checkout"
              problems={at(`approvalPolicies[${i}].match.services`)}
              onChange={(v) => edit(setMatch(draft, i, "services", v))}
            />
            <ListField
              id={`nexus-policy-${i}-items`}
              label="Configuration items"
              value={p.match.configurationItems ?? []}
              onChange={(v) => edit(setMatch(draft, i, "configurationItems", v))}
            />
            <SelectField
              id={`nexus-policy-${i}-risk`}
              label="Risk"
              options={RISK_OPTIONS}
              value={p.match.minRisk ?? ""}
              onChange={(v) => edit(setMatch(draft, i, "minRisk", pick(RISKS, v)))}
            />
            <SelectField
              id={`nexus-policy-${i}-blast`}
              label="Blast radius"
              options={blastOptions(p.match.minBlastRadius)}
              value={p.match.minBlastRadius === undefined ? "" : String(p.match.minBlastRadius)}
              onChange={(v) =>
                edit(setMatch(draft, i, "minBlastRadius", v === "" ? undefined : Number(v)))
              }
            />
            <SelectField
              id={`nexus-policy-${i}-impact`}
              label="Dependency impact"
              options={IMPACT_OPTIONS}
              value={p.match.dependencyImpact ?? ""}
              onChange={(v) => edit(setMatch(draft, i, "dependencyImpact", pick(IMPACTS, v)))}
            />
          </Inline>
          {p.effect === "named" ? (
            <ApproverList
              name={`nexus-policy-${i}-approvers`}
              label="Named approvers"
              approvers={p.approvers ?? []}
              onChange={(v) => edit(updatePolicy(draft, i, { approvers: v }))}
            />
          ) : null}
          <Problems messages={at(`approvalPolicies[${i}].approvers`)} />
          <Inline space="space.100" shouldWrap>
            <Button
              appearance="default"
              isDisabled={i === 0}
              onClick={() => edit(movePolicy(draft, i, -1))}
            >
              Move up
            </Button>
            <Button
              appearance="default"
              isDisabled={i === last}
              onClick={() => edit(movePolicy(draft, i, 1))}
            >
              Move down
            </Button>
            <Button
              appearance="subtle"
              onClick={() => edit(removeAt(draft, "approvalPolicies", i))}
            >
              Remove rule
            </Button>
          </Inline>
        </Stack>
      ))}
      <Inline space="space.100">
        <Button
          appearance="default"
          onClick={() =>
            edit({
              ...draft,
              approvalPolicies: [...draft.approvalPolicies, newPolicy(draft.approvalPolicies)],
            })
          }
        >
          Add rule
        </Button>
      </Inline>
    </Stack>
  );
}

function AutomationSection({ draft, edit, at }: SectionProps) {
  const envOptions: Option[] = draft.environments
    .map((e) => e.name)
    .filter((n) => n.length > 0)
    .map((n) => ({ label: n, value: n }));
  return (
    <Stack space="space.200">
      <Heading size="small">Auto-approve</Heading>
      <Text color="color.text.subtle">
        Requests whose action and environment are both ticked here can be approved without a person.
        The built-in guardrails still run first.
      </Text>
      <Inline space="space.300" alignBlock="start" shouldWrap>
        <Choices
          name="nexus-auto-actions"
          label="Actions"
          options={ACTION_OPTIONS}
          value={draft.autoApprove.actionTypes}
          onChange={(v) =>
            edit({
              ...draft,
              autoApprove: { ...draft.autoApprove, actionTypes: pickAll(ACTION_TYPES, v) },
            })
          }
        />
        <Choices
          name="nexus-auto-environments"
          label="Environments"
          options={envOptions}
          value={draft.autoApprove.environments}
          onChange={(v) =>
            edit({ ...draft, autoApprove: { ...draft.autoApprove, environments: v } })
          }
        />
      </Inline>
      <Problems messages={at("autoApprove")} />

      <Heading size="small">Eco mode</Heading>
      <SelectField
        id="nexus-settings-eco"
        label="Placement"
        options={ECO_OPTIONS}
        value={draft.ecoMode}
        hint="Picking a mode sets the carbon weight to its preset."
        onChange={(v) => {
          const mode = pick(ECO_MODES, v);
          if (mode) edit(setEcoMode(draft, mode));
        }}
      />
      <Stack space="space.050">
        <Label labelFor="nexus-settings-carbon-weight">Carbon weight</Label>
        <Range
          id="nexus-settings-carbon-weight"
          min={0}
          max={1}
          step={0.05}
          value={draft.carbonWeight}
          onChange={(v: number) => {
            const n = Number(v);
            if (Number.isFinite(n)) {
              edit({ ...draft, carbonWeight: Math.min(1, Math.max(0, Math.round(n * 100) / 100)) });
            }
          }}
        />
        <Text color="color.text.subtle">
          {`${draft.carbonWeight.toFixed(2)}: how much carbon counts against speed when NEXUS places work, from 0 (speed only) to 1 (carbon only).`}
        </Text>
        <Problems messages={at("carbonWeight")} />
      </Stack>
    </Stack>
  );
}

function PlansAndLimitsSection({
  draft,
  edit,
  at,
  validity,
}: SectionProps & { validity: (key: string) => (valid: boolean) => void }) {
  const limit = (key: keyof SiteSettings["limits"], n: number) =>
    edit({ ...draft, limits: { ...draft.limits, [key]: n } });
  return (
    <Stack space="space.200">
      <Heading size="small">Plans and limits</Heading>
      <Inline space="space.200" alignBlock="start" shouldWrap>
        <NumberField
          id="nexus-settings-plan-ttl"
          label="Plan lifetime (seconds)"
          value={draft.planTtlSec}
          hint={`How long a plan waits for a decision: 300 to 604800. Now ${formatDuration(draft.planTtlSec)}.`}
          problems={at("planTtlSec")}
          onValidity={validity("planTtlSec")}
          onChange={(n) => edit({ ...draft, planTtlSec: n })}
        />
        <NumberField
          id="nexus-settings-handoff"
          label="Hand off to the issue panel after (seconds)"
          value={draft.handoffAfterSec}
          hint={`How long the agent conversation waits before the issue panel takes over: 60 to 3300. Now ${formatDuration(draft.handoffAfterSec)}.`}
          problems={at("handoffAfterSec")}
          onValidity={validity("handoffAfterSec")}
          onChange={(n) => edit({ ...draft, handoffAfterSec: n })}
        />
      </Inline>
      <Inline space="space.200" alignBlock="start" shouldWrap>
        <NumberField
          id="nexus-settings-runs-concurrent"
          label="Runs at once"
          value={draft.limits.runsConcurrent}
          hint="1 to 20"
          problems={at("limits.runsConcurrent")}
          onValidity={validity("runsConcurrent")}
          onChange={(n) => limit("runsConcurrent", n)}
        />
        <NumberField
          id="nexus-settings-runs-hour"
          label="Runs per hour"
          value={draft.limits.runsPerHour}
          hint="1 to 500"
          problems={at("limits.runsPerHour")}
          onValidity={validity("runsPerHour")}
          onChange={(n) => limit("runsPerHour", n)}
        />
        <NumberField
          id="nexus-settings-queue"
          label="Runs that may wait in the queue"
          value={draft.limits.queueCap}
          hint="0 to 200"
          problems={at("limits.queueCap")}
          onValidity={validity("queueCap")}
          onChange={(n) => limit("queueCap", n)}
        />
      </Inline>
    </Stack>
  );
}

export interface SettingsTabProps {
  /** The saved settings from the cloud; the tab edits a copy. */
  settings: SiteSettings | null;
  loading: boolean;
  error: ErrorView | null;
  client: Pick<C2Client, "putSettings">;
  onSaved: (settings: SiteSettings) => void;
  onReload: () => void;
}

export function SettingsTab({
  settings,
  loading,
  error,
  client,
  onSaved,
  onReload,
}: SettingsTabProps) {
  const [base, setBase] = useState<SiteSettings | null>(settings);
  const [draft, setDraft] = useState<SiteSettings | null>(settings);
  const [formKey, setFormKey] = useState(0);
  const [discard, setDiscard] = useState(false);
  const [badNumbers, setBadNumbers] = useState<string[]>([]);
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<ErrorView | null>(null);
  const [savedNote, setSavedNote] = useState<string | null>(null);

  // A new saved copy (first load, reload, attach) replaces the draft unless there are edits.
  if (settings && settings !== base && (discard || !isDirty(base, draft))) {
    setBase(settings);
    setDraft(settings);
    setFormKey((k) => k + 1);
    setBadNumbers([]);
    setDiscard(false);
  }

  const problems = useMemo(() => (draft ? validateSettings(draft) : []), [draft]);

  if (!draft) {
    if (error) return <ErrorBanner error={error} onRetry={onReload} />;
    return loading ? <Spinner label="Loading settings" /> : null;
  }

  const dirty = isDirty(base, draft);
  const at = (path: string) => problemsAt(problems, path);
  const edit = (next: SiteSettings) => {
    setDraft(next);
    setSavedNote(null);
  };
  const validity = (key: string) => (valid: boolean) =>
    setBadNumbers((bad) =>
      valid ? bad.filter((k) => k !== key) : bad.includes(key) ? bad : [...bad, key],
    );

  async function save() {
    if (!draft || problems.length > 0 || badNumbers.length > 0) return;
    setSaving(true);
    setSaveError(null);
    setSavedNote(null);
    try {
      // `version` is the one this draft was read at; the cloud refuses it if someone saved since.
      const next = await client.putSettings(draft);
      setBase(next);
      setDraft(next);
      setFormKey((k) => k + 1);
      setBadNumbers([]);
      setSavedNote(`Saved as version ${next.version}.`);
      onSaved(next);
    } catch (err) {
      setSaveError(describeError(err, "saveSettings"));
    } finally {
      setSaving(false);
    }
  }

  const reloadDiscarding = () => {
    setDiscard(true);
    setSaveError(null);
    setSavedNote(null);
    onReload();
  };
  const revert = () => {
    setDraft(base);
    setFormKey((k) => k + 1);
    setBadNumbers([]);
    setSaveError(null);
  };

  const blocked = !dirty || saving || problems.length > 0 || badNumbers.length > 0;
  const messages = [...new Set(problems.map((p) => p.message))];

  return (
    <Stack space="space.300">
      {error ? <ErrorBanner error={error} onRetry={onReload} /> : null}
      <Inline space="space.100" alignBlock="center" shouldWrap>
        <LoadingButton
          appearance="primary"
          isLoading={saving}
          isDisabled={blocked}
          onClick={() => void save()}
        >
          Save settings
        </LoadingButton>
        <Button appearance="subtle" isDisabled={!dirty || saving} onClick={revert}>
          Discard changes
        </Button>
        <Text color="color.text.subtle">
          {dirty ? "Unsaved changes" : `Version ${base?.version ?? draft.version}`}
        </Text>
      </Inline>
      {saveError ? (
        <ErrorBanner
          error={saveError}
          onRetry={() => void save()}
          onReload={reloadDiscarding}
          onDismiss={() => setSaveError(null)}
        />
      ) : null}
      {savedNote ? (
        <SectionMessage appearance="success" title="Settings saved">
          <Text>{savedNote}</Text>
        </SectionMessage>
      ) : null}
      {messages.length > 0 ? (
        <SectionMessage appearance="warning" title="Fix these before saving">
          <List type="unordered">
            {messages.map((m) => (
              <ListItem key={m}>
                <Text>{m}</Text>
              </ListItem>
            ))}
          </List>
        </SectionMessage>
      ) : null}
      <Stack key={formKey} space="space.400">
        <GeneralSection draft={draft} edit={edit} at={at} />
        <EnvironmentsSection draft={draft} edit={edit} at={at} />
        <RegionsSection draft={draft} edit={edit} at={at} />
        <PoliciesSection draft={draft} edit={edit} at={at} />
        <AutomationSection draft={draft} edit={edit} at={at} />
        <PlansAndLimitsSection draft={draft} edit={edit} at={at} validity={validity} />
        <CatalogSection draft={draft} />
      </Stack>
    </Stack>
  );
}
