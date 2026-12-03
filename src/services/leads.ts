import { ToolError } from "../errors.js";
import type { FieldEntity } from "../kommo/schemaCache.js";
import {
  type KContact,
  type KCustomField,
  type KCustomFieldValue,
  type KFieldValue,
  type KLead,
  STATUS_LOST,
  STATUS_WON,
} from "../kommo/types.js";
import { parseStrictDate } from "../validation/dates.js";
import { buildFieldValues, displayValue, type FieldInput, fingerprint, fingerprintCurrent } from "../validation/fields.js";
import { normalizeName } from "../util/text.js";
import { assertFieldWritable, listAllows } from "./policy.js";
import type { TenantRuntime } from "./runtime.js";

export interface LeadGuard {
  /** If given, the action only runs if the lead is in this pipeline. */
  expected_pipeline?: string | number;
  /** If given, the action only runs if the lead is in this stage. */
  expected_stage?: string | number;
}

export interface WriteOptions {
  actor: string;
  dryRun?: boolean;
}

export interface FieldChange {
  field: string;
  field_id: number;
  before: unknown;
  after: unknown;
  status: "changed" | "unchanged";
}

const ENTITY_LABEL: Record<FieldEntity, string> = { leads: "lead", contacts: "contact" };

export interface LeadUpdateArgs extends LeadGuard {
  lead_id: number;
  stage?: string | number;
  pipeline?: string | number;
  name?: string;
  price?: number | string;
  fields?: Record<string, FieldInput>;
  overwrite?: boolean;
  tags_add?: string[];
  tags_remove?: string[];
  /** User (name, email, ID) or "next" to rotate to the next agent. */
  responsible?: string | number;
  note?: string;
}

type Change<T> = { before: T; after: T; status: "changed" | "unchanged" };

export interface LeadChanges {
  stage?: Change<{ pipeline: unknown; stage: unknown }>;
  name?: Change<string>;
  price?: Change<number>;
  fields?: FieldChange[];
  tags?: { before: string[]; after: string[]; added: string[]; removed: string[]; status: "changed" | "unchanged"; created_new?: boolean };
  responsible?: Change<unknown>;
  note?: { text: string; status: "pending" | "would_create" | "created"; note_id?: number };
}

export interface LeadUpdateResult {
  status: "changed" | "unchanged" | "dry_run";
  lead_id: number;
  changes: LeadChanges;
  payload?: Record<string, unknown>;
}

/** Lead price: integer ≥ 0 (Kommo does not accept decimals in price). */
export function parsePrice(v: number | string): number {
  const s = String(v).trim();
  if (!/^\d+(\.0+)?$/.test(s)) {
    throw new ToolError("VALIDATION", `Invalid price "${v}": use an integer with no symbols or separators (e.g. 1500).`);
  }
  const n = Number(s);
  if (!Number.isSafeInteger(n) || n > 1e12) throw new ToolError("VALIDATION", `Price out of range: ${v}.`);
  return n;
}

/** Business logic for leads/contacts with strict validation and auditing. */
export class LeadService {
  constructor(private readonly rt: TenantRuntime) {}

  private get tenant() {
    return this.rt.tenant;
  }

  // ───────────── Lectura ─────────────

  async fetchLead(id: number, withContacts = true): Promise<KLead> {
    assertId(id, "lead_id");
    const lead = await this.rt.kommo.get<KLead>(`/api/v4/leads/${id}`, withContacts ? { with: "contacts" } : undefined);
    if (!lead) throw new ToolError("NOT_FOUND", `Lead ${id} does not exist.`);
    if (lead.is_deleted) throw new ToolError("NOT_FOUND", `Lead ${id} was deleted.`);
    return lead;
  }

  async fetchContact(id: number): Promise<KContact> {
    assertId(id, "contact_id");
    const c = await this.rt.kommo.get<KContact>(`/api/v4/contacts/${id}`, { with: "leads" });
    if (!c) throw new ToolError("NOT_FOUND", `Contact ${id} does not exist.`);
    if (c.is_deleted) throw new ToolError("NOT_FOUND", `Contact ${id} was deleted.`);
    return c;
  }

  /** The lead's main contact (fails if there is none, or several without a main one). */
  async mainContactId(lead: KLead): Promise<number> {
    const contacts = lead._embedded?.contacts ?? [];
    if (contacts.length === 0) throw new ToolError("NOT_FOUND", `Lead ${lead.id} has no linked contact.`);
    if (contacts.length === 1) return contacts[0]!.id;
    const main = contacts.filter((c) => c.is_main);
    if (main.length === 1) return main[0]!.id;
    throw new ToolError(
      "AMBIGUOUS",
      `Lead ${lead.id} has ${contacts.length} contacts and none is marked as main. Use contact_id (${contacts.map((c) => c.id).join(", ")}).`,
    );
  }

