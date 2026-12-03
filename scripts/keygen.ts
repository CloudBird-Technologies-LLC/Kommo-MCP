// Generates an API key and its SHA-256 hash (the only thing stored in tenants.json).
// Usage: npm run keygen -- <label> [partner]
import { randomBytes } from "node:crypto";
import { sha256 } from "../src/tenants/store.js";

const label = process.argv[2] ?? "n8n";
const partner = process.argv[3] === "partner";
const key = `kmcp_${randomBytes(32).toString("base64url")}`;
console.log(`\nAPI key (store it in n8n / Claude Code; it is not shown again):\n  ${key}\n`);
if (partner) {
  console.log(`For tenants.json → "partners":\n  { "label": "${label}", "sha256": "${sha256(key)}", "toolsets": ["read"], "tenants": ["*"] }\n`);
} else {
  console.log(`For tenants.json → tenants[].apiKeys:\n  { "label": "${label}", "sha256": "${sha256(key)}", "toolsets": ["read", "write", "messaging", "bots"] }\n`);
}
