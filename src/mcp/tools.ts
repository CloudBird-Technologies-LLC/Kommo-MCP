import { z } from "zod";
import type { ToolAnnotations } from "@modelcontextprotocol/sdk/types.js";
import { ToolError } from "../errors.js";
import type { RequestContext } from "../services/runtime.js";
import type { Toolset } from "../tenants/schema.js";
import { PERIODS } from "../services/reports.js";

/** Transport-independent tool definition: used by the MCP server and the REST API. */
export interface ToolDef<S extends z.ZodRawShape = z.ZodRawShape> {
  name: string;
  title: string;
  description: string;
  toolset: Toolset;
  /**
   * lead: acts on one specific lead (allowed in lead-bound sessions).
   * meta: account metadata (pipelines, fields…), no personal data.
   * account: reads any lead/contact (hidden in lead-bound sessions).
   */
  scope: "lead" | "meta" | "account";
  input: S;
  annotations: ToolAnnotations;
  handler: (ctx: RequestContext, args: z.infer<z.ZodObject<S>>) => Promise<unknown>;
}

function defineTool<S extends z.ZodRawShape>(def: ToolDef<S>): ToolDef<S> {
  return def;
}

// ───────────── Esquemas reutilizables ─────────────

const id = (what: string) => z.number().int().positive().describe(`Numeric Kommo ${what} ID`);
const ref = (what: string) =>
  z.union([z.string().min(1), z.number().int().positive()]).describe(`${what}: exact name (case and accents ignored) or ID`);

const guard = {
  expected_pipeline: ref("Pipeline the lead MUST be in; otherwise nothing is done").optional(),
  expected_stage: ref("Stage the lead MUST be in; otherwise nothing is done").optional(),
};
const dryRun = z.boolean().default(false).describe("If true, validates and shows what would change, without changing anything");

const fieldValue = z.union([
  z.string(),
  z.number(),
  z.boolean(),
  z.null(),
  z.array(z.union([z.string(), z.number()])),
]);

const button = z.object({
  type: z.enum(["inline", "url"]).describe("inline = quick-reply button; url = link button"),
  text: z.string().min(1).describe("Visible button text"),
  url: z.string().optional().describe("Only for type=url"),
});

const attachmentObject = z
  .object({
    url: z.string().optional().describe("Public https URL of the file. If it is a web page, nothing is downloaded: the link goes in the text"),
    base64: z.string().optional().describe("File content in base64 (a data: URI is also accepted)"),
    data: z.unknown().optional().describe("Any source (URL, base64, data: URI or Buffer JSON); detected automatically. Lets you pass an n8n binary object as-is"),
    file: z.string().optional().describe("REST multipart/form-data only: name of the uploaded file field"),
    file_name: z.string().optional().describe("Name the client will see, e.g. 'catalog.pdf'. The extension is fixed to match the real format"),
    mime_type: z.string().optional().describe("MIME type if it cannot be detected from the bytes"),
    fileName: z.string().optional().describe("Alias of file_name (n8n binary objects)"),
    mimeType: z.string().optional().describe("Alias of mime_type (n8n binary objects)"),
    id: z.string().optional().describe("n8n binary reference (only to explain how to send it properly)"),
  })
  .passthrough();
const attachment = z.union([
  z.string().min(1).describe("A URL (https://…), a data: URI or base64; detected automatically"),
  attachmentObject,
]);

const message = z.object({
  text: z.string().min(1).describe("Message text. Supports emojis and line breaks. With an attachment, it is the caption that goes with the file."),
  buttons: z.array(button).optional().describe("Optional buttons"),
  attachment: attachment.optional().describe("Optional file (image, video, audio, PDF…): a URL, base64 or binary. The server detects which one it is"),
});

const ANN_READ: ToolAnnotations = { readOnlyHint: true, openWorldHint: true };
const ANN_WRITE: ToolAnnotations = { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true };
const ANN_OVERWRITE: ToolAnnotations = { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true };
const ANN_SEND: ToolAnnotations = { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true };

// ───────────── Tools ─────────────