  async describeFields(entity: FieldEntity, values: KCustomFieldValue[] | null): Promise<Record<string, unknown>> {
    const out: Record<string, unknown> = {};
    for (const v of values ?? []) out[v.field_name ?? String(v.field_id)] = displayValue(v);
    return out;
  }

  /**
   * Everything an agent needs to know about a lead, in one call and 2 Kommo requests
   * (lead with contacts + main contact); pipeline, stage and owner come from the cache.
   *
   * Validation chain (equivalent to Lead Exist → Contact Exist → Pipeline Exist → Stage Exist):
   *  - the lead must exist and not be deleted (otherwise NOT_FOUND: there is nothing to do);
   *  - the contact is optional: if missing or deleted, contact = null + a warning;
   *  - pipeline and stage are looked up by ID in the cache, reloading it if they are new.
   */
  async getLeadContext(leadId: number) {
    const lead = await this.fetchLead(leadId);
    const warnings: string[] = [];
    const { pipeline, stage } = await this.rt.schema.stageById(lead.pipeline_id, lead.status_id);
    if (!pipeline) warnings.push(`The lead's pipeline ${lead.pipeline_id} does not exist in the account (was it deleted?).`);
    else if (!stage) warnings.push(`Stage ${lead.status_id} does not exist in pipeline "${pipeline.name}".`);
    if (pipeline?.is_archive) warnings.push(`Pipeline "${pipeline.name}" is archived.`);

    const contacts = lead._embedded?.contacts ?? [];
    let contact: Record<string, unknown> | null = null;
    if (contacts.length === 0) {
      warnings.push("The lead has no linked contact.");
    } else {
      const cid = contacts.find((c) => c.is_main)?.id ?? contacts[0]!.id;
      try {
        const c = await this.fetchContact(cid);
        contact = {
          id: c.id,
          name: c.name,
          is_main: contacts.find((x) => x.id === c.id)?.is_main ?? false,
          phones: fieldValues(c, "PHONE"),
          emails: fieldValues(c, "EMAIL"),
          fields: await this.describeFields("contacts", c.custom_fields_values),
        };
      } catch (e) {
        if (!(e instanceof ToolError && e.code === "NOT_FOUND")) throw e;
        warnings.push(`The lead's contact ${cid} does not exist or was deleted.`);
      }
    }

    const state = lead.status_id === STATUS_WON ? "won" : lead.status_id === STATUS_LOST ? "lost" : stage?.type === 1 ? "incoming" : "open";
    return {
      lead: {
        id: lead.id,
        name: lead.name,
        price: lead.price,
        /** open = in progress · incoming = in "incoming leads", not accepted yet · won / lost = closed */
        state,
        is_closed: state === "won" || state === "lost",
        pipeline: pipeline ? { id: pipeline.id, name: pipeline.name, is_archive: pipeline.is_archive } : { id: lead.pipeline_id, name: null },
        stage: stage ? { id: stage.id, name: stage.name, is_incoming: stage.type === 1 } : { id: lead.status_id, name: null },
        responsible: {
          id: lead.responsible_user_id,
          name: (await this.rt.schema.userName(lead.responsible_user_id)) ?? null,
        },
        tags: (lead._embedded?.tags ?? []).map((t) => t.name),
        fields: await this.describeFields("leads", lead.custom_fields_values),
        created_at: new Date(lead.created_at * 1000).toISOString(),
        updated_at: new Date(lead.updated_at * 1000).toISOString(),
        closed_at: lead.closed_at ? new Date(lead.closed_at * 1000).toISOString() : null,
      },
      contact,
      other_contact_ids: contacts.map((c) => c.id).filter((id) => id !== contact?.id),
      warnings,
    };
  }

