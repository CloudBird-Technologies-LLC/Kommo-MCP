/**
 * Prints tenants.json as one TENANTS_JSON=<base64> line, ready to paste into a Docker panel's
 * environment editor (Easypanel, Coolify…). The file holds key hashes and ${VAR} references,
 * not the Kommo tokens themselves: set those as their own variables (KOMMO_TOKEN_…).
 *
 *   npm run tenants:env               (reads ./tenants.json)
 *   npm run tenants:env -- path.json
 */
import { readFileSync } from "node:fs";
import { TenantStore } from "../src/tenants/store.js";

const path = process.argv[2] ?? "./tenants.json";
const text = readFileSync(path, "utf8");
const json = JSON.stringify(JSON.parse(text));

// Validate the schema (tokens are not resolved here, so ${VAR} references need not exist yet)
const vars = new Set([...json.matchAll(/\$\{([A-Z0-9_]+)\}/gi)].map((m) => m[1]!));
const env = { ...process.env };
for (const v of vars) env[v] ??= "placeholder";
const saved = process.env;
process.env = env;
TenantStore.fromJson(json, path);
process.env = saved;

console.log(`TENANTS_JSON=${Buffer.from(json).toString("base64")}`);
if (vars.size) console.error(`\nAlso set these variables in the panel: ${[...vars].join(", ")}`);
