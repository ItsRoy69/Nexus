// Generates go/types_gen.go from the published JSON Schemas (design.md: Go structs generated
// from the schemas). Run `npm run gen`; `npm run gen:check` fails when the file drifts.
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { GO_TYPES, PUBLISHED } from "../src/registry.js";

interface Schema {
  title?: string;
  description?: string;
  type?: string;
  const?: unknown;
  properties?: Record<string, Schema>;
  required?: string[];
  items?: Schema;
  anyOf?: Schema[];
  patternProperties?: Record<string, Schema>;
}

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const outFile = join(root, "go", "types_gen.go");

const decls = new Map<string, string>();
const fingerprints = new Map<string, string>();
let usesJson = false;

const cap = (s: string) => (s ? s[0]!.toUpperCase() + s.slice(1) : s);

/** JSON property name → exported Go identifier, with Go initialisms. */
function goName(json: string): string {
  let n = json
    .split(/[_.\-\s]+/)
    .filter(Boolean)
    .map(cap)
    .join("");
  for (const [re, to] of [
    [/Id(?=[A-Z]|$)/g, "ID"],
    [/Ids(?=[A-Z]|$)/g, "IDs"],
    [/Url(?=[A-Z]|$)/g, "URL"],
    [/Api(?=[A-Z]|$)/g, "API"],
    [/Pem(?=[A-Z]|$)/g, "PEM"],
    [/Cpu(?=[A-Z]|$)/g, "CPU"],
    [/Sha256(?=[A-Z]|$)/g, "SHA256"],
  ] as const) {
    n = n.replace(re, to);
  }
  return n;
}

/** Enum value → constant suffix: "input-required" → InputRequired, "HEALTH_CHECK_FAILED" → HealthCheckFailed. */
const constName = (v: string) =>
  v
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean)
    .map(cap)
    .join("");

function fingerprint(s: unknown): string {
  return JSON.stringify(s, (_k, v) => (typeof v === "symbol" ? undefined : v));
}

function claim(name: string, s: unknown): boolean {
  const fp = fingerprint(s);
  const seen = fingerprints.get(name);
  if (seen !== undefined) {
    if (seen !== fp) throw new Error(`two different schemas share the title ${name}`);
    return false;
  }
  fingerprints.set(name, fp);
  return true;
}

const isNilable = (t: string) =>
  t.startsWith("[]") ||
  t.startsWith("map[") ||
  t === "any" ||
  t === "json.RawMessage" ||
  t.startsWith("*");
const ptr = (t: string) => (isNilable(t) ? t : `*${t}`);

function goType(s: Schema, hint: string): string {
  if (s.anyOf) {
    const nonNull = s.anyOf.filter((x) => x.type !== "null");
    const nullable = nonNull.length !== s.anyOf.length;
    if (nonNull.length > 0 && nonNull.every((x) => x.const !== undefined)) {
      if (s.title) {
        emitEnum(
          s.title,
          s,
          nonNull.map((x) => String(x.const)),
        );
        return nullable ? `*${s.title}` : s.title;
      }
      return nullable ? "*string" : "string";
    }
    if (nonNull.length === 1) {
      const inner = goType(nonNull[0]!, hint);
      return nullable ? ptr(inner) : inner;
    }
    if (nonNull.every((x) => x.type === "object" && x.properties)) {
      const name = s.title ?? hint;
      emitFlattened(name, s, nonNull);
      return nullable ? `*${name}` : name;
    }
    usesJson = true;
    return "json.RawMessage";
  }
  if (s.const !== undefined) return "string";
  switch (s.type) {
    case "string":
      return "string";
    case "integer":
      return "int64";
    case "number":
      return "float64";
    case "boolean":
      return "bool";
    case "null":
      return "any";
    case "array":
      return `[]${goType(s.items ?? {}, hint.replace(/s$/, ""))}`;
    case "object": {
      if (s.properties) {
        const name = s.title ?? hint;
        emitStruct(name, s);
        return name;
      }
      if (s.patternProperties) {
        const v = Object.values(s.patternProperties)[0] ?? {};
        return `map[string]${goType(v, `${hint}Value`)}`;
      }
      return "map[string]any";
    }
    default:
      return "any";
  }
}