  async searchLeads(args: { query?: string; pipeline?: string | number; stage?: string | number; limit: number }) {
    const q: Record<string, string | number> = { limit: args.limit, with: "contacts", "order[updated_at]": "desc" };
    if (args.query) q.query = args.query;
    if (args.stage !== undefined && args.pipeline === undefined) {
      throw new ToolError("VALIDATION", "To filter by stage you must also give the pipeline.");
    }
    if (args.pipeline !== undefined) {
      const p = await this.rt.schema.pipeline(args.pipeline);
      if (args.stage !== undefined) {
        const s = await this.rt.schema.stage(p, args.stage);
        q["filter[statuses][0][pipeline_id]"] = p.id;
        q["filter[statuses][0][status_id]"] = s.id;
      } else {
        q["filter[pipeline_id][]"] = p.id;
      }
    }
    const res = await this.rt.kommo.get<{ _embedded?: { leads?: KLead[] } }>("/api/v4/leads", q);
    const leads = res?._embedded?.leads ?? [];
    const out = await Promise.all(
      leads.map(async (l) => ({
        id: l.id,
        name: l.name,
        price: l.price,
        pipeline: (await this.rt.schema.pipelineById(l.pipeline_id))?.name ?? l.pipeline_id,
        stage: (await this.rt.schema.stageName(l.pipeline_id, l.status_id)) ?? l.status_id,
        state: "open" as string,
        tags: (l._embedded?.tags ?? []).map((t) => t.name),
        contact_ids: (l._embedded?.contacts ?? []).map((c) => c.id),
        updated_at: new Date(l.updated_at * 1000).toISOString(),
      })),
    );

    // Kommo does NOT return "Incoming leads" (not accepted yet) from /api/v4/leads, which is exactly
    // where new chats land. They are queried separately and filtered by text here.
    const stageFilter = q["filter[statuses][0][status_id]"];
    const pipelineId = (q["filter[statuses][0][pipeline_id]"] ?? q["filter[pipeline_id][]"]) as number | undefined;
    const stageIsIncoming = stageFilter !== undefined && pipelineId !== undefined
      && (await this.rt.schema.stageById(pipelineId, Number(stageFilter))).stage?.type === 1;
    if (out.length < args.limit && (stageFilter === undefined || stageIsIncoming)) {
      const uq: Record<string, string | number> = { limit: 50, "order[created_at]": "desc" };
      if (pipelineId !== undefined) uq["filter[pipeline_id]"] = pipelineId;
      const un = await this.rt.kommo
        .get<{ _embedded?: { unsorted?: Array<{ pipeline_id: number; created_at: number; _embedded?: { leads?: KLead[]; contacts?: Array<{ id: number; name?: string }> } }> } }>(
          "/api/v4/leads/unsorted",
          uq,
        )
        .catch(() => null);
      const needle = args.query ? normalizeName(args.query) : "";
      const unsorted = un?._embedded?.unsorted ?? [];
      // In "unsorted" Kommo omits the contact name: it is matched against the contact search
      let matchingContacts = new Set<number>();
      if (needle && unsorted.length) {
        const cs = await this.rt.kommo
          .get<{ _embedded?: { contacts?: KContact[] } }>("/api/v4/contacts", { query: args.query!, limit: 25 })
          .catch(() => null);
        matchingContacts = new Set((cs?._embedded?.contacts ?? []).map((c) => c.id));
      }
      for (const u of unsorted) {
        const l = u._embedded?.leads?.[0];
        if (!l || out.some((x) => x.id === l.id)) continue;
        const contactsU = u._embedded?.contacts ?? [];
        const haystack = normalizeName([l.name, ...contactsU.map((c) => c.name ?? "")].join(" "));
        if (needle && !haystack.includes(needle) && !contactsU.some((c) => matchingContacts.has(c.id))) continue;
        const { pipeline, stage } = await this.rt.schema.stageById(u.pipeline_id, l.status_id ?? 0);
        out.push({
          id: l.id,
          name: l.name ?? `Lead #${l.id}`,
          price: l.price ?? 0,
          pipeline: pipeline?.name ?? u.pipeline_id,
          stage: stage?.name ?? (pipeline?._embedded?.statuses?.find((s) => s.type === 1)?.name ?? "Leads entrantes"),
          state: "incoming",
          tags: [],
          contact_ids: contactsU.map((c) => c.id),
          updated_at: new Date(u.created_at * 1000).toISOString(),
        });
        if (out.length >= args.limit) break;
      }
    }
    return out;
  }

  async findContacts(args: { phone?: string; email?: string; query?: string; limit: number }) {
    const provided = [args.phone, args.email, args.query].filter((x) => x !== undefined && x !== "");
    if (provided.length !== 1) throw new ToolError("VALIDATION", "Indica exactamente uno: phone, email o query.");
    let query = args.query ?? "";
    if (args.phone) {
      const d = args.phone.replace(/\D/g, "");
      if (d.length < 7) throw new ToolError("VALIDATION", `"${args.phone}" does not look like a phone number.`);
      query = d.slice(-10); // Kommo matches loosely: the last 10 digits avoid prefix issues
    }
    if (args.email) query = args.email.trim().toLowerCase();
    const res = await this.rt.kommo.get<{ _embedded?: { contacts?: KContact[] } }>("/api/v4/contacts", {
      query,
      limit: args.limit,
      with: "leads",
    });
    let contacts = res?._embedded?.contacts ?? [];
    // Strict check: Kommo's search is fuzzy; confirm a real match.
    if (args.phone) {
      const d = args.phone.replace(/\D/g, "").slice(-10);
      contacts = contacts.filter((c) => fieldValues(c, "PHONE").some((v) => v.replace(/\D/g, "").endsWith(d)));
    }
    if (args.email) {
      contacts = contacts.filter((c) => fieldValues(c, "EMAIL").some((v) => v.toLowerCase() === query));
    }
    return Promise.all(
      contacts.map(async (c) => ({
        id: c.id,
        name: c.name,
        phones: fieldValues(c, "PHONE"),
        emails: fieldValues(c, "EMAIL"),
        lead_ids: (c._embedded?.leads ?? []).map((l) => l.id),
      })),
    );
  }

