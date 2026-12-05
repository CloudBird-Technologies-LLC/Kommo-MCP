import type { AppConfig } from "../config.js";
import { KommoClient } from "../kommo/client.js";
import { RateLimiter } from "../kommo/rateLimiter.js";
import { SchemaCache } from "../kommo/schemaCache.js";
import { type ApiKeyConfig, MessagingSchema, type TenantConfig, type Toolset } from "../tenants/schema.js";
import { KeyedMutex } from "../util/keyedMutex.js";
import { sha256 } from "../tenants/store.js";
import { isValidTimeZone } from "../validation/dates.js";
import { log } from "../logger.js";
import { AttachmentService, type BinaryFile } from "./attachments.js";
import { AuditLog } from "./audit.js";
import { LeadService } from "./leads.js";
import { IncomingService } from "./incoming.js";
import { MessagingService } from "./messaging.js";
import { ReportService } from "./reports.js";

/** A view of a shared KeyedMutex with every key prefixed (e.g. by Kommo subdomain). */
export class PrefixedMutex {
  private active = 0;
  constructor(
    private readonly shared: KeyedMutex,
    private readonly prefix: string,
  ) {}

  async run<T>(key: string, fn: () => Promise<T>): Promise<T> {
    this.active++;
    try {
      return await this.shared.run(`${this.prefix}|${key}`, fn);
    } finally {
      this.active--;
    }
  }

  get activeKeys(): number {
    return this.active;
  }
}

/**
 * State shared by every runtime of the same Kommo account. With per-request credentials, the same account can
 * have several runtimes (different tokens or settings), and they must still never write the same lead or edit
 * the same template at the same time, nor exceed the account's rate limit together.
 */
export interface SharedAccountState {
  accountLimiter(subdomain: string, rps: number): RateLimiter;
  leadLocks: KeyedMutex;
  templateLocks: KeyedMutex;
}

function standaloneShared(): SharedAccountState {
  const limiters = new Map<string, RateLimiter>();
  return {
    accountLimiter: (sub, rps) => {
      let l = limiters.get(sub);
      if (!l) limiters.set(sub, (l = new RateLimiter(rps)));
      return l;
    },
    leadLocks: new KeyedMutex(),
    templateLocks: new KeyedMutex(),
  };
}

/**
 * Live state of an account (one per account, shared by every request):
 * rate limiter, cache, per-lead locks and message queue.
 */
export class TenantRuntime {
  readonly kommo: KommoClient;
  readonly schema: SchemaCache;
  readonly leadLocks: PrefixedMutex;
  /** Serializes use of the same Kommo template across runtimes of one account. */
  readonly templateLocks: PrefixedMutex;
  readonly leads: LeadService;
  readonly reports: ReportService;
  readonly incoming: IncomingService;
  readonly messaging: MessagingService;
  readonly attachments: AttachmentService;

  constructor(
    readonly tenant: TenantConfig,
    config: AppConfig,
    globalLimiter: RateLimiter,
    readonly audit: AuditLog,
    fetchImpl?: typeof fetch,
    shared: SharedAccountState = standaloneShared(),
  ) {
    const sub = tenant.subdomain.toLowerCase();
    this.leadLocks = new PrefixedMutex(shared.leadLocks, sub);
    this.templateLocks = new PrefixedMutex(shared.templateLocks, sub);
    this.kommo = new KommoClient({
      subdomain: tenant.subdomain,
      token: tenant.token,
      accountLimiter: shared.accountLimiter(sub, tenant.rps ?? config.KOMMO_ACCOUNT_RPS),
      globalLimiter,
      timeoutMs: config.KOMMO_TIMEOUT_MS,
      maxRetryWaitMs: config.KOMMO_MAX_RETRY_WAIT_MS,
      blockCooldownMs: config.KOMMO_BLOCK_COOLDOWN_MS,
      fetchImpl,
    });
    this.schema = new SchemaCache(this.kommo, config.SCHEMA_CACHE_TTL_MS);
    this.leads = new LeadService(this);
    this.reports = new ReportService(this);
    this.incoming = new IncomingService(this);
    // Always present: without configured slots, the template + salesbot pairs linked from chat are read from Kommo.
    const messaging = tenant.messaging ?? MessagingSchema.parse({});
    this.attachments = new AttachmentService(this, {
      maxBytes: messaging.maxAttachmentMB * 1048576,
      allowUrls: messaging.allowAttachmentUrls,
      fetchImpl,
    });
    this.messaging = new MessagingService(this, messaging);
  }
}

/** Request context: the account + who is calling + what they may do. */
export interface RequestContext {
  runtime: TenantRuntime;
  actor: string;
  toolsets: Set<Toolset>;
  /**
   * If set, this session can only act on THIS lead (a conversation agent).
   * Protects against prompt injection: the end customer cannot make the agent touch other leads.
   */
  boundLeadId?: number;
  /** Binary files received with the request (multipart/form-data, REST only). */
  files?: ReadonlyMap<string, BinaryFile>;
}

