// Writes schemas/<Name>.schema.json (JSON Schema 2020-12) for every published contract type.
// `--check` fails when a file is missing, stale or extra.
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { PUBLISHED } from "../src/registry.js";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const dir = join(root, "schemas");
const check = process.argv.includes("--check");

const expected = new Map<string, string>();
for (const [name, schema] of Object.entries(PUBLISHED)) {
  const doc = {
    $schema: "https://json-schema.org/draft/2020-12/schema",
    $id: `https://schemas.nexus.dev/v1/${name}.schema.json`,
    ...JSON.parse(JSON.stringify(schema)),
  };
  expected.set(`${name}.schema.json`, `${JSON.stringify(doc, null, 2)}\n`);
}

mkdirSync(dir, { recursive: true });
const present = new Set(readdirSync(dir).filter((f) => f.endsWith(".schema.json")));
const drift: string[] = [];
for (const [file, text] of expected) {
  const cur = present.has(file) ? readFileSync(join(dir, file), "utf8") : null;
  if (cur !== text) {
    drift.push(file);
    if (!check) writeFileSync(join(dir, file), text);
  }
  present.delete(file);
}
for (const extra of present) drift.push(`${extra} (not published any more)`);

if (check) {
  if (drift.length > 0) {
    console.error(`schemas out of date: ${drift.join(", ")}. Run \`npm run contracts:gen\``);
    process.exit(1);
  }
  console.log(`schemas up to date (${expected.size})`);
} else {
  console.log(`wrote ${drift.length} of ${expected.size} schemas`);
}