  // ───────────── Guardas ─────────────

  async checkGuard(lead: KLead, guard: LeadGuard): Promise<void> {
    if (guard.expected_pipeline !== undefined) {
      const p = await this.rt.schema.pipeline(guard.expected_pipeline);
      if (lead.pipeline_id !== p.id) {
        const actual = (await this.rt.schema.pipelineById(lead.pipeline_id))?.name ?? lead.pipeline_id;
        throw new ToolError(
          "GUARD_FAILED",
          `Lead ${lead.id} is not in pipeline "${p.name}" (it is in "${actual}"). Nothing was changed.`,
        );
      }
    }
    if (guard.expected_stage !== undefined) {
      const p = guard.expected_pipeline !== undefined
        ? await this.rt.schema.pipeline(guard.expected_pipeline)
        : await this.rt.schema.pipelineById(lead.pipeline_id);
      if (!p) throw new ToolError("NOT_FOUND", `Lead ${lead.id}'s pipeline was not found.`);
      const s = await this.rt.schema.stage(p, guard.expected_stage);
      if (lead.status_id !== s.id) {
        const actual = (await this.rt.schema.stageName(lead.pipeline_id, lead.status_id)) ?? lead.status_id;
        throw new ToolError(
          "GUARD_FAILED",
          `Lead ${lead.id} is not in stage "${s.name}" (it is in "${actual}"). Nothing was changed.`,
        );
      }
    }
  }

  // ───────────── Escritura ─────────────