function optionalType(t: string): string {
  if (t === "int64" || t === "float64" || t === "bool") return `*${t}`;
  if (decls.has(t) && decls.get(t)!.includes("struct {")) return `*${t}`;
  return t;
}

type Cells = [string, string, string];

function field(name: string, prop: string, s: Schema, required: boolean): Cells {
  let t = goType(s, name + goName(prop));
  let tag = prop;
  if (!required) {
    t = optionalType(t);
    tag += ",omitempty";
  }
  return [goName(prop), t, `\`json:"${tag}"\``];
}

/** Lays out struct fields the way gofmt does: tab indent, space-aligned columns. */
function align(rows: Cells[]): string {
  const w0 = Math.max(...rows.map((r) => r[0].length));
  const w1 = Math.max(...rows.map((r) => r[1].length));
  return rows.map(([n, t, tag]) => `\t${n.padEnd(w0)} ${t.padEnd(w1)} ${tag}`).join("\n");
}

function emitStruct(name: string, s: Schema): void {
  if (!claim(name, s)) return;
  decls.set(name, "struct {"); // reserve, so recursive references resolve
  const req = new Set(s.required ?? []);
  const fields = Object.entries(s.properties ?? {}).map(([p, ps]) =>
    field(name, p, ps, req.has(p)),
  );
  const doc = s.description ? `// ${name}: ${s.description}\n` : "";
  decls.set(name, `${doc}type ${name} struct {\n${align(fields)}\n}`);
}

/** A union of objects (Action, PlannerResult) becomes one struct with every variant's fields. */
function emitFlattened(name: string, whole: Schema, variants: Schema[]): void {
  if (!claim(name, whole)) return;
  decls.set(name, "struct {");
  const merged = new Map<string, { schema: Schema; inAll: boolean }>();
  for (const v of variants) {
    for (const [p, ps] of Object.entries(v.properties ?? {})) {
      const req = (v.required ?? []).includes(p);
      const prev = merged.get(p);
      if (!prev)
        merged.set(p, { schema: ps.const !== undefined ? { type: "string" } : ps, inAll: req });
      else prev.inAll = prev.inAll && req;
    }
  }
  for (const [p, m] of merged) {
    if (!variants.every((v) => Object.hasOwn(v.properties ?? {}, p))) m.inAll = false;
  }
  const fields = [...merged].map(([p, m]) => field(name, p, m.schema, m.inAll));
  decls.set(
    name,
    `// ${name} is a union; fields that only some variants use are omitted when empty.\ntype ${name} struct {\n${align(fields)}\n}`,
  );
}

function emitEnum(name: string, whole: Schema, values: string[]): void {
  if (!claim(name, whole)) return;
  const w = Math.max(...values.map((v) => name.length + constName(v).length));
  const consts = values.map(
    (v) => `\t${(name + constName(v)).padEnd(w)} ${name} = ${JSON.stringify(v)}`,
  );
  decls.set(name, `type ${name} string\n\nconst (\n${consts.join("\n")}\n)`);
}

for (const n of GO_TYPES) {
  const s = PUBLISHED[n];
  if (!s) throw new Error(`GO_TYPES names unknown schema ${n}`);
  goType(s as Schema, n);
}

const body = [...decls.keys()]
  .sort()
  .map((k) => decls.get(k))
  .join("\n\n");
const out = `// Code generated by packages/contracts/scripts/gen-go.ts from the TypeBox contracts. DO NOT EDIT.

package contracts
${usesJson ? '\nimport "encoding/json"\n' : ""}
${body}
`;

if (process.argv.includes("--check")) {
  let current = "";
  try {
    current = readFileSync(outFile, "utf8");
  } catch {
    // missing file is drift
  }
  if (current !== out) {
    console.error("go/types_gen.go is out of date: run `npm run contracts:gen`");
    process.exit(1);
  }
  console.log("go/types_gen.go is up to date");
} else {
  writeFileSync(outFile, out);
  console.log(`wrote ${outFile} (${decls.size} types)`);
}
