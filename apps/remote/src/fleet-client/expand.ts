// The expansion table of packages/contracts/README.md (D17), for the in-process fake fleet only.
// The real fleet (services/fleet, Go) owns expansion; with STUB_FLEET=0 this file is never used.
// Deterministic: nodes in ascending nodeId order, forward steps s01…, compensations cNN.
import {
  type Action,
  DEFAULT_HEALTH_CHECK,
  type ExpandRequest,
  type HealthCheck,
  NexusError,
  type ServiceSpec,
  type Step,
  type StepKind,
  type StepParams,
} from "@nexus/contracts";

const DEFAULTS: Record<StepKind, { timeoutSec: number; maxAttempts: number }> = {
  pull: { timeoutSec: 300, maxAttempts: 3 },
  start: { timeoutSec: 60, maxAttempts: 2 },
  health_check: { timeoutSec: 60, maxAttempts: 1 },
  switch_traffic: { timeoutSec: 30, maxAttempts: 2 },
  stop: { timeoutSec: 60, maxAttempts: 2 },
  run_suite: { timeoutSec: 900, maxAttempts: 1 },
  bake: { timeoutSec: 120, maxAttempts: 1 },
};

const id = (prefix: "s" | "c", n: number) => `${prefix}${String(n).padStart(2, "0")}`;

