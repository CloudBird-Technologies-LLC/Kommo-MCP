import { createHash, timingSafeEqual } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { type ApiKeyConfig, type PartnerKeyConfig, type TenantConfig, TenantsFileSchema } from "./schema.js";

export function sha256(s: string): string {
  return createHash("sha256").update(s, "utf8").digest("hex");
}

/** Replaces ${VAR} with environment variables. Fails if one is missing. */
export function interpolateEnv(value: string, env: NodeJS.ProcessEnv = process.env): string {
  return value.replace(/\$\{([A-Z0-9_]+)\}/gi, (_, name: string) => {
    const v = env[name];
    if (!v) throw new Error(`Missing environment variable ${name}`);
    return v;
  });
}

export type AuthResult =
  | { kind: "tenant"; tenant: TenantConfig; apiKey: ApiKeyConfig }
  | { kind: "partner"; partner: PartnerKeyConfig; tenants: TenantConfig[] };

export class TenantStore {
  private byId = new Map<string, TenantConfig>();
  private keys: Array<{ hash: Buffer; tenant: TenantConfig; apiKey: ApiKeyConfig }> = [];
  private partnerKeys: Array<{ hash: Buffer; partner: PartnerKeyConfig }> = [];

  constructor(tenants: TenantConfig[], partners: PartnerKeyConfig[] = []) {
    for (const t of tenants) {
      if (this.byId.has(t.id)) throw new Error(`Duplicate account: ${t.id}`);
      const resolved = { ...t, token: interpolateEnv(t.token) };
      this.byId.set(t.id, resolved);
      for (const k of t.apiKeys) {
        this.keys.push({ hash: Buffer.from(k.sha256.toLowerCase(), "hex"), tenant: resolved, apiKey: k });
      }
    }
    for (const p of partners) {
      for (const id of p.tenants) {
        if (id !== "*" && !this.byId.has(id)) throw new Error(`Partner key "${p.label}" references an unknown account: ${id}`);
      }
      this.partnerKeys.push({ hash: Buffer.from(p.sha256.toLowerCase(), "hex"), partner: p });
    }
  }

  static fromFile(path: string): TenantStore {
    let text: string;
    try {
      text = readFileSync(path, "utf8");
    } catch (e) {
      throw new Error(`Could not read ${path}: ${(e as Error).message}`);
    }
    return TenantStore.fromJson(text, path);
  }

  /** Parses the tenants.json content (plain JSON, or base64 of it). */
  static fromJson(text: string, source = "TENANTS_JSON"): TenantStore {
    let body = text.replace(/^\uFEFF/, "").trim();
    if (!body.startsWith("{")) {
      // base64 is easier to paste into a panel's environment editor (one line, no quotes to escape)
      const decoded = Buffer.from(body, "base64").toString("utf8").trim();
      if (!decoded.startsWith("{")) throw new Error(`${source} is neither JSON nor base64 of JSON`);
      body = decoded;
    }
    let raw: unknown;
    try {
      raw = JSON.parse(body);
    } catch (e) {
      throw new Error(`${source} is not valid JSON: ${(e as Error).message}`);
    }
    const parsed = TenantsFileSchema.safeParse(raw);
    if (!parsed.success) throw new Error(`${source} is invalid: ${parsed.error.message}`);
    return new TenantStore(parsed.data.tenants, parsed.data.partners);
  }

  /**
   * TENANTS_JSON (inline) wins over TENANTS_FILE. Both are optional: without them the store is empty and the
   * server works only with Kommo credentials sent in each request.
   */
  static fromConfig(config: { TENANTS_JSON?: string; TENANTS_FILE: string }): TenantStore {
    if (config.TENANTS_JSON) return TenantStore.fromJson(config.TENANTS_JSON);
    if (!existsSync(config.TENANTS_FILE)) return new TenantStore([]);
    return TenantStore.fromFile(config.TENANTS_FILE);
  }

  get(id: string): TenantConfig | undefined {
    return this.byId.get(id);
  }

  list(): TenantConfig[] {
    return [...this.byId.values()];
  }

  /** Finds the API key (account or partner) comparing hashes in constant time. */
  authenticate(apiKey: string): AuthResult | undefined {
    if (!apiKey || apiKey.length < 16) return undefined;
    return this.authenticateHash(sha256(apiKey));
  }

  /** Same as authenticate, from the key's sha256 (used by OAuth tokens, which store only the hash). */
  authenticateHash(hashHex: string): AuthResult | undefined {
    if (!/^[a-f0-9]{64}$/i.test(hashHex)) return undefined;
    const h = Buffer.from(hashHex.toLowerCase(), "hex");
    let found: AuthResult | undefined;
    for (const k of this.keys) {
      if (timingSafeEqual(k.hash, h)) found = { kind: "tenant", tenant: k.tenant, apiKey: k.apiKey };
    }
    for (const k of this.partnerKeys) {
      if (timingSafeEqual(k.hash, h)) {
        const all = k.partner.tenants.includes("*");
        found = { kind: "partner", partner: k.partner, tenants: this.list().filter((t) => all || k.partner.tenants.includes(t.id)) };
      }
    }
    return found;
  }
}
