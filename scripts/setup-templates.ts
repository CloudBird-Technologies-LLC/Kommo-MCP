// Creates the chat templates the MCP will use in an account (with THAT account's token).
// The agent can do the same from chat with the create_message_template + link_message_bot tools.
// Kommo only lets the API edit templates created with the same token, so they must be created this way.
// By default it creates ONE template (kind "any"): the MCP adds or removes buttons on every send.
// Create more only if you want to serve several leads in parallel (one salesbot per template).
// Usage: $env:KOMMO_SUBDOMAIN="…"; $env:KOMMO_TOKEN="…"; npm run setup:templates -- [count=1]
//    or: npm run setup:templates -- <stored account id> [count=1]
import { loadConfig } from "../src/config.js";
import { setLogLevel } from "../src/logger.js";
import { markedTemplateName } from "../src/services/messaging.js";
import { RuntimeRegistry } from "../src/services/runtime.js";
import { scriptAccount } from "./account.js";

const args = process.argv.slice(2);
// A first argument that is not a number is a stored account id
const storedId = args[0] !== undefined && !/^\d+$/.test(args[0]) ? args.shift() : undefined;
const n = Number(args[0] ?? "1");
setLogLevel("warn");
const tenant = scriptAccount(loadConfig(), storedId);
if (!tenant || !Number.isInteger(n) || n < 1 || n > 10) {
  console.error("Usage: set KOMMO_SUBDOMAIN + KOMMO_TOKEN, then setup-templates [count 1-10]  (or: setup-templates <stored account id> [count])");
  process.exit(1);
}
const kommo = new RuntimeRegistry(loadConfig()).forTenant(tenant).kommo;

const res = await kommo.post<{ _embedded: { chat_templates: Array<{ id: number; name: string }> } }>(
  "/api/v4/chats/templates",
  Array.from({ length: n }, (_, i) => ({
    name: markedTemplateName(`MCP Message ${i + 1}`),
    content: "Template managed by the MCP (do not edit by hand)",
    is_editable: true,
    type: "amocrm",
  })),
);
const created = res!._embedded.chat_templates;
console.log("\nTemplates created:");
for (const t of created) console.log(`  ${t.id}  ${t.name}`);
console.log(`
Next step in Kommo (once per template):
  1. Create a Salesbot whose only step is "Send message" → that template.
  2. Note the bot ID (GET /api/v4/bots or data-id in the bot list).
  3. Add to tenants.json → messaging.slots:`);
console.log(JSON.stringify(created.map((t) => ({ templateId: t.id, botId: "<BOT_ID>", kind: "any" })), null, 2));