  /**
   * Core write operation on a lead. Combines in ONE Kommo request:
   * stage/pipeline, name, price, custom fields, tags and owner; plus an optional note.
   * Everything is validated BEFORE writing: if something fails, nothing is changed.
   */
  async updateLead(args: LeadUpdateArgs, opts: WriteOptions): Promise<LeadUpdateResult> {
    const wantsSomething =
      args.stage !== undefined || args.pipeline !== undefined || args.name !== undefined ||
      args.price !== undefined || (args.fields && Object.keys(args.fields).length > 0) ||
      (args.tags_add?.length ?? 0) > 0 || (args.tags_remove?.length ?? 0) > 0 ||
      args.responsible !== undefined || (args.note !== undefined && args.note.trim() !== "");
    if (!wantsSomething) throw new ToolError("VALIDATION", "No change was given.");
    if (args.note !== undefined && !args.note.trim()) throw new ToolError("VALIDATION", "The note is empty.");
    if (args.note && args.note.length > 10_000) throw new ToolError("VALIDATION", "The note exceeds 10,000 characters.");

    return this.rt.leadLocks.run(`lead:${args.lead_id}`, async () => {
      const lead = await this.fetchLead(args.lead_id, false);
      await this.checkGuard(lead, args);
      const policy = this.tenant.policy;
      const patch: Record<string, unknown> = {};
      const changes: LeadChanges = {};

      // Stage / pipeline
      if (args.stage !== undefined || args.pipeline !== undefined) {
        if (args.stage === undefined) throw new ToolError("VALIDATION", "To change pipeline, also give the target stage.");
        const pipeline = args.pipeline !== undefined
          ? await this.rt.schema.pipeline(args.pipeline)
          : await this.rt.schema.pipelineById(lead.pipeline_id);
        if (!pipeline) throw new ToolError("NOT_FOUND", `Lead ${lead.id}'s current pipeline was not found.`);
        if (pipeline.is_archive) throw new ToolError("POLICY", `Pipeline "${pipeline.name}" is archived.`);
        if (!listAllows(policy.allowedPipelines, pipeline.id, pipeline.name)) {
          throw new ToolError("POLICY", `Moving leads to pipeline "${pipeline.name}" is not allowed.`);
        }
        const stage = await this.rt.schema.stage(pipeline, args.stage);
        if (stage.type === 1) throw new ToolError("POLICY", `A lead cannot be moved to the incoming stage "${stage.name}".`);
        if ((stage.id === STATUS_WON || stage.id === STATUS_LOST) && !policy.allowCloseLeads) {
          throw new ToolError("POLICY", `This account does not allow closing leads (moving to "${stage.name}") from the MCP.`);
        }
        const before = {
          pipeline: (await this.rt.schema.pipelineById(lead.pipeline_id))?.name ?? lead.pipeline_id,
          stage: (await this.rt.schema.stageName(lead.pipeline_id, lead.status_id)) ?? lead.status_id,
        };
        const after = { pipeline: pipeline.name, stage: stage.name };
        const same = lead.pipeline_id === pipeline.id && lead.status_id === stage.id;
        changes.stage = { before, after, status: same ? "unchanged" : "changed" };
        if (!same) {
          patch.pipeline_id = pipeline.id;
          patch.status_id = stage.id;
        }
      }

      // Nombre
      if (args.name !== undefined) {
        if (!policy.writableLeadProps.includes("name")) throw new ToolError("POLICY", "This account does not allow changing the lead name.");
        const name = args.name.trim();
        if (!name || name.length > 255) throw new ToolError("VALIDATION", "The lead name must be 1 to 255 characters long.");
        const same = name === lead.name;
        changes.name = { before: lead.name, after: name, status: same ? "unchanged" : "changed" };
        if (!same) patch.name = name;
      }

      // Precio (venta)
      if (args.price !== undefined) {
        if (!policy.writableLeadProps.includes("price")) throw new ToolError("POLICY", "This account does not allow changing the lead price (sale value).");
        const price = parsePrice(args.price);
        const current = lead.price ?? 0;
        const same = price === current;
        if (!same && current > 0 && !args.overwrite) {
          throw new ToolError("CONFLICT", `Nothing was changed: the price is already ${current}. If you really want to replace it, retry with overwrite=true.`);
        }
        changes.price = { before: current, after: price, status: same ? "unchanged" : "changed" };
        if (!same) patch.price = price;
      }

      // Campos personalizados
      if (args.fields && Object.keys(args.fields).length) {
        const plan = await this.planFields("leads", args.fields, lead.custom_fields_values, !!args.overwrite);
        changes.fields = plan.changes;
        if (plan.payload.length) patch.custom_fields_values = plan.payload;
      }

      // Etiquetas
      if ((args.tags_add?.length ?? 0) || (args.tags_remove?.length ?? 0)) {
        const plan = await this.planTags(lead, args.tags_add ?? [], args.tags_remove ?? []);
        changes.tags = plan.summary;
        if (plan.tags) patch._embedded = { tags: plan.tags };
      }

      // Responsable
      if (args.responsible !== undefined) {
        const user = await this.pickResponsible(lead, args.responsible);
        const before = (await this.rt.schema.userName(lead.responsible_user_id)) ?? lead.responsible_user_id;
        const same = user.id === lead.responsible_user_id;
        changes.responsible = { before, after: user.name, status: same ? "unchanged" : "changed" };
        if (!same) patch.responsible_user_id = user.id;
      }

      if (args.note) changes.note = { text: args.note.trim(), status: "pending" };

      const willPatch = Object.keys(patch).length > 0;
      if (!willPatch && !args.note) {
        return { status: "unchanged", lead_id: lead.id, changes };
      }
      if (opts.dryRun) {
        if (changes.note) changes.note.status = "would_create";
        return { status: "dry_run", lead_id: lead.id, changes, payload: patch };
      }

      if (willPatch) await this.rt.kommo.patch(`/api/v4/leads/${lead.id}`, patch);
      if (args.note) {
        const res = await this.rt.kommo.post<{ _embedded?: { notes?: Array<{ id: number }> } }>("/api/v4/leads/notes", [
          { entity_id: lead.id, note_type: "common", params: { text: args.note.trim() } },
        ]);
        changes.note = { text: args.note.trim(), status: "created", note_id: res?._embedded?.notes?.[0]?.id };
      }
      if (changes.tags?.created_new) this.rt.schema.invalidate();
      await this.rt.audit.write({
        tenant: this.tenant.id, actor: opts.actor, action: "update_lead", entity: "lead", entityId: lead.id,
        after: changes, result: "ok",
      });
      return { status: "changed", lead_id: lead.id, changes };
    });
  }

  // Shortcuts (keep tools simple for agents that prefer one action per call)
  moveLead(args: { lead_id: number; pipeline?: string | number; stage: string | number } & LeadGuard, opts: WriteOptions) {
    return this.updateLead(args, opts);
  }
  updateTags(args: { lead_id: number; add: string[]; remove: string[] } & LeadGuard, opts: WriteOptions) {
    if (!args.add.length && !args.remove.length) throw new ToolError("VALIDATION", "Indica etiquetas en add o remove.");
    return this.updateLead({ ...args, tags_add: args.add, tags_remove: args.remove }, opts);
  }
  assignResponsible(args: { lead_id: number; user: string | number } & LeadGuard, opts: WriteOptions) {
    return this.updateLead({ ...args, responsible: args.user }, opts);
  }
  addNote(args: { lead_id: number; text: string }, opts: WriteOptions) {
    return this.updateLead({ lead_id: args.lead_id, note: args.text }, opts);
  }

