// READ-ONLY test against a real Kommo account.
// Usage: $env:KOMMO_SUBDOMAIN="…"; $env:KOMMO_TOKEN="…"; npm run smoke      (or: npm run smoke -- <stored account id>)
import { loadConfig } from "../src/config.js";
import { setLogLevel } from "../src/logger.js";
import { RuntimeRegistry } from "../src/services/runtime.js";
import { TOOLSETS } from "../src/tenants/schema.js";
import { scriptAccount } from "./account.js";
import type { KChatTemplate, KLead } from "../src/kommo/types.js";

const config = loadConfig();
setLogLevel("warn");
const tenant = scriptAccount(config, process.argv[2]);
if (!tenant) {
  console.error("No account: set KOMMO_SUBDOMAIN and KOMMO_TOKEN, or pass a stored account id.");
  process.exit(1);
}
const ctx = new RuntimeRegistry(config).context(tenant, { label: "smoke", toolsets: [...TOOLSETS] });
const rt = ctx.runtime;

const t0 = Date.now();
const s = await rt.schema.get(true);
console.log(`\n== Schema (${Date.now() - t0} ms)`);
for (const p of s.pipelines) {
  console.log(`  Pipeline ${p.id} "${p.name}"${p.is_main ? " (main)" : ""}${p.is_archive ? " [archived]" : ""}: ` +
    (p._embedded?.statuses ?? []).map((st) => `${st.name}#${st.id}${st.type === 1 ? "(incoming)" : ""}`).join(" | "));
}
console.log(`  Lead fields (${s.leadFields.length}):`, s.leadFields.map((f) => `${f.name}[${f.type}]`).join(", "));
console.log(`  Contact fields (${s.contactFields.length}):`, s.contactFields.map((f) => `${f.name}[${f.type}${f.code ? ":" + f.code : ""}]`).join(", "));
console.log(`  Users: ${s.users.length} · Bots: ${s.bots.length} · Tags: ${s.leadTags.length}`);
console.log(`  Bots:`, s.bots.map((b) => `${b.id} "${b.name}"${b.settings?.active === false ? " (inactive)" : ""}`).join(", ") || "-");

const tpls = await rt.kommo.get<{ _embedded?: { chat_templates?: KChatTemplate[] } }>("/api/v4/chats/templates", { limit: 50 });
const list = tpls?._embedded?.chat_templates ?? [];
console.log(`\n== Templates visible to this token: ${list.length}`);
for (const t of list) console.log(`  ${t.id} "${t.name}" type=${t.type} editable=${t.is_editable} buttons=${t.buttons?.length ?? 0}`);

const leads = await rt.kommo.get<{ _embedded?: { leads?: KLead[] } }>("/api/v4/leads", { limit: 3, "order[updated_at]": "desc" });
const first = leads?._embedded?.leads?.[0];
console.log(`\n== Recent leads: ${leads?._embedded?.leads?.length ?? 0}`);
if (first) {
  const c = await rt.leads.getLeadContext(first.id);
  console.log(`  get_lead_context(${first.id}): pipeline="${c.lead.pipeline.name}" stage="${c.lead.stage.name}" ` +
    `fields=${Object.keys(c.lead.fields).length} tags=${c.lead.tags.length} contact=${c.contact ? "yes" : "no"}`);
  const dry = await rt.leads.moveLead({ lead_id: first.id, stage: c.lead.stage.name! }, { actor: "smoke", dryRun: true });
  console.log(`  move_lead (same stage, dry_run): ${dry.status}`);
  const ev = await rt.kommo.get<{ _embedded?: { events?: unknown[] } }>("/api/v4/events", {
    "filter[type]": "outgoing_chat_message", "filter[entity]": "lead", "filter[entity_id]": first.id, limit: 5,
  });
  console.log(`  outgoing_chat_message events for the lead: ${ev?._embedded?.events?.length ?? 0}`);
}
console.log(`\nTotal: ${Date.now() - t0} ms`);
