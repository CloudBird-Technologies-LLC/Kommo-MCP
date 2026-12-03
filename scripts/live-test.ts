// REAL write + send test on a test lead. Restores the template and the stage at the end.
// Usage: npx tsx --env-file=.env scripts/live-test.ts <tenantId> <leadId>
import { loadConfig } from "../src/config.js";
import { setLogLevel } from "../src/logger.js";
import { runTool } from "../src/mcp/server.js";
import { ALL_TOOLS } from "../src/mcp/tools.js";
import { RuntimeRegistry } from "../src/services/runtime.js";
import { TOOLSETS } from "../src/tenants/schema.js";
import { TenantStore } from "../src/tenants/store.js";
import type { KChatTemplate } from "../src/kommo/types.js";

const [tenantId, leadArg] = process.argv.slice(2);
const leadId = Number(leadArg);
const config = loadConfig();
setLogLevel("warn");
const store = TenantStore.fromConfig(config);
const tenant = store.get(tenantId!)!;
const ctx = new RuntimeRegistry(config).context(tenant, { label: "live-test", toolsets: [...TOOLSETS] });

async function call(name: string, args: Record<string, unknown>) {
  const tool = ALL_TOOLS.find((t) => t.name === name)!;
  const t0 = Date.now();
  const r = await runTool(tool, ctx, args);
  const text = (r.content[0] as { text: string }).text;
  console.log(`\n▶ ${name} ${JSON.stringify(args)}  (${Date.now() - t0} ms)\n${text.length > 900 ? text.slice(0, 900) + "…" : text}`);
  return r;
}

const slot = tenant.messaging!.slots[0]!;
const original = await ctx.runtime.kommo.get<KChatTemplate>(`/api/v4/chats/templates/${slot.templateId}`);
console.log(`Original template saved: "${original?.content?.slice(0, 80)}" buttons=${original?.buttons?.length ?? 0}`);
const ctxBefore = await ctx.runtime.leads.getLeadContext(leadId);
const originalStage = ctxBefore.lead.stage.name!;

try {
  // Validations that MUST fail without touching anything
  await call("move_lead", { lead_id: leadId, stage: "Negociacion " });
  await call("move_lead", { lead_id: leadId, stage: "Logrado con éxito" });
  await call("update_lead_fields", { lead_id: leadId, fields: { utm_source: "x" } });
  await call("update_lead_fields", { lead_id: leadId, fields: { "Fecha de Reserva": "05/12/2026" } });

  // Real writes
  await call("update_lead_fields", { lead_id: leadId, fields: { pais: "México", "Fecha de Reserva": "2026-12-10T16:30" }, overwrite: true });
  await call("update_lead_fields", { lead_id: leadId, fields: { pais: "Perú" } }); // must return CONFLICT
  await call("move_lead", { lead_id: leadId, stage: "negociación", expected_stage: originalStage });
  await call("update_lead_tags", { lead_id: leadId, add: [ (await ctx.runtime.schema.get()).leadTags[0]!.name ] });
  await call("add_lead_note", { lead_id: leadId, text: "Test note from the MCP server ✅" });

  // Real send: 2 messages in order, the second one with buttons
  await call("send_message", {
    lead_id: leadId,
    messages: [
      { text: "Hi 👋 this is a test message from the MCP server.\nSecond line with an emoji 🚀" },
      { text: "Did the test work for you?", buttons: [{ type: "inline", text: "Yes ✅" }, { type: "inline", text: "No ❌" }] },
    ],
  });

  await call("get_lead_context", { lead_id: leadId });
} finally {
  // Restore the stage and the template
  await ctx.runtime.leads.moveLead({ lead_id: leadId, stage: originalStage }, { actor: "live-test" }).catch((e) => console.log("restore stage:", e.message));
  if (original) {
    await ctx.runtime.kommo.patch("/api/v4/chats/templates", [{ id: original.id, content: original.content, buttons: original.buttons ?? [] }]);
    console.log("\nTemplate and stage restored.");
  }
}
