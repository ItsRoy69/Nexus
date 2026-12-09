// Validates demo/services/catalog.json against the CatalogEntry JSON Schema with Ajv, as a second
// check beside nexus-pack's own (run: node demo/services/validate-catalog.mjs).
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import Ajv2020 from "ajv/dist/2020.js";

const here = dirname(fileURLToPath(import.meta.url));
const schema = JSON.parse(
  readFileSync(join(here, "../../packages/contracts/schemas/CatalogEntry.schema.json"), "utf8"),
);
const catalog = JSON.parse(readFileSync(join(here, "catalog.json"), "utf8"));
const ajv = new Ajv2020({ allErrors: true, strict: false });
const validate = ajv.compile(schema);
let failed = false;
if (!Array.isArray(catalog) || catalog.length === 0) {
  console.error("catalog.json must be a non-empty array of CatalogEntry");
  process.exit(1);
}
for (const entry of catalog) {
  if (!validate(entry)) {
    failed = true;
    console.error(`${entry?.name ?? "?"}: ${ajv.errorsText(validate.errors)}`);
  }
}
if (failed) process.exit(1);
console.log(`catalog.json: ${catalog.length} entries match CatalogEntry`);
