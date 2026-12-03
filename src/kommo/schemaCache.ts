import { ToolError } from "../errors.js";
import { log } from "../logger.js";
import { normalizeName, suggest } from "../util/text.js";
import type { KommoClient } from "./client.js";
import type { KBot, KCustomField, KPipeline, KStatus, KTag, KUser } from "./types.js";

export interface AccountSchema {
  loadedAt: number;
  pipelines: KPipeline[];
  leadFields: KCustomField[];
  contactFields: KCustomField[];
  users: KUser[];
  bots: KBot[];
  leadTags: KTag[];
}

export type FieldEntity = "leads" | "contacts";

/**
 * Cache of the account "schema" (pipelines, stages, fields, users, bots, tags).
 * Avoids repeating the same queries (Kommo blocks clients that ask for the same thing over and over)
 * and resolves names → IDs without extra calls.
 */
export class SchemaCache {
  private data?: AccountSchema;
  private loading?: Promise<AccountSchema>;

  constructor(
    private readonly kommo: KommoClient,
    private readonly ttlMs: number,
  ) {}

  async get(force = false): Promise<AccountSchema> {
    if (!force && this.data && Date.now() - this.data.loadedAt < this.ttlMs) return this.data;
    if (this.loading) return this.loading;
    this.loading = this.load()
      .then((d) => (this.data = d))
      .finally(() => (this.loading = undefined));
    return this.loading;
  }

  invalidate(): void {
    this.data = undefined;
  }

  private async load(): Promise<AccountSchema> {
    const k = this.kommo;
    const pipelines = await k.getAll<KPipeline>("/api/v4/leads/pipelines", "pipelines", {}, 1);
    const leadFields = await k.getAll<KCustomField>("/api/v4/leads/custom_fields", "custom_fields");
    const contactFields = await k.getAll<KCustomField>("/api/v4/contacts/custom_fields", "custom_fields");
    // users and bots may need admin permissions: if they fail, carry on without them
    const users = await k.getAll<KUser>("/api/v4/users", "users").catch((e) => {
      log.warn("could not load users", { error: String(e) });
      return [] as KUser[];
    });
    const bots = await k.getAll<KBot>("/api/v4/bots", "items").catch((e) => {
      log.warn("could not load salesbots", { error: String(e) });
      return [] as KBot[];
    });
    const leadTags = await k.getAll<KTag>("/api/v4/leads/tags", "tags", {}, 8);
    log.info("account schema loaded", {
      subdomain: k.subdomain,
      pipelines: pipelines.length,
      leadFields: leadFields.length,
      contactFields: contactFields.length,
      users: users.length,
      bots: bots.length,
      tags: leadTags.length,
    });
    return { loadedAt: Date.now(), pipelines, leadFields, contactFields, users, bots, leadTags };
  }

  /**
   * Runs a lookup on the schema. If nothing is found (NOT_FOUND or undefined) and the cache is older
   * than MIN_REFRESH_MS, it reloads ONCE from Kommo and retries: a stage, field, user or bot created
   * a moment ago works right away, without waiting for the cache to expire.
   */
  private async lookup<T>(fn: (s: AccountSchema) => T): Promise<T> {
    const s = await this.get();
    try {
      const r = fn(s);
      if (r !== undefined) return r;
    } catch (e) {
      if (!(e instanceof ToolError && e.code === "NOT_FOUND") || !this.canRefresh(s)) throw e;
      return fn(await this.refreshOnMiss());
    }
    return this.canRefresh(s) ? fn(await this.refreshOnMiss()) : (undefined as T);
  }

  private canRefresh(s: AccountSchema): boolean {
    return Date.now() - s.loadedAt >= SchemaCache.MIN_REFRESH_MS;
  }

  private refreshOnMiss(): Promise<AccountSchema> {
    log.info("value not found in cache: reloading schema", { subdomain: this.kommo.subdomain });
    return this.get(true);
  }

  /** Minimum time between reloads forced by "not found" (avoids hammering the API). */
  static MIN_REFRESH_MS = 15_000;

  // ───────────── Strict resolvers ─────────────

  async pipeline(ref: string | number): Promise<KPipeline> {
    return this.lookup((s) => resolveOne("pipeline", ref, s.pipelines, (p) => p.name));
  }

  async pipelineById(id: number): Promise<KPipeline | undefined> {
    return this.lookup((s) => s.pipelines.find((p) => p.id === id));
  }

  async stage(pipeline: KPipeline, ref: string | number): Promise<KStatus> {
    return this.lookup((s) => {
      const p = s.pipelines.find((x) => x.id === pipeline.id) ?? pipeline;
      return resolveOne(`stage of pipeline "${p.name}"`, ref, p._embedded?.statuses ?? [], (st) => st.name);
    });
  }