  /** Lead fields (via updateLead) or contact fields (PATCH to the contact). */
  async updateFields(
    args: {
      entity: FieldEntity;
      lead_id?: number;
      contact_id?: number;
      fields: Record<string, FieldInput>;
      overwrite: boolean;
      multitext_mode?: "add" | "replace";
    } & LeadGuard,
    opts: WriteOptions,
  ) {
    const entries = Object.keys(args.fields);
    if (entries.length === 0) throw new ToolError("VALIDATION", "No field was given.");
    if (args.entity === "leads") {
      if (args.lead_id === undefined) throw new ToolError("VALIDATION", "Indica lead_id.");
      return this.updateLead({ ...args, lead_id: args.lead_id }, opts);
    }
    if (args.lead_id === undefined && args.contact_id === undefined) {
      throw new ToolError("VALIDATION", "Indica lead_id o contact_id.");
    }
    if (args.lead_id === undefined && (args.expected_pipeline !== undefined || args.expected_stage !== undefined)) {
      throw new ToolError("VALIDATION", "Pipeline/stage guards require lead_id.");
    }
    const lockKey = args.lead_id !== undefined ? `lead:${args.lead_id}` : `contact:${args.contact_id}`;
    return this.rt.leadLocks.run(lockKey, async () => {
      let lead: KLead | undefined;
      if (args.lead_id !== undefined) {
        lead = await this.fetchLead(args.lead_id, true);
        await this.checkGuard(lead, args);
      }
      let contactId: number;
      if (args.contact_id !== undefined) {
        if (lead && !(lead._embedded?.contacts ?? []).some((c) => c.id === args.contact_id)) {
          throw new ToolError("VALIDATION", `Contact ${args.contact_id} does not belong to lead ${lead.id}.`);
        }
        contactId = args.contact_id;
      } else {
        contactId = await this.mainContactId(lead!);
      }
      const contact = await this.fetchContact(contactId);
      const plan = await this.planFields("contacts", args.fields, contact.custom_fields_values, args.overwrite, args.multitext_mode);
      if (!plan.payload.length) return { status: "unchanged" as const, contact_id: contactId, changes: { fields: plan.changes } };
      if (opts.dryRun) return { status: "dry_run" as const, contact_id: contactId, changes: { fields: plan.changes }, payload: plan.payload };
      await this.rt.kommo.patch(`/api/v4/contacts/${contactId}`, { custom_fields_values: plan.payload });
      await this.rt.audit.write({
        tenant: this.tenant.id, actor: opts.actor, action: "update_contact_fields", entity: "contact", entityId: contactId,
        after: plan.changes.filter((c) => c.status === "changed"), result: "ok",
      });
      return { status: "changed" as const, contact_id: contactId, changes: { fields: plan.changes } };
    });
  }

  // ───────────── Planners (validate and compute, never write) ─────────────

  private async planFields(
    entity: FieldEntity,
    fields: Record<string, FieldInput>,
    currentValues: KCustomFieldValue[] | null,
    overwrite: boolean,
    multitextMode?: "add" | "replace",
  ) {
    const entries = Object.entries(fields);
    if (entries.length > 20) throw new ToolError("VALIDATION", "At most 20 fields per call.");
    const writable = entity === "leads" ? this.tenant.policy.writableLeadFields : this.tenant.policy.writableContactFields;
    const label = ENTITY_LABEL[entity];
    const changes: FieldChange[] = [];
    const payload: Array<{ field_id: number; values: KFieldValue[] | null }> = [];
    const conflicts: string[] = [];
    const seen = new Set<number>();
    for (const [ref, input] of entries) {
      const field: KCustomField = await this.rt.schema.field(entity, ref);
      if (seen.has(field.id)) throw new ToolError("VALIDATION", `Field "${field.name}" was given twice.`);
      seen.add(field.id);
      assertFieldWritable(writable, field, label);
      const current = (currentValues ?? []).find((v) => v.field_id === field.id);
      const values = buildFieldValues(field, input, {
        timeZone: this.tenant.timezone,
        current,
        allowClear: this.tenant.policy.allowClearFields,
        multitextMode,
      });
      const before = displayValue(current);
      const same = fingerprint(values) === fingerprintCurrent(field, current) ||
        (field.type === "multitext" && multitextSame(current, values));
      if (same) {
        changes.push({ field: field.name, field_id: field.id, before, after: before, status: "unchanged" });
        continue;
      }
      if ((current?.values?.length ?? 0) > 0 && !overwrite && field.type !== "multitext") {
        conflicts.push(`"${field.name}" already holds ${JSON.stringify(before)}`);
        continue;
      }
      payload.push({ field_id: field.id, values });
      changes.push({ field: field.name, field_id: field.id, before, after: describeNew(field, values), status: "changed" });
    }
    if (conflicts.length) {
      throw new ToolError(
        "CONFLICT",
        `Nothing was changed: ${conflicts.join("; ")}. If you really want to replace it, retry with overwrite=true.`,
      );
    }
    return { changes, payload };
  }

