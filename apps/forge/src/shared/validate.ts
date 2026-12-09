// Response checks against the contracts' schemas.
//
// Forge functions run on Node and use the contracts' full `check` (compiled TypeBox). The UI runs in
// Forge's sandboxed iframe, whose content security policy may refuse code generation, so it uses
// `shallowCheck`: an interpretive check of the top-level required keys read from the same schema
// objects. Either way a response that doesn't match its contract becomes a clear error instead of a
// broken screen.

/** The part of a JSON Schema these checks read; every TypeBox schema satisfies it. */
export interface SchemaLike {
  type?: unknown;
  required?: unknown;
  properties?: unknown;
  title?: unknown;
}

export type ResponseValidator = (schema: SchemaLike, value: unknown) => boolean;

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

/** Object schemas: an object with every required key present. Arrays: an array. Else: true. */
export const shallowCheck: ResponseValidator = (schema, value) => {
  if (schema.type === "object") {
    if (!isRecord(value)) return false;
    const required = Array.isArray(schema.required) ? (schema.required as unknown[]) : [];
    return required.every((key) => typeof key === "string" && key in value);
  }
  if (schema.type === "array") return Array.isArray(value);
  return true;
};

/** Wraps a full validator so that a runtime that refuses code generation falls back to shallow. */
export function withShallowFallback(full: ResponseValidator): ResponseValidator {
  return (schema, value) => {
    try {
      return full(schema, value);
    } catch {
      return shallowCheck(schema, value);
    }
  };
}
