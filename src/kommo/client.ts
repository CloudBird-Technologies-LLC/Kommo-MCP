import { ToolError } from "../errors.js";
import { log } from "../logger.js";
import { sleep } from "../util/text.js";
import { RateLimiter } from "./rateLimiter.js";

export interface KommoClientOptions {
  subdomain: string;
  token: string;
  /** This account's limiter. */
  accountLimiter: RateLimiter;
  /** Limiter shared by every account (same server = same IP). */
  globalLimiter: RateLimiter;
  timeoutMs: number;
  maxRetryWaitMs: number;
  blockCooldownMs: number;
  /** Injectable for tests. */
  fetchImpl?: typeof fetch;
}

type Method = "GET" | "POST" | "PATCH" | "DELETE";
type Query = Record<string, string | number | boolean | undefined | Array<string | number>>;

export interface RequestOptions {
  query?: Query;
  body?: unknown;
  /** Retry on 5xx / network errors. By default only GET and PATCH (idempotent). */
  retry?: boolean;
  /** Binary body (Drive file uploads). Excludes `body`. */
  rawBody?: Uint8Array<ArrayBuffer>;
  /** Send the token. false for signed Drive URLs (they do not need it: the token never leaves where it is needed). */
  auth?: boolean;
}

/** Only absolute https Kommo URLs (Drive) are allowed: nothing is ever sent to other domains. */
function assertKommoUrl(raw: string): string {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    throw new ToolError("KOMMO_ERROR", "Invalid Kommo URL.");
  }
  if (u.protocol !== "https:" || !/(^|\.)kommo\.com$/i.test(u.hostname)) {
    throw new ToolError("KOMMO_ERROR", `Kommo returned a URL outside *.kommo.com (${u.hostname}); it will not be used.`);
  }
  return u.toString();
}

const SUBDOMAIN_RE = /^[a-z0-9][a-z0-9-]{0,62}$/i;

export function buildQuery(query?: Query): string {
  if (!query) return "";
  const parts: string[] = [];
  for (const [k, v] of Object.entries(query)) {
    if (v === undefined) continue;
    if (Array.isArray(v)) {
      for (const item of v) parts.push(`${encodeURIComponent(k)}[]=${encodeURIComponent(String(item))}`);
    } else {
      parts.push(`${encodeURIComponent(k)}=${encodeURIComponent(String(v))}`);
    }
  }
  return parts.length ? `?${parts.join("&")}` : "";
}

/**
 * Kommo HTTP client with:
 *  - two limiters (account + global),
 *  - retries with backoff only where it is safe,
 *  - handling of 429 (retry_after) and IP-block 403s (global pause),
 *  - translation of Kommo validation errors into actionable messages.
 */
export class KommoClient {
  readonly baseUrl: string;
  private readonly fetchImpl: typeof fetch;

  constructor(private readonly opts: KommoClientOptions) {
    if (!SUBDOMAIN_RE.test(opts.subdomain)) {
      throw new Error(`Invalid Kommo subdomain: "${opts.subdomain}"`);
    }
    this.baseUrl = `https://${opts.subdomain}.kommo.com`;
    this.fetchImpl = opts.fetchImpl ?? fetch;
  }

  get subdomain(): string {
    return this.opts.subdomain;
  }

  get<T = unknown>(path: string, query?: Query): Promise<T | null> {
    return this.request<T>("GET", path, { query });
  }
  patch<T = unknown>(path: string, body: unknown): Promise<T | null> {
    return this.request<T>("PATCH", path, { body });
  }
  post<T = unknown>(path: string, body: unknown): Promise<T | null> {
    return this.request<T>("POST", path, { body, retry: false });
  }

  /**
   * Walks every page of a listing. `maxPages` prevents unbounded iteration
   * (Kommo blocks the IP if everything is walked without limits).
   */
  async getAll<T>(path: string, embeddedKey: string, query: Query = {}, maxPages = 20): Promise<T[]> {
    const out: T[] = [];
    for (let page = 1; page <= maxPages; page++) {
      const res = await this.get<{ _embedded?: Record<string, T[]>; _links?: { next?: unknown } }>(path, {
        ...query,
        page,
        limit: query.limit ?? 250,
      });
      const items = res?._embedded?.[embeddedKey] ?? [];
      out.push(...items);
      if (!res?._links?.next || items.length === 0) break;
    }
    return out;
  }