  private async planTags(lead: KLead, add: string[], remove: string[]) {
    const overlap = add.filter((a) => remove.some((r) => normalizeName(r) === normalizeName(a)));
    if (overlap.length) throw new ToolError("VALIDATION", `Tags both added and removed: ${overlap.join(", ")}.`);
    for (const t of [...add, ...remove]) {
      if (!t.trim() || t.length > 100) throw new ToolError("VALIDATION", `Invalid tag: "${t}".`);
    }
    const current = lead._embedded?.tags ?? [];
    const next = new Map(current.map((t) => [normalizeName(t.name), { id: t.id, name: t.name } as { id?: number; name: string }]));
    const added: string[] = [];
    const removed: string[] = [];
    let createdNew = false;
    for (const name of add) {
      const key = normalizeName(name);
      if (next.has(key)) continue;
      const existing = await this.rt.schema.tag(name);
      if (!existing) {
        if (!this.tenant.policy.allowCreateTags) {
          const s = await this.rt.schema.get();
          throw new ToolError(
            "POLICY",
            `Tag "${name}" does not exist in the account and this account does not allow creating new tags. Existing: ${s.leadTags.slice(0, 40).map((t) => `"${t.name}"`).join(", ")}.`,
          );
        }
        createdNew = true;
        next.set(key, { name: name.trim() });
        added.push(name.trim());
      } else {
        next.set(key, { id: existing.id, name: existing.name });
        added.push(existing.name);
      }
    }
    for (const name of remove) {
      const had = next.get(normalizeName(name));
      if (had) {
        next.delete(normalizeName(name));
        removed.push(had.name);
      }
    }
    const before = current.map((t) => t.name);
    const after = [...next.values()].map((t) => t.name);
    const changed = added.length > 0 || removed.length > 0;
    return {
      // Kommo: _embedded.tags REPLACES the whole set → send the final list computed under the lock.
      tags: changed ? [...next.values()].map((t) => (t.id ? { id: t.id } : { name: t.name })) : undefined,
      summary: { before, after, added, removed, status: changed ? ("changed" as const) : ("unchanged" as const), created_new: createdNew || undefined },
    };
  }

  /** Resolves the owner. "next" = next agent in the rotation (different from the current one). */
  private async pickResponsible(lead: KLead, ref: string | number) {
    const s = await this.rt.schema.get();
    const allowed = this.tenant.policy.assignableUsers;
    const pool = s.users.filter((u) => u.rights?.is_active !== false && listAllows(allowed, u.id, u.name, u.email));
    if (typeof ref === "string" && ["next", "siguiente", "otro"].includes(normalizeName(ref))) {
      const candidates = pool.filter((u) => u.id !== lead.responsible_user_id).sort((a, b) => a.id - b.id);
      if (!candidates.length) throw new ToolError("POLICY", "There is no other agent available in this account's rotation.");
      const higher = candidates.find((u) => u.id > lead.responsible_user_id);
      return higher ?? candidates[0]!;
    }
    const user = await this.rt.schema.user(ref);
    if (user.rights?.is_active === false) throw new ToolError("POLICY", `User "${user.name}" is inactive.`);
    if (!listAllows(allowed, user.id, user.name, user.email)) {
      throw new ToolError("POLICY", `Assigning leads to "${user.name}" is not allowed. Allowed: ${pool.map((u) => `"${u.name}"`).join(", ")}.`);
    }
    return user;
  }

