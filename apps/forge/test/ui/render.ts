// Renders a component with the real @forge/react reconciler and reads the ForgeDoc it sends over
// the fake bridge (test/ui/setup.ts). Handlers in the doc are the component's own functions.
import ForgeReconciler from "@forge/react";
import { act, type ReactElement } from "react";
import type { Scheduler } from "../../src/frontend/env";

export interface ForgeNode {
  type: string;
  key: string;
  props: Record<string, unknown>;
  children: ForgeNode[];
}

interface BridgeState {
  calls: Array<{ cmd: string; data: unknown }>;
  answer: ((cmd: string, data: unknown) => unknown) | null;
}

export const bridge = (globalThis as unknown as { __fakeBridge: BridgeState }).__fakeBridge;

/** Renders into a new root and returns it; the root object is updated in place on every commit. */
export async function render(element: ReactElement): Promise<ForgeNode> {
  const before = bridge.calls.length;
  await act(async () => {
    ForgeReconciler.render(element);
  });
  const first = bridge.calls.slice(before).find((c) => c.cmd === "reconcile");
  if (!first) throw new Error("nothing was rendered");
  return (first.data as { forgeDoc: ForgeNode }).forgeDoc;
}

/**
 * Lets pending promises (fake client calls) settle and React commit. Each round waits for a
 * macrotask, which drains every queued microtask; a few rounds cover effects that start new work.
 */
export async function settle(): Promise<void> {
  for (let i = 0; i < 3; i += 1) {
    await act(async () => {
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
    });
  }
}

export function textOf(node: ForgeNode): string {
  if (node.type === "String") return String(node.props.text ?? "");
  return node.children.map(textOf).join("");
}

export function findAll(node: ForgeNode, test: (n: ForgeNode) => boolean): ForgeNode[] {
  const out: ForgeNode[] = [];
  const walk = (n: ForgeNode) => {
    if (test(n)) out.push(n);
    for (const c of n.children) walk(c);
  };
  walk(node);
  return out;
}

export const byType = (root: ForgeNode, type: string) => findAll(root, (n) => n.type === type);

export function buttons(root: ForgeNode): ForgeNode[] {
  return findAll(root, (n) => n.type === "Button" || n.type === "LoadingButton");
}

export function button(root: ForgeNode, label: string): ForgeNode | undefined {
  return buttons(root).find((b) => textOf(b) === label);
}

export function buttonLabels(root: ForgeNode): string[] {
  return buttons(root).map(textOf);
}

export async function click(node: ForgeNode | undefined): Promise<void> {
  if (!node) throw new Error("no such element");
  const onClick = node.props.onClick;
  if (typeof onClick !== "function") throw new Error(`${node.type} has no onClick`);
  await act(async () => {
    await onClick();
  });
  await settle();
}

/** Types into a Textfield or TextArea (UI Kit sends a serialised event with target.value). */
export async function type(node: ForgeNode | undefined, value: string): Promise<void> {
  if (!node) throw new Error("no such field");
  const onChange = node.props.onChange;
  if (typeof onChange !== "function") throw new Error(`${node.type} has no onChange`);
  await act(async () => {
    onChange({ target: { value } });
  });
}

/** A scheduler the test advances by hand. */
export function manualScheduler(start = Date.parse("2026-12-08T10:02:00Z")) {
  let now = start;
  let nextId = 1;
  const timers = new Map<number, { at: number; callback: () => void }>();
  const scheduler: Scheduler = {
    now: () => now,
    setTimeout: (callback, ms) => {
      const id = nextId++;
      timers.set(id, { at: now + ms, callback });
      return id;
    },
    clearTimeout: (handle) => {
      timers.delete(handle as number);
    },
  };
  return {
    scheduler,
    pending: () => [...timers.values()].map((t) => t.at - now).sort((a, b) => a - b),
    /** Moves time forward and fires every timer that is due. */
    async advance(ms: number) {
      now += ms;
      for (const [id, t] of [...timers.entries()].sort((a, b) => a[1].at - b[1].at)) {
        if (t.at <= now) {
          timers.delete(id);
          await act(async () => {
            t.callback();
          });
          await settle();
        }
      }
    },
  };
}

/** Finds an element by the id it was given (the reconciler prefixes ids with the app's own). */
export function byId(root: ForgeNode, id: string): ForgeNode | undefined {
  return findAll(root, (n) => {
    const own = n.props.id ?? n.props.inputId;
    return typeof own === "string" && (own === id || own.endsWith(`-${id}`));
  })[0];
}

/** Calls an element's onChange with the given arguments, as the host does for that component. */
export async function change(node: ForgeNode | undefined, ...args: unknown[]): Promise<void> {
  if (!node) throw new Error("no such element");
  const onChange = node.props.onChange;
  if (typeof onChange !== "function") throw new Error(`${node.type} has no onChange`);
  await act(async () => {
    onChange(...args);
  });
  await settle();
}