  async request<T>(method: Method, path: string, options: RequestOptions = {}): Promise<T | null> {
    const retryable = options.retry ?? (method === "GET" || method === "PATCH");
    const url = path.startsWith("https://")
      ? assertKommoUrl(`${path}${buildQuery(options.query)}`)
      : `${this.baseUrl}${path}${buildQuery(options.query)}`;
    const maxAttempts = retryable ? 3 : 1;

    for (let attempt = 1; ; attempt++) {
      const globalPause = this.opts.globalLimiter.pauseRemaining();
      if (globalPause > this.opts.maxRetryWaitMs) {
        throw new ToolError(
          "BLOCKED",
          `Requests to Kommo are paused for ${Math.ceil(globalPause / 1000)} more seconds to protect against a block (403). Try again later.`,
        );
      }
      await this.opts.accountLimiter.acquire();
      await this.opts.globalLimiter.acquire();

      let res: Response;
      try {
        res = await this.fetchImpl(url, {
          method,
          headers: {
            ...(options.auth === false ? {} : { authorization: `Bearer ${this.opts.token}` }),
            accept: "application/json",
            ...(options.rawBody !== undefined
              ? { "content-type": "application/octet-stream" }
              : options.body !== undefined ? { "content-type": "application/json" } : {}),
          },
          body: options.rawBody !== undefined ? (options.rawBody as Uint8Array<ArrayBuffer>) : options.body !== undefined ? JSON.stringify(options.body) : undefined,
          signal: AbortSignal.timeout(this.opts.timeoutMs),
        });
      } catch (err) {
        if (attempt < maxAttempts) {
          await sleep(500 * 3 ** (attempt - 1));
          continue;
        }
        throw new ToolError("KOMMO_ERROR", `Could not connect to Kommo (${method} ${path}): ${(err as Error).message}`);
      }

      log.debug("kommo", { method, path, status: res.status, attempt, subdomain: this.subdomain });

      if (res.status === 204) return null;
      const text = await res.text();
      const body = safeJson(text);

      if (res.ok) return (body ?? null) as T | null;

      // 429: too many requests
      if (res.status === 429) {
        const headerRetry = Number(res.headers.get("retry-after"));
        const bodyRetry = Number((body as { retry_after?: number })?.retry_after);
        const retrySec = Number.isFinite(bodyRetry) && bodyRetry > 0 ? bodyRetry : Number.isFinite(headerRetry) && headerRetry > 0 ? headerRetry : 1;
        const retryAfterMs = retrySec * 1000;
        this.opts.accountLimiter.pauseUntil(Date.now() + retryAfterMs);
        if (retryAfterMs <= this.opts.maxRetryWaitMs && attempt < 3) {
          log.warn("kommo 429, retrying", { subdomain: this.subdomain, retryAfterMs });
          continue; // the limiter will wait out the pause
        }
        throw new ToolError("RATE_LIMITED", `Kommo rate-limited the requests; retry in ${Math.ceil(retryAfterMs / 1000)} s.`);
      }

      // 403: either missing permissions / a private API (JSON problem body, e.g.
      // {"title":"Forbidden","detail":"Invalid scope"}) or an IP block (no JSON body).
      // Only a block pauses ALL accounts; a permissions 403 must not slow anyone else down.
      if (res.status === 403) {
        const problem = body as { detail?: unknown; title?: unknown } | null;
        if (problem && typeof problem === "object" && (problem.detail !== undefined || problem.title !== undefined)) {
          const detail = String(problem.detail ?? problem.title);
          throw new ToolError("POLICY", `Kommo denied the action (token permissions or private endpoint): ${detail}`);
        }
        this.opts.globalLimiter.pauseUntil(Date.now() + this.opts.blockCooldownMs);
        log.error("kommo 403 (possible IP block): global pause", {
          subdomain: this.subdomain,
          cooldownMs: this.opts.blockCooldownMs,
        });
        throw new ToolError("BLOCKED", "Kommo answered 403 (possible block for too many requests). Calls were paused.");
      }

      if (res.status === 401) {
        throw new ToolError("UNAUTHORIZED", "This account's Kommo token is invalid, expired or revoked.");
      }
      if (res.status === 402) {
        throw new ToolError("KOMMO_ERROR", "The Kommo account has no active plan (402).");
      }
      if (res.status === 404) {
        throw new ToolError("NOT_FOUND", `Kommo did not find the resource (${method} ${path}).`, body ?? undefined);
      }

      if (res.status >= 500 && attempt < maxAttempts) {
        await sleep(500 * 3 ** (attempt - 1));
        continue;
      }

      throw new ToolError("KOMMO_ERROR", describeKommoError(res.status, method, path, body), body ?? undefined);
    }
  }
}

function safeJson(text: string): unknown {
  if (!text) return null;
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

/** Turns Kommo `validation-errors` into readable text. */
export function describeKommoError(status: number, method: string, path: string, body: unknown): string {
  const b = body as {
    detail?: string;
    title?: string;
    "validation-errors"?: Array<{ errors?: Array<{ path?: string; detail?: string; code?: string }> }>;
  } | null;
  const ve = [
    ...(b?.["validation-errors"]?.flatMap((v) => v.errors ?? []) ?? []),
    ...((b as { errors?: Array<{ path?: string; detail?: string; code?: string }> } | null)?.errors ?? []),
  ];
  if (ve.length) {
    const list = ve.map((e) => `${e.path ?? "?"}: ${e.detail ?? e.code ?? "invalid"}`).join("; ");
    return `Kommo rejected the data (${status}) on ${method} ${path}: ${list}`;
  }
  return `Kommo answered ${status} on ${method} ${path}${b?.detail ? `: ${b.detail}` : b?.title ? `: ${b.title}` : ""}`;
}
