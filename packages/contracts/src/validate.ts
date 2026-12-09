// Runtime validation against the contract schemas, compiled once per schema.
import type { Static, TSchema } from "@sinclair/typebox";
import { type TypeCheck, TypeCompiler } from "@sinclair/typebox/compiler";
import { NexusError } from "./errors.js";

const cache = new WeakMap<TSchema, TypeCheck<TSchema>>();

function compiled<T extends TSchema>(schema: T): TypeCheck<T> {
  let check = cache.get(schema);
  if (!check) {
    check = TypeCompiler.Compile(schema);
    cache.set(schema, check);
  }
  return check as TypeCheck<T>;
}

export function check<T extends TSchema>(schema: T, value: unknown): value is Static<T> {
  return compiled(schema).Check(value);
}

export function errors(schema: TSchema, value: unknown, max = 5): string[] {
  const out: string[] = [];
  for (const e of compiled(schema).Errors(value)) {
    out.push(`${e.path || "/"}: ${e.message}`);
    if (out.length >= max) break;
  }
  return out;
}

/** Returns the value typed, or throws NexusError INVALID naming the first problems. */
export function parse<T extends TSchema>(schema: T, value: unknown, what = "value"): Static<T> {
  if (check(schema, value)) return value;
  throw new NexusError("INVALID", `${what} does not match its contract`, {
    details: { problems: errors(schema, value), schema: schema.title ?? "anonymous" },
  });
}