  async createTask(
    args: { lead_id: number; text: string; due: string | number; responsible?: string | number },
    opts: WriteOptions,
  ) {
    const text = args.text.trim();
    if (!text) throw new ToolError("VALIDATION", "The task text is empty.");
    const due = parseStrictDate(args.due, this.tenant.timezone);
    const nowSec = Math.floor(Date.now() / 1000);
    if (due < nowSec - 60) throw new ToolError("VALIDATION", "The task's due date is in the past.");
    if (due > nowSec + 3 * 365 * 86400) throw new ToolError("VALIDATION", "The due date is more than 3 years away.");
    const lead = await this.fetchLead(args.lead_id, false);
    const user = args.responsible !== undefined ? await this.pickResponsible(lead, args.responsible) : undefined;
    const body = {
      text,
      complete_till: due,
      entity_id: lead.id,
      entity_type: "leads",
      task_type_id: 1,
      responsible_user_id: user?.id ?? lead.responsible_user_id,
    };
    if (opts.dryRun) return { status: "dry_run" as const, task: body };
    const res = await this.rt.kommo.post<{ _embedded?: { tasks?: Array<{ id: number }> } }>("/api/v4/tasks", [body]);
    const taskId = res?._embedded?.tasks?.[0]?.id;
    await this.rt.audit.write({
      tenant: this.tenant.id, actor: opts.actor, action: "create_task", entity: "lead", entityId: lead.id,
      after: { task_id: taskId, ...body }, result: "ok",
    });
    return { status: "created" as const, task_id: taskId, due: new Date(due * 1000).toISOString() };
  }

  // ───────────── Salesbots ─────────────

  async resolveAllowedBot(ref: string | number) {
    const bot = await this.rt.schema.bot(ref);
    if (!listAllows(this.tenant.policy.allowedBots, bot.id, bot.name)) {
      throw new ToolError("POLICY", `Salesbot "${bot.name}" is not in this account's list of allowed bots.`);
    }
    if (bot.settings?.active === false) throw new ToolError("POLICY", `Salesbot "${bot.name}" is disabled.`);
    return bot;
  }

  /** Launches a bot on a lead (no policy check: internal use). */
  async launchBot(botId: number, leadId: number): Promise<void> {
    if (this.tenant.salesbotApi === "v2") {
      await this.rt.kommo.post("/api/v2/salesbot/run", [{ bot_id: botId, entity_id: leadId, entity_type: 2 }]);
    } else {
      await this.rt.kommo.post(`/api/v4/bots/${botId}/run`, { entity_id: leadId, entity_type: "leads" });
    }
  }

  async runSalesbot(args: { lead_id: number; bot: string | number } & LeadGuard, opts: WriteOptions) {
    return this.rt.leadLocks.run(`lead:${args.lead_id}`, async () => {
      const lead = await this.fetchLead(args.lead_id, false);
      await this.checkGuard(lead, args);
      const bot = await this.resolveAllowedBot(args.bot);
      if (opts.dryRun) return { status: "dry_run" as const, lead_id: lead.id, bot: bot.name };
      await this.launchBot(bot.id, lead.id);
      await this.rt.audit.write({
        tenant: this.tenant.id, actor: opts.actor, action: "run_salesbot", entity: "lead", entityId: lead.id,
        after: { bot_id: bot.id, bot: bot.name }, result: "ok",
      });
      return { status: "launched" as const, lead_id: lead.id, bot: { id: bot.id, name: bot.name }, note: "Kommo runs the bot asynchronously." };
    });
  }

  async stopSalesbot(args: { lead_id: number; bot: string | number }, opts: WriteOptions) {
    const lead = await this.fetchLead(args.lead_id, false);
    const bot = await this.resolveAllowedBot(args.bot);
    if (opts.dryRun) return { status: "dry_run" as const, lead_id: lead.id, bot: bot.name };
    await this.rt.kommo.post(`/api/v4/bots/${bot.id}/stop`, { entity_id: lead.id, entity_type: "leads" });
    await this.rt.audit.write({
      tenant: this.tenant.id, actor: opts.actor, action: "stop_salesbot", entity: "lead", entityId: lead.id,
      after: { bot_id: bot.id }, result: "ok",
    });
    return { status: "stopped" as const, lead_id: lead.id, bot: bot.name };
  }
}

export function assertId(id: number, name: string): void {
  if (!Number.isSafeInteger(id) || id <= 0) throw new ToolError("VALIDATION", `${name} must be a positive integer.`);
}

function fieldValues(c: KContact, code: string): string[] {
  const f = (c.custom_fields_values ?? []).find((v) => v.field_code === code);
  return (f?.values ?? []).map((v) => String(v.value ?? ""));
}

function multitextSame(current: KCustomFieldValue | undefined, next: KFieldValue[] | null): boolean {
  const a = (current?.values ?? []).map((v) => String(v.value)).sort().join("|");
  const b = (next ?? []).map((v) => String(v.value)).sort().join("|");
  return a === b;
}

function describeNew(field: KCustomField, values: KFieldValue[] | null): unknown {
  if (!values) return null;
  const mapped = values.map((v) =>
    v.enum_id !== undefined ? field.enums?.find((e) => e.id === v.enum_id)?.value ?? v.enum_id : v.value,
  );
  return mapped.length === 1 ? mapped[0] : mapped;
}