/** Credentials and settings that arrive with the request (nothing stored on the server). */
export interface DynamicAccount {
  /** Built from the request: subdomain, token, policy, messaging… (timezone may still be unknown). */
  tenant: TenantConfig;
  /** false = ask Kommo for the account's time zone the first time. */
  timezoneKnown: boolean;
}

const DYNAMIC_IDLE_MS = 30 * 60_000;
const DYNAMIC_MAX = 500;

export class RuntimeRegistry {
  private runtimes = new Map<string, TenantRuntime>();
  /** Runtimes for per-request credentials, keyed by a hash of credentials + settings. Memory only. */
  private dynamic = new Map<string, { rt: TenantRuntime; lastUsed: number }>();
  private dynamicPending = new Map<string, Promise<TenantRuntime>>();
  private shared: SharedAccountState;
  readonly globalLimiter: RateLimiter;
  readonly audit: AuditLog;

  constructor(
    private readonly config: AppConfig,
    private readonly fetchImpl?: typeof fetch,
  ) {
    this.globalLimiter = new RateLimiter(config.KOMMO_GLOBAL_RPS);
    this.audit = new AuditLog(config.AUDIT_LOG_FILE);
    this.shared = standaloneShared();
  }

  forTenant(tenant: TenantConfig): TenantRuntime {
    let rt = this.runtimes.get(tenant.id);
    if (!rt) {
      rt = new TenantRuntime(tenant, this.config, this.globalLimiter, this.audit, this.fetchImpl, this.shared);
      this.runtimes.set(tenant.id, rt);
    }
    return rt;
  }

  context(tenant: TenantConfig, apiKey: Pick<ApiKeyConfig, "label" | "toolsets">, boundLeadId?: number): RequestContext {
    return { runtime: this.forTenant(tenant), actor: apiKey.label, toolsets: new Set(apiKey.toolsets), boundLeadId };
  }

  /**
   * Runtime for credentials sent with the request. The first request with a given token checks it against
   * Kommo (and reads the account's time zone); a bad token fails here with UNAUTHORIZED.
   */
  async forDynamic(acc: DynamicAccount): Promise<TenantRuntime> {
    const key = sha256(JSON.stringify([acc.tenant, acc.timezoneKnown]));
    const hit = this.dynamic.get(key);
    if (hit) {
      hit.lastUsed = Date.now();
      return hit.rt;
    }
    let pending = this.dynamicPending.get(key);
    if (!pending) {
      pending = (async () => {
        const tenant = { ...acc.tenant };
        const rt = new TenantRuntime(tenant, this.config, this.globalLimiter, this.audit, this.fetchImpl, this.shared);
        const account = await rt.kommo.request<{ _embedded?: { datetime_settings?: { timezone?: string } } }>("GET", "/api/v4/account", {
          query: { with: "datetime_settings" },
        });
        if (!acc.timezoneKnown) {
          const tz = account?._embedded?.datetime_settings?.timezone;
          if (tz && isValidTimeZone(tz)) tenant.timezone = tz;
        }
        this.evictIdle();
        this.dynamic.set(key, { rt, lastUsed: Date.now() });
        log.info("account connected with request credentials", { tenant: tenant.id, timezone: tenant.timezone });
        return rt;
      })().finally(() => this.dynamicPending.delete(key));
      this.dynamicPending.set(key, pending);
    }
    return pending;
  }

  private evictIdle() {
    const now = Date.now();
    const idle = (e: { rt: TenantRuntime; lastUsed: number }) =>
      e.rt.leadLocks.activeKeys === 0 && e.rt.templateLocks.activeKeys === 0 && !e.rt.messaging.stats().busy;
    for (const [k, e] of this.dynamic) {
      if (now - e.lastUsed > DYNAMIC_IDLE_MS && idle(e)) this.dynamic.delete(k);
    }
    if (this.dynamic.size >= DYNAMIC_MAX) {
      const oldest = [...this.dynamic.entries()].filter(([, e]) => idle(e)).sort((a, b) => a[1].lastUsed - b[1].lastUsed)[0];
      if (oldest) this.dynamic.delete(oldest[0]);
    }
  }

  stats() {
    return {
      globalQueued: this.globalLimiter.queued,
      globalPausedMs: this.globalLimiter.pauseRemaining(),
      tenants: [...this.runtimes.values(), ...[...this.dynamic.values()].map((e) => e.rt)].map((r) => ({
        id: r.tenant.id,
        leadsLocked: r.leadLocks.activeKeys,
        messaging: r.messaging.stats(),
      })),
    };
  }
}
