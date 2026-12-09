// RFC 8785 JSON Canonicalization Scheme. Use this for every hash and signature; never
// JSON.stringify (agent.md rule 5). Pure: no Node APIs, so the Forge UI can import it too.

export class CanonicalJsonError extends Error {
  override name = "CanonicalJsonError";
}

/**
 * Serialises a JSON value canonically: object keys sorted by UTF-16 code units, no whitespace,
 * ECMAScript number and string serialisation. Rejects anything JSON can't represent exactly
 * (undefined inside arrays, functions, symbols, bigints, non-finite numbers, Dates and other
 * non-plain objects), so two parties can never hash different documents to the same text.
 */
export function canonicalize(value: unknown): string {
  return write(value, "$");
}

function write(value: unknown, path: string): string {
  if (value === null) return "null";
  switch (typeof value) {
    case "boolean":
      return value ? "true" : "false";
    case "number":
      if (!Number.isFinite(value)) throw new CanonicalJsonError(`${path}: non-finite number`);
      // ECMAScript Number::toString, which RFC 8785 adopts; -0 becomes "0".
      return Object.is(value, -0) ? "0" : String(value);
    case "string":
      return JSON.stringify(value);
    case "object": {
      if (Array.isArray(value)) {
        return `[${value
          .map((item, i) => {
            if (item === undefined) throw new CanonicalJsonError(`${path}[${i}]: undefined`);
            return write(item, `${path}[${i}]`);
          })
          .join(",")}]`;
      }
      const proto = Object.getPrototypeOf(value);
      if (proto !== Object.prototype && proto !== null) {
        throw new CanonicalJsonError(`${path}: not a plain object`);
      }
      const record = value as Record<string, unknown>;
      // Default sort compares UTF-16 code units, which is what RFC 8785 requires.
      const keys = Object.keys(record)
        .filter((k) => record[k] !== undefined)
        .sort();
      return `{${keys.map((k) => `${JSON.stringify(k)}:${write(record[k], `${path}.${k}`)}`).join(",")}}`;
    }
    default:
      throw new CanonicalJsonError(`${path}: ${typeof value} is not JSON`);
  }
}

/** True when every number in the value is a safe integer: the rule for fleet-hashed objects (D27). */
export function isIntegerOnly(value: unknown): boolean {
  if (typeof value === "number") return Number.isSafeInteger(value);
  if (Array.isArray(value)) return value.every(isIntegerOnly);
  if (value && typeof value === "object") return Object.values(value).every(isIntegerOnly);
  return true;
}