  /** Stage by ID inside a pipeline (like "Search Stage in Pipeline"), reloading if it is new. */
  async stageById(pipelineId: number, statusId: number): Promise<{ pipeline?: KPipeline; stage?: KStatus }> {
    const find = (s: AccountSchema) => {
      const pipeline = s.pipelines.find((p) => p.id === pipelineId);
      const stage = pipeline?._embedded?.statuses?.find((st) => st.id === statusId);
      return pipeline && stage ? { pipeline, stage } : undefined;
    };
    return (await this.lookup(find)) ?? { pipeline: (await this.get()).pipelines.find((p) => p.id === pipelineId) };
  }

  async stageName(pipelineId: number, statusId: number): Promise<string | undefined> {
    return (await this.stageById(pipelineId, statusId)).stage?.name;
  }

  async fields(entity: FieldEntity): Promise<KCustomField[]> {
    const s = await this.get();
    return entity === "leads" ? s.leadFields : s.contactFields;
  }

  async field(entity: FieldEntity, ref: string | number): Promise<KCustomField> {
    const label = entity === "leads" ? "lead field" : "contact field";
    return this.lookup((s) => {
      const fields = entity === "leads" ? s.leadFields : s.contactFields;
      // the field code is accepted too (PHONE, EMAIL, …)
      if (typeof ref === "string") {
        const byCode = fields.filter((f) => f.code && f.code.toUpperCase() === ref.trim().toUpperCase());
        if (byCode.length === 1) return byCode[0]!;
      }
      return resolveOne(label, ref, fields, (f) => f.name);
    });
  }

  async user(ref: string | number): Promise<KUser> {
    return this.lookup((s) => {
      if (!s.users.length) {
        throw new ToolError("NOT_FOUND", "No user list available (the token needs administrator permissions).");
      }
      if (typeof ref === "string" && ref.includes("@")) {
        const u = s.users.find((x) => x.email.toLowerCase() === ref.trim().toLowerCase());
        if (u) return u;
      }
      return resolveOne("user", ref, s.users, (u) => u.name);
    });
  }

  async userName(id: number): Promise<string | undefined> {
    return this.lookup((s) => s.users.find((u) => u.id === id)?.name);
  }

  async bot(ref: string | number): Promise<KBot> {
    return this.lookup((s) => {
      if (!s.bots.length && typeof ref === "number") return { id: ref, name: `#${ref}` };
      return resolveOne("salesbot", ref, s.bots, (b) => b.name);
    });
  }

  async tag(ref: string): Promise<KTag | undefined> {
    return this.lookup((s) => {
      const n = normalizeName(ref);
      const matches = s.leadTags.filter((t) => normalizeName(t.name) === n);
      if (matches.length > 1) {
        throw new ToolError("AMBIGUOUS", `There are ${matches.length} tags named "${ref}".`);
      }
      return matches[0];
    });
  }
}

/**
 * Resolves by exact ID or by normalized name (accents and case ignored).
 * Never picks "the closest one": without an exact match it fails and suggests.
 */
export function resolveOne<T extends { id: number }>(
  label: string,
  ref: string | number,
  items: T[],
  nameOf: (t: T) => string,
): T {
  const asNumber = typeof ref === "number" ? ref : /^\d+$/.test(ref.trim()) ? Number(ref.trim()) : undefined;
  if (asNumber !== undefined) {
    const byId = items.find((i) => i.id === asNumber);
    if (byId) return byId;
    if (typeof ref === "number") {
      throw new ToolError("NOT_FOUND", `There is no ${label} with ID ${ref}.`);
    }
  }
  const n = normalizeName(String(ref));
  const matches = items.filter((i) => normalizeName(nameOf(i)) === n);
  if (matches.length === 1) return matches[0]!;
  if (matches.length > 1) {
    throw new ToolError(
      "AMBIGUOUS",
      `"${ref}" matches ${matches.length} items (${label}; IDs: ${matches.map((m) => m.id).join(", ")}). Use the ID.`,
    );
  }
  const names = items.map(nameOf);
  const hints = suggest(String(ref), names);
  const list = names.length <= 30 ? names : hints;
  throw new ToolError(
    "NOT_FOUND",
    `There is no ${label} "${ref}".` +
      (hints.length ? ` Did you mean: ${hints.map((h) => `"${h}"`).join(", ")}?` : "") +
      (list.length ? ` Available: ${list.map((h) => `"${h}"`).join(", ")}.` : ""),
  );
}