export const TOOLS = [
  defineTool({
    name: "get_lead_context",
    title: "Full lead context",
    toolset: "read",
    scope: "lead",
    description:
      "Returns, in one call, the lead (state open/incoming/won/lost, pipeline, stage, owner, tags, custom fields) and its main contact (phones, emails, fields). If the contact is missing or something does not add up, it says so in warnings instead of failing. Use it before changing a lead.",
    input: { lead_id: id("lead") },
    annotations: ANN_READ,
    handler: (ctx, a) => ctx.runtime.leads.getLeadContext(a.lead_id),
  }),

  defineTool({
    name: "get_incoming_message_context",
    title: "Process incoming message webhook",
    toolset: "read",
    scope: "account",
    description:
      "For fixed automation steps (not for the agent): takes the body of Kommo's 'incoming message' webhook and returns the normalized message (kind: text, voice, picture, file…; attachment link; channel), the lead's full context, and whether it should be processed (should_process) or why not (skip_reason: not_incoming, author_not_external, not_a_lead, lead_not_found, lead_closed, talk_mismatch, empty_message). Verifies that the webhook belongs to this account and that the conversation belongs to the lead.",
    input: {
      payload: z.record(z.string(), z.unknown()).describe("Webhook body exactly as received (in n8n: $json.body)"),
      verify_talk: z.boolean().default(true).describe("Check with Kommo that the conversation (talk_id) belongs to the lead (1 extra request)"),
      skip_closed: z.boolean().default(true).describe("Do not process if the lead is Won/Lost"),
    },
    annotations: ANN_READ,
    handler: (ctx, a) => ctx.runtime.incoming.context(a.payload, { verifyTalk: a.verify_talk, skipClosed: a.skip_closed }),
  }),

  defineTool({
    name: "get_account_schema",
    title: "Account schema",
    toolset: "read",
    scope: "meta",
    description:
      "Lists the account's pipelines with their stages, custom fields (with the valid options for lists), tags, users and salesbots. Use it to know which names and values are valid before writing.",
    input: {
      section: z
        .enum(["all", "pipelines", "lead_fields", "contact_fields", "tags", "users", "bots"])
        .default("all")
        .describe("Section to return"),
      refresh: z.boolean().default(false).describe("Force a reload from Kommo (only if something changed)"),
    },
    annotations: ANN_READ,
    handler: async (ctx, a) => {
      const s = await ctx.runtime.schema.get(a.refresh);
      const fields = (list: typeof s.leadFields) =>
        list.map((f) => ({
          id: f.id,
          name: f.name,
          code: f.code ?? undefined,
          type: f.type,
          options: f.enums?.map((e) => e.value),
        }));
      const out: Record<string, unknown> = {};
      const want = (k: string) => a.section === "all" || a.section === k;
      if (want("pipelines")) {
        out.pipelines = s.pipelines.filter((p) => !p.is_archive).map((p) => ({
          id: p.id,
          name: p.name,
          is_main: p.is_main,
          stages: (p._embedded?.statuses ?? []).map((st) => ({ id: st.id, name: st.name, entry: st.type === 1 || undefined })),
        }));
      }
      if (want("lead_fields")) out.lead_fields = fields(s.leadFields);
      if (want("contact_fields")) out.contact_fields = fields(s.contactFields);
      if (want("tags")) out.tags = s.leadTags.map((t) => t.name);
      if (want("users")) out.users = s.users.filter((u) => u.rights?.is_active !== false).map((u) => ({ id: u.id, name: u.name, email: u.email }));
      if (want("bots")) out.bots = s.bots.map((b) => ({ id: b.id, name: b.name, active: b.settings?.active }));
      const policy = ctx.runtime.tenant.policy;
      out.policy = {
        writable_lead_fields: policy.writableLeadFields,
        writable_contact_fields: policy.writableContactFields,
        allowed_pipelines: policy.allowedPipelines,
        allowed_bots: policy.allowedBots,
        can_close_leads: policy.allowCloseLeads,
        can_create_tags: policy.allowCreateTags,
      };
      return out;
    },
  }),

  defineTool({
    name: "search_leads",
    title: "Search leads",
    toolset: "read",
    scope: "account",
    description:
      "Searches leads by text (name, phone, email, field values) and/or by pipeline and stage. Returns a summary; use get_lead_context for details.",
    input: {
      query: z.string().min(2).optional().describe("Text to search"),
      pipeline: ref("Pipeline").optional(),
      stage: ref("Stage (requires pipeline)").optional(),
      limit: z.number().int().min(1).max(50).default(10),
    },
    annotations: ANN_READ,
    handler: (ctx, a) => ctx.runtime.leads.searchLeads(a),
  }),

  defineTool({
    name: "find_contact",
    title: "Find contact",
    toolset: "read",
    scope: "account",
    description:
      "Finds contacts by phone, email or free text (give only one). Phone and email are verified with an exact match, not an approximate one.",
    input: {
      phone: z.string().optional().describe("Phone (spaces, dashes and prefixes are ignored)"),
      email: z.string().optional(),
      query: z.string().optional(),
      limit: z.number().int().min(1).max(25).default(5),
    },
    annotations: ANN_READ,
    handler: (ctx, a) => ctx.runtime.leads.findContacts(a),
  }),

  defineTool({
    name: "sales_report",
    title: "Sales report",
    toolset: "read",
    scope: "account",
    description:
      "Sales summary for a period in the account's time zone: leads created, won (count, revenue, average ticket, per agent, per pipeline, top sales), lost (by reason) and close rate. Weeks run Monday to Sunday.",
    input: {
      period: z.enum(PERIODS).default("this_week").describe("Period; use custom with from/to for exact dates"),
      from: z.string().optional().describe("YYYY-MM-DD (only with period=custom)"),
      to: z.string().optional().describe("YYYY-MM-DD inclusive (only with period=custom)"),
      pipeline: ref("Pipeline (default: all active ones)").optional(),
      top: z.number().int().min(1).max(20).default(5).describe("How many top sales to list"),
    },
    annotations: ANN_READ,
    handler: (ctx, a) => ctx.runtime.reports.salesReport(a),
  }),

  defineTool({
    name: "pipeline_summary",
    title: "Pipeline summary",
    toolset: "read",
    scope: "account",
    description: "Current snapshot of each pipeline: how many open leads are in each stage and their total value.",
    input: { pipeline: ref("Pipeline (default: all active ones)").optional() },
    annotations: ANN_READ,
    handler: (ctx, a) => ctx.runtime.reports.pipelineSummary(a),
  }),

  defineTool({
    name: "update_lead",
    title: "Update lead (combined action)",
    toolset: "write",
    scope: "lead",
    description:
      "Main tool to carry out the business instructions on a lead in ONE call: move the stage, change the price (sale value), update fields, add/remove tags, reassign the owner and leave a note. Give only what needs to change. Everything is validated before writing; if something is invalid nothing changes and the error explains which values are valid. " +
      "E.g. 'if the customer has doubts about X, move them to Urgent attention, add the note Personal follow-up and hand them to another agent' → { stage: 'Urgent attention', note: 'Personal follow-up', responsible: 'next' }.",
    input: {
      lead_id: id("lead"),
      stage: ref("Target stage").optional(),
      pipeline: ref("Target pipeline (only when changing pipeline; requires stage)").optional(),
      price: z.union([z.number(), z.string()]).optional().describe("Lead price / sale value (integer, no symbols)"),
      name: z.string().optional().describe("New lead name"),
      fields: z.record(z.string(), fieldValue).optional().describe("Custom fields: { 'Field name': value }"),
      tags_add: z.array(z.string()).optional().describe("Tags to add (must exist)"),
      tags_remove: z.array(z.string()).optional().describe("Tags to remove"),
      responsible: ref("New owner (name, email or ID) or 'next' to hand it to the next agent").optional(),
      note: z.string().optional().describe("Internal note for the team (not sent to the customer)"),
      overwrite: z.boolean().default(false).describe("Allow replacing price/fields that already hold a different value"),
      ...guard,
      dry_run: dryRun,
    },
    annotations: ANN_OVERWRITE,
    handler: (ctx, a) => ctx.runtime.leads.updateLead(a, { actor: ctx.actor, dryRun: a.dry_run }),
  }),

  defineTool({
    name: "move_lead",
    title: "Move lead to a stage",
    toolset: "write",
    scope: "lead",
    description:
      "Moves a lead to a stage (and optionally to another pipeline). Without pipeline, the lead's current pipeline is used. Validates that the stage exists in that pipeline. Closing (Won/Lost) is not allowed unless the account permits it. If the lead is already there, nothing happens.",
    input: {
      lead_id: id("lead"),
      stage: ref("Target stage"),
      pipeline: ref("Target pipeline (default: the current one)").optional(),
      ...guard,
      dry_run: dryRun,
    },
    annotations: ANN_WRITE,
    handler: (ctx, a) => ctx.runtime.leads.moveLead(a, { actor: ctx.actor, dryRun: a.dry_run }),
  }),

  defineTool({
    name: "update_lead_fields",
    title: "Update lead fields",
    toolset: "write",
    scope: "lead",
    description:
      "Updates the lead's custom fields: { \"Field name\": value }. Validates type and options (lists must match an existing option; dates as YYYY-MM-DD or YYYY-MM-DDTHH:mm). For safety it does NOT overwrite fields that already hold another value unless overwrite=true. All or nothing: if one field fails, none is changed.",
    input: {
      lead_id: id("lead"),
      fields: z.record(z.string(), fieldValue).describe("Map of field name/code/ID → value"),
      overwrite: z.boolean().default(false).describe("Allow replacing existing values"),
      ...guard,
      dry_run: dryRun,
    },
    annotations: ANN_OVERWRITE,
    handler: (ctx, a) =>
      ctx.runtime.leads.updateFields({ entity: "leads", ...a }, { actor: ctx.actor, dryRun: a.dry_run }),
  }),

  defineTool({
    name: "update_contact_fields",
    title: "Update contact fields",
    toolset: "write",
    scope: "lead",
    description:
      "Updates fields of the lead's contact (default: the main contact). Phones and emails are ADDED without deleting existing ones (multitext_mode=replace to replace them). Same validation as update_lead_fields.",
    input: {
      lead_id: id("lead").optional(),
      contact_id: id("contact").optional().describe("If given together with lead_id, it must belong to the lead"),
      fields: z.record(z.string(), fieldValue).describe("Map of field name/code/ID → value (PHONE, EMAIL…)"),
      overwrite: z.boolean().default(false),
      multitext_mode: z.enum(["add", "replace"]).default("add"),
      ...guard,
      dry_run: dryRun,
    },
    annotations: ANN_OVERWRITE,
    handler: (ctx, a) =>
      ctx.runtime.leads.updateFields({ entity: "contacts", ...a }, { actor: ctx.actor, dryRun: a.dry_run }),
  }),

  defineTool({
    name: "update_lead_tags",
    title: "Add/remove tags",
    toolset: "write",
    scope: "lead",
    description:
      "Adds and/or removes tags on a lead, keeping the others. Only existing tags are used unless the account allows creating new ones.",
    input: {
      lead_id: id("lead"),
      add: z.array(z.string()).default([]),
      remove: z.array(z.string()).default([]),
      ...guard,
      dry_run: dryRun,
    },
    annotations: ANN_WRITE,
    handler: (ctx, a) => ctx.runtime.leads.updateTags(a, { actor: ctx.actor, dryRun: a.dry_run }),
  }),

  defineTool({
    name: "assign_responsible",
    title: "Assign owner",
    toolset: "write",
    scope: "lead",
    description: "Changes the lead's owner (by name, email or ID).",
    input: { lead_id: id("lead"), user: ref("User (email also accepted)"), ...guard, dry_run: dryRun },
    annotations: ANN_WRITE,
    handler: (ctx, a) => ctx.runtime.leads.assignResponsible(a, { actor: ctx.actor, dryRun: a.dry_run }),
  }),

  defineTool({
    name: "add_lead_note",
    title: "Add note",
    toolset: "write",
    scope: "lead",
    description: "Adds a text note to the lead (visible to the team, not sent to the customer).",
    input: { lead_id: id("lead"), text: z.string().min(1).max(10000), dry_run: dryRun },
    annotations: { ...ANN_SEND },
    handler: (ctx, a) => ctx.runtime.leads.addNote(a, { actor: ctx.actor, dryRun: a.dry_run }),
  }),

  defineTool({
    name: "create_task",
    title: "Create task",
    toolset: "write",
    scope: "lead",
    description:
      "Creates a team task linked to the lead. due: YYYY-MM-DDTHH:mm (account local time) or YYYY-MM-DD.",
    input: {
      lead_id: id("lead"),
      text: z.string().min(1).max(2000),
      due: z.union([z.string(), z.number()]).describe("Due date"),
      responsible: ref("Responsible user (default: the lead's owner)").optional(),
      dry_run: dryRun,
    },
    annotations: ANN_SEND,
    handler: (ctx, a) => ctx.runtime.leads.createTask(a, { actor: ctx.actor, dryRun: a.dry_run }),
  }),

  defineTool({
    name: "run_salesbot",
    title: "Launch salesbot",
    toolset: "bots",
    scope: "lead",
    description: "Runs an allowed salesbot on the lead (by name or ID). Kommo runs it asynchronously.",
    input: { lead_id: id("lead"), bot: ref("Salesbot"), ...guard, dry_run: dryRun },
    annotations: ANN_SEND,
    handler: (ctx, a) => ctx.runtime.leads.runSalesbot(a, { actor: ctx.actor, dryRun: a.dry_run }),
  }),

  defineTool({
    name: "stop_salesbot",
    title: "Stop salesbot",
    toolset: "bots",
    scope: "lead",
    description: "Stops a salesbot running on the lead.",
    input: { lead_id: id("lead"), bot: ref("Salesbot"), dry_run: dryRun },
    annotations: ANN_WRITE,
    handler: (ctx, a) => ctx.runtime.leads.stopSalesbot(a, { actor: ctx.actor, dryRun: a.dry_run }),
  }),

  defineTool({
    name: "create_message_template",
    title: "Create message template",
    toolset: "messaging",
    scope: "account",
    description:
      "Step 1 of the one-time setup that send_message needs. Creates in Kommo the chat template the MCP will write each message into, using THIS connection's token (Kommo only lets an integration edit the templates it created, so a template made by hand or by another integration does not work). " +
      "The name gets the mark [MCP]. After this, a person must create in Kommo a salesbot whose only step is 'Send message' with this template, and share the salesbot's name or ID; then call link_message_bot. Do not create a new template if list_message_templates already shows one.",
    input: {
      name: z.string().max(60).optional().describe("Template name, e.g. 'General message' (default: 'MCP Message'). The server appends [MCP]"),
      content: z.string().max(4096).optional().describe("Initial text (it is replaced on every send)"),
      dry_run: dryRun,
    },
    annotations: ANN_SEND,
    handler: (ctx, a) => ctx.runtime.messaging.createTemplate(a, { actor: ctx.actor, dryRun: a.dry_run }),
  }),

  defineTool({
    name: "link_message_bot",
    title: "Link salesbot to message template",
    toolset: "messaging",
    scope: "account",
    description:
      "Step 2 of the setup: links a template created with create_message_template to the salesbot that sends it (the one the person created in Kommo). From then on send_message uses this pair. " +
      "The link is saved in Kommo (in the template's name, '[MCP bot <id>]'), so it survives restarts and every client with the same token sees it. Linking a salesbot already linked to another template moves the link.",
    input: {
      template: ref("Template created by the MCP"),
      bot: ref("Salesbot that sends that template"),
      dry_run: dryRun,
    },
    annotations: ANN_WRITE,
    handler: (ctx, a) => ctx.runtime.messaging.linkBot(a, { actor: ctx.actor, dryRun: a.dry_run }),
  }),

  defineTool({
    name: "list_message_templates",
    title: "List message templates",
    toolset: "messaging",
    scope: "meta",
    description:
      "Shows the templates created by the MCP, which salesbot each one is linked to, and whether send_message can already send (can_send). Use it before create_message_template to reuse an existing template.",
    input: {},
    annotations: ANN_READ,
    handler: (ctx) => ctx.runtime.messaging.listTemplates(),
  }),

  defineTool({
    name: "send_message",
    title: "Send message to lead",
    toolset: "messaging",
    scope: "lead",
    description:
      "Sends one or more messages (max 5, in order) to the lead's chat through a template + salesbot (set up once with create_message_template + link_message_bot). Supports emojis, line breaks and buttons. Sends go through a queue: messages never mix between leads. Returns 'sent' if Kommo confirmed the send or 'unconfirmed' if it could not be confirmed in time (24 h window closed or bot failure). With 'unconfirmed' do NOT resend (it could duplicate); leave a note or alert the team. " +
      "Each message can carry a file (attachment: a URL, base64 or binary; image, video, audio, PDF…) with the text as its caption. The server detects the source: a URL that is a web page is not downloaded and goes as a link in the text (attachment.link). A file above the channel's media limit is flagged with channel_link: true (the customer gets a kommo.cc link instead of the file). " +
      "If the channel shows no buttons (e.g. WhatsApp Lite), they are sent as a numbered list in the text (buttons_as_text: true): expect the customer to reply with the number or the option text.",
    input: {
      lead_id: id("lead"),
      messages: z.array(message).min(1).max(5).describe("Messages to send, in order"),
      ...guard,
      dry_run: dryRun,
    },
    annotations: ANN_SEND,
    handler: async (ctx, a) => {
      const results = await ctx.runtime.messaging.send(a.lead_id, a.messages, {
        actor: ctx.actor,
        files: ctx.files,
        dryRun: a.dry_run,
        expectedPipeline: a.expected_pipeline,
        expectedStage: a.expected_stage,
      });
      return {
        lead_id: a.lead_id,
        all_confirmed: results.every((r) => r.status === "sent"),
        results,
      };
    },
  }),
] as const;

export type AnyTool = ToolDef<z.ZodRawShape>;
export const ALL_TOOLS: AnyTool[] = TOOLS as unknown as AnyTool[];

export function toolsFor(toolsets: Set<Toolset>, boundToLead = false): AnyTool[] {
  return ALL_TOOLS.filter((t) => toolsets.has(t.toolset) && !(boundToLead && t.scope === "account"));
}