export function expandSteps(
  req: ExpandRequest,
  nodeName: (nodeId: string) => string = (n) => n,
): Step[] {
  if (req.actions.length !== 1) {
    throw new NexusError("INVALID", "One action per plan (D20, E4.4)");
  }
  const action = req.actions[0] as Action;
  const nodes = [...req.placement.nodeIds].sort();
  const target = action.type === "run_suite" ? action.suite : action.service;
  const spec = req.services.find((s) => s.name === target);
  if (!spec) throw new NexusError("INVALID", `No service spec for ${target}`);
  const version = action.type === "rollback" ? action.toVersion : action.version;
  if (!version) throw new NexusError("INVALID", "A rollback needs toVersion");
  const artifact = spec.artifacts.find((a) => a.version === version)?.artifact;
  if (!artifact) throw new NexusError("INVALID", `${target} ${version} has no artifact`);
  const check: HealthCheck =
    req.healthChecks.find((h) => h.service === target)?.checks[0] ??
    DEFAULT_HEALTH_CHECK("/healthz");
  const current = (nodeId: string) =>
    spec.current.find((c) => c.nodeId === nodeId)?.version ?? null;

  const steps: Step[] = [];
  let n = 0;
  const add = (
    kind: StepKind,
    nodeId: string,
    params: StepParams,
    dependsOn: string[],
    label: string,
    v = version,
  ): Step => {
    n += 1;
    const d = DEFAULTS[kind];
    const timeoutSec =
      kind === "health_check"
        ? (params.probes ?? 1) * ((params.intervalSec ?? 1) + (params.probeTimeoutSec ?? 1)) + 10
        : d.timeoutSec;
    const step: Step = {
      stepId: id("s", n),
      actionIndex: 0,
      phase: "forward",
      kind,
      nodeId,
      service: target,
      version: v,
      params,
      timeoutSec,
      maxAttempts: d.maxAttempts,
      dependsOn,
      idempotent: kind !== "run_suite",
      label,
    };
    steps.push(step);
    return step;
  };

  const pull = () =>
    nodes.map((node) =>
      add("pull", node, { artifact }, [], `Pull ${target} ${version} on ${nodeName(node)}.`),
    );
  const port = spec.port ?? undefined;
  const startOn = (node: string, deps: string[]) => {
    const c = current(node);
    return add(
      "start",
      node,
      { artifact, runtime: spec.runtime, ...(port ? { port } : {}) },
      deps,
      c && c !== version
        ? `Start ${target} ${version} beside ${c} on ${nodeName(node)}.`
        : `Start ${target} ${version} on ${nodeName(node)}.`,
    );
  };
  const healthOn = (node: string, deps: string[]) =>
    add(
      "health_check",
      node,
      {
        path: check.path,
        expectStatus: check.expectStatus,
        probes: check.probes,
        intervalSec: check.intervalSec,
        probeTimeoutSec: check.timeoutSec,
      },
      deps,
      `Check the health of ${target} ${version} on ${nodeName(node)}.`,
    );
  const switchOn = (node: string, deps: string[]) => {
    const c = current(node);
    return add(
      "switch_traffic",
      node,
      { toVersion: version, ...(c ? { fromVersion: c } : {}), ...(port ? { port } : {}) },
      deps,
      c
        ? `Switch ${nodeName(node)}'s ${target} traffic from ${c} to ${version}.`
        : `Send ${nodeName(node)}'s ${target} traffic to ${version}.`,
    );
  };
  const stopOld = (switches: Step[]) => {
    for (const node of nodes) {
      const c = current(node);
      if (c === null || c === version) continue;
      add(
        "stop",
        node,
        { stopVersion: c },
        switches.map((s) => s.stepId),
        `Stop ${target} ${c} on ${nodeName(node)}.`,
        c,
      );
    }
  };

  if (action.type === "run_suite") {
    const first = nodes[0] as string;
    const p = add(
      "pull",
      first,
      { artifact },
      [],
      `Pull ${target} ${version} on ${nodeName(first)}.`,
    );
    add(
      "run_suite",
      first,
      { artifact, runtime: spec.runtime, args: [] },
      [p.stepId],
      `Run ${target} ${version} on ${nodeName(first)}.`,
    );
    return steps;
  }

  const pulls = pull().map((s) => s.stepId);
  const switches: Step[] = [];
  if (action.type === "deploy" && action.strategy === "blue_green") {
    const starts = nodes.map((node) => startOn(node, pulls));
    const checks = nodes.map((node, i) => healthOn(node, [(starts[i] as Step).stepId]));
    for (const node of nodes)
      switches.push(
        switchOn(
          node,
          checks.map((c) => c.stepId),
        ),
      );
  } else if (action.type === "deploy") {
    const [first, ...rest] = nodes as [string, ...string[]];
    const s = startOn(first, pulls);
    const h = healthOn(first, [s.stepId]);
    const firstSwitch = switchOn(first, [h.stepId]);
    switches.push(firstSwitch);
    for (const node of rest) {
      const st = startOn(node, [firstSwitch.stepId]);
      const hc = healthOn(node, [st.stepId]);
      switches.push(switchOn(node, [hc.stepId]));
    }
  } else {
    for (const node of nodes) {
      const st = startOn(node, pulls);
      const hc = healthOn(node, [st.stepId]);
      switches.push(switchOn(node, [hc.stepId]));
    }
  }
  stopOld(switches);

  // Compensations (D17): start → stop the new version; switch → switch back (none when C is null).
  const forward = [...steps];
  for (const s of forward) {
    const num = Number(s.stepId.slice(1));
    const c = current(s.nodeId);
    if (s.kind === "start") {
      steps.push({
        ...s,
        stepId: id("c", num),
        phase: "compensate",
        compensates: s.stepId,
        kind: "stop",
        params: { stopVersion: version },
        timeoutSec: DEFAULTS.stop.timeoutSec,
        maxAttempts: DEFAULTS.stop.maxAttempts,
        dependsOn: [],
        idempotent: true,
        label: `Stop ${target} ${version} on ${nodeName(s.nodeId)}.`,
      });
    } else if (s.kind === "switch_traffic" && c !== null && c !== version) {
      steps.push({
        ...s,
        stepId: id("c", num),
        phase: "compensate",
        compensates: s.stepId,
        params: { toVersion: c, fromVersion: version, ...(port ? { port } : {}) },
        dependsOn: [],
        label: `Switch ${nodeName(s.nodeId)}'s ${target} traffic back to ${c}.`,
        version: c,
      });
    }
  }
  return steps;
}

export type { ServiceSpec };
