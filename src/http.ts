import express, { type NextFunction, type Request, type Response } from "express";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { getOAuthProtectedResourceMetadataUrl, mcpAuthRouter } from "@modelcontextprotocol/sdk/server/auth/router.js";
import { AccessKeyStore } from "./auth/accessKeys.js";
import { mountAdmin, sameHostOrigin } from "./admin.js";
import { ACCESS_PREFIX, type KommoOAuthProvider, sendConsentPage } from "./auth/oauth.js";
import { toToolError } from "./errors.js";
import { log } from "./logger.js";
import { cleanToolCallBody } from "./mcp/args.js";
import { createMcpServer, resolveAccount, runTool, SERVER_NAME, SERVER_VERSION, type Session, toolsForSession } from "./mcp/server.js";
import { parseIncomingWebhook } from "./services/incoming.js";
import type { RequestContext, RuntimeRegistry } from "./services/runtime.js";
import { ConnectionError, type ParamGetter, parseConnection } from "./tenants/dynamic.js";
import { type AuthResult, sha256, type TenantStore } from "./tenants/store.js";
import { MultipartError, parseMultipart, shapeSendMessageForm, unreferencedFiles } from "./util/multipart.js";
import { WindowLimiter } from "./util/windowLimiter.js";
import type { BinaryFile } from "./services/attachments.js";

export interface HttpSecurityOptions {
  /** Requests per API key per minute (0 = unlimited). */
  inboundRpmPerKey: number;
  /** Authentication failures per IP per minute. */
  authFailsPerMin: number;
  /** Allowed browser origins. Requests without Origin (n8n, CLIs) are always allowed. */
  allowedOrigins: string[];
  /** Number of trusted proxies in front (for the real IP). */
  trustProxy: number;
  /** Maximum request body (JSON or multipart) in MB. */
  maxBodyMb: number;
  /** OAuth 2.1 for MCP clients that cannot send a header (claude.ai, Claude Desktop, codex mcp login…). */
  oauth?: KommoOAuthProvider;
  /** Per-request Kommo credentials (enabled by default; optional access keys). */
  requestCredentials?: RequestCredentialsAccess;
  /** Enables the admin page (/admin) and admin API (/admin/api/keys) to manage access keys. */
  adminToken?: string;
}

const DEFAULT_SECURITY: HttpSecurityOptions = { inboundRpmPerKey: 120, authFailsPerMin: 20, allowedOrigins: [], trustProxy: 0, maxBodyMb: 140 };

declare module "express-serve-static-core" {
  interface Request {
    session?: Session;
  }
}

function bearerOf(req: Request): string | undefined {
  const h = req.header("authorization");
  return h?.toLowerCase().startsWith("bearer ") ? h.slice(7).trim() || undefined : undefined;
}

/** Reads a session parameter from the query (?lead_id=) or a header (X-Kommo-Lead-Id). */
function sessionParam(req: Request, query: string, header: string): string | undefined {
  const q = req.query[query];
  const v = (typeof q === "string" ? q : undefined) ?? req.header(header);
  return v?.trim() || undefined;
}

export class HttpError extends Error {
  constructor(readonly status: number, message: string, readonly oauthError?: string) {
    super(message);
  }
}

/** Who may use per-request Kommo credentials. */
export class RequestCredentialsAccess {
  readonly keys: AccessKeyStore;
  /** keys = the server's access key store, or plain sha256 hashes (memory only, e.g. tests). */
  constructor(
    readonly enabled: boolean,
    keys: AccessKeyStore | string[] = [],
  ) {
    this.keys = Array.isArray(keys) ? new AccessKeyStore(undefined, keys) : keys;
  }
  /** An access key is required (at least one exists). Checked live: creating the first key locks the server. */
  get required(): boolean {
    return this.keys.required;
  }
  /** Returns the key's hash if it is a valid access key. */
  check(key: string | undefined): string | undefined {
    return this.keys.check(key);
  }
  hashValid(hash: string): boolean {
    return this.keys.hashValid(hash);
  }
}

/**
 * Connects to a Kommo account with credentials sent by the client. The first request with a token checks it
 * against Kommo. Errors come back as HttpError (400 settings, 401 token rejected, 502 Kommo unreachable).
 */
export async function connectWithKommoCredentials(
  registry: RuntimeRegistry,
  subdomain: string,
  token: string,
  get: ParamGetter,
  boundLeadId?: number,
): Promise<RequestContext> {
  let conn;
  try {
    conn = parseConnection(subdomain, token, get);
  } catch (e) {
    if (e instanceof ConnectionError) throw new HttpError(e.status, e.message);
    throw e;
  }
  try {
    const runtime = await registry.forDynamic(conn.account);
    return { runtime, actor: conn.actor, toolsets: conn.toolsets, boundLeadId };
  } catch (e) {
    const err = toToolError(e);
    if (err.code === "UNAUTHORIZED" || err.code === "POLICY") {
      throw new HttpError(401, `Kommo rejected the token for "${conn.account.tenant.subdomain}". Use a valid long-lived token of that account.`);
    }
    throw new HttpError(502, `Could not reach the Kommo account "${conn.account.tenant.subdomain}": ${err.message}`);
  }
}

export interface SessionResult {
  session: Session;
  /** Identity used for the per-key inbound rate limit. */
  rateKey: string;
}

/**
 * Builds the session from the request:
 *  - Kommo credentials (?subdomain= / X-Kommo-Subdomain + X-Kommo-Token or Bearer token) → that account,
 *    nothing stored on the server
 *  - OAuth access token → whatever was approved on the consent page (Kommo credentials or an API key)
 *  - tenants.json account key → fixed account; partner key → ?account= or multi-account
 *  - ?lead_id= (or X-Kommo-Lead-Id) → session bound to that lead (conversation agent)
 */
export async function buildSession(
  store: TenantStore,
  registry: RuntimeRegistry,
  req: Request,
  opts: { oauth?: KommoOAuthProvider; access?: RequestCredentialsAccess } = {},
): Promise<SessionResult> {
  const access = opts.access ?? new RequestCredentialsAccess(true);
  const bearer = bearerOf(req);
  const xApiKey = req.header("x-api-key")?.trim() || undefined;
  const leadRaw = sessionParam(req, "lead_id", "x-kommo-lead-id");
  let leadId: number | undefined;
  if (leadRaw !== undefined) {
    if (!/^\d{1,15}$/.test(leadRaw) || Number(leadRaw) <= 0) throw new HttpError(400, `Invalid lead_id: "${leadRaw}"`);
    leadId = Number(leadRaw);
  }

  // OAuth access token
  if (bearer?.startsWith(ACCESS_PREFIX)) {
    const cred = opts.oauth?.credentialForAccessToken(bearer);
    if (!cred) throw new HttpError(401, "Invalid or expired access token", "invalid_token");
    if (cred.t === "kommo") {
      const ctx = await connectWithKommoCredentials(registry, cred.s, cred.k, (q, h) => sessionParam(req, q, h) ?? cred.p?.[q], leadId);
      return { session: { kind: "single", ctx }, rateKey: sha256(`${cred.s}|${cred.k}`) };
    }
    const auth = store.authenticateHash(cred.h);
    if (!auth) throw new HttpError(401, "Invalid or expired access token", "invalid_token");
    return { session: sessionFromKey(auth, registry, req, leadId), rateKey: cred.h };
  }

  // Per-request Kommo credentials
  const subdomain = sessionParam(req, "subdomain", "x-kommo-subdomain");
  if (subdomain !== undefined) {
    if (!access.enabled) throw new HttpError(403, "This server does not accept Kommo credentials in the request (ALLOW_REQUEST_CREDENTIALS=false)");
    const kommoToken = req.header("x-kommo-token")?.trim() || (bearer && !bearer.startsWith("kmcp") ? bearer : undefined);
    if (access.required && !access.check(xApiKey ?? (bearer?.startsWith("kmcp_") ? bearer : undefined))) {
      throw new HttpError(401, "Invalid or missing server access key (send it as x-api-key)");
    }
    if (!kommoToken) throw new HttpError(401, "Missing Kommo token: send X-Kommo-Token (or Authorization: Bearer <token>)");
    const ctx = await connectWithKommoCredentials(registry, subdomain, kommoToken, (q, h) => sessionParam(req, q, h), leadId);
    return { session: { kind: "single", ctx }, rateKey: sha256(`${ctx.runtime.tenant.subdomain}|${kommoToken}`) };
  }

  // tenants.json keys
  const key = bearer ?? xApiKey;
  const auth = key ? store.authenticate(key) : undefined;
  if (!auth) {
    if (key?.startsWith("eyJ")) {
      throw new HttpError(401, "That looks like a Kommo token: also send the account subdomain (?subdomain= or X-Kommo-Subdomain)");
    }
    throw new HttpError(401, "Invalid or missing credentials: send the Kommo subdomain and token, or a server API key");
  }
  return { session: sessionFromKey(auth, registry, req, leadId), rateKey: sha256(key!) };
}

function sessionFromKey(auth: AuthResult, registry: RuntimeRegistry, req: Request, leadId: number | undefined): Session {
  const account = sessionParam(req, "account", "x-kommo-account");
  if (auth.kind === "tenant") {
    if (account && account !== auth.tenant.id) throw new HttpError(403, "This API key has no access to that account");
    return { kind: "single", ctx: registry.context(auth.tenant, auth.apiKey, leadId) };
  }
  if (account) {
    const tenant = auth.tenants.find((t) => t.id === account);
    if (!tenant) throw new HttpError(403, `The partner key has no access to account "${account}"`);
    return { kind: "single", ctx: registry.context(tenant, auth.partner, leadId) };
  }
  if (leadId !== undefined) throw new HttpError(400, "To bind the session to a lead with a partner key, also give account");
  return { kind: "multi", actor: auth.partner.label, toolsets: new Set(auth.partner.toolsets), tenants: auth.tenants, registry };
}

export function createApp(store: TenantStore, registry: RuntimeRegistry, security: Partial<HttpSecurityOptions> = {}) {
  const sec = { ...DEFAULT_SECURITY, ...security };
  const app = express();
  app.disable("x-powered-by");
  app.set("trust proxy", sec.trustProxy);
  const perKey = new WindowLimiter(sec.inboundRpmPerKey, 60_000);
  const authFails = new WindowLimiter(sec.authFailsPerMin, 60_000);
  const allowedOrigins = new Set(sec.allowedOrigins.map((o) => o.replace(/\/+$/, "").toLowerCase()));
  const oauth = sec.oauth;
  const access = sec.requestCredentials ?? new RequestCredentialsAccess(true);
  // The OAuth consent page posts from the server's own origin
  if (oauth) allowedOrigins.add(oauth.opts.publicUrl.origin.toLowerCase());
  const resourceMetadataUrl = oauth ? getOAuthProtectedResourceMetadataUrl(oauth.resourceUrl) : undefined;

  // Defensive headers: responses with client data are never cached or rendered as HTML
  app.use((_req, res, next) => {
    res.set({ "X-Content-Type-Options": "nosniff", "Cache-Control": "no-store", "Referrer-Policy": "no-referrer", "X-Frame-Options": "DENY" });
    next();
  });

  // Origin validation (DNS rebinding / browser CSRF). Non-browser clients send no Origin.
  app.use((req, res, next) => {
    const origin = req.header("origin");
    // The admin page posts from the server's own host (its routes check the session themselves)
    const adminSameHost = !!sec.adminToken && req.path.startsWith("/admin") && sameHostOrigin(req);
    if (origin && !adminSameHost && !allowedOrigins.has(origin.replace(/\/+$/, "").toLowerCase())) {
      log.warn("origin rejected", { origin, ip: req.ip, path: req.path });
      res.status(403).json({ jsonrpc: "2.0", error: { code: -32001, message: "Origin not allowed" }, id: null });
      return;
    }
    next();
  });

  // The body is read AFTER authentication: without a valid API key not a single byte of JSON is parsed.
  // The limit is large to allow base64 attachments; the per-key rate limit stops abuse.
  const json = express.json({ limit: `${sec.maxBodyMb}mb` });

  // Public: only says the server is alive (no client data)
  app.get("/health", (_req, res) => {
    res.json({ ok: true, name: SERVER_NAME, version: SERVER_VERSION });
  });

  // Admin page + API for access keys (only with ADMIN_TOKEN)
  if (sec.adminToken) mountAdmin(app, { token: sec.adminToken, keys: access.keys, authFails });

  const reject = (res: Response, status: number, message: string, retryMs?: number, oauthError?: string) => {
    if (retryMs) res.set("Retry-After", String(Math.ceil(retryMs / 1000)));
    // Tells MCP clients where to start the OAuth flow (RFC 9728)
    if (status === 401 && resourceMetadataUrl) {
      res.set("WWW-Authenticate", `Bearer${oauthError ? ` error="${oauthError}",` : ""} resource_metadata="${resourceMetadataUrl}"`);
    }
    res.status(status).json({ jsonrpc: "2.0", error: { code: -32001, message }, id: null });
  };

  const auth = async (req: Request, res: Response, next: NextFunction) => {
    const ip = req.ip ?? "?";
    let rateKey: string;
    try {
      const built = await buildSession(store, registry, req, { oauth, access });
      req.session = built.session;
      rateKey = built.rateKey;
    } catch (e) {
      const status = e instanceof HttpError ? e.status : 500;
      if (status === 401) {
        const wait = authFails.hit(ip);
        log.warn("authentication failed", { ip, path: req.path });
        if (wait) return reject(res, 429, "Too many failed attempts; wait and try again", wait);
      }
      if (status === 500) log.error("session error", { error: String(e) });
      return reject(res, status, status === 500 ? "Internal error" : (e as Error).message, undefined, e instanceof HttpError ? e.oauthError : undefined);
    }
    const wait = perKey.hit(rateKey);
    if (wait) {
      log.warn("inbound rate limit per API key", { ip, path: req.path });
      return reject(res, 429, `Too many requests with this API key (max ${sec.inboundRpmPerKey}/min)`, wait);
    }
    next();
  };

  // ───────────── OAuth 2.1 (optional, enabled with PUBLIC_URL) ─────────────
  if (oauth) {
    app.use(
      mcpAuthRouter({
        provider: oauth,
        issuerUrl: oauth.opts.publicUrl,
        resourceServerUrl: oauth.resourceUrl,
        resourceName: "Kommo MCP",
        clientRegistrationOptions: { clientSecretExpirySeconds: 0 },
      }),
    );

    // Consent form: Kommo credentials or an API key, or cancel
    app.post("/oauth/approve", express.urlencoded({ extended: false, limit: "16kb" }), async (req, res) => {
      const ip = req.ip ?? "?";
      const body = (req.body ?? {}) as Record<string, unknown>;
      const requestId = typeof body.request === "string" ? body.request : "";
      const pending = oauth.pendingRequest(requestId);
      if (!pending) {
        res.status(400).type("text/plain").send("This authorization request expired. Start the connection again from your MCP client.");
        return;
      }
      if (body.action === "deny") {
        oauth.dropRequest(requestId);
        const url = new URL(pending.params.redirectUri);
        url.searchParams.set("error", "access_denied");
        if (pending.params.state !== undefined) url.searchParams.set("state", pending.params.state);
        res.redirect(302, url.href);
        return;
      }
      const values: Record<string, string> = {};
      for (const k of ["subdomain", "template_id", "bot_id"]) if (typeof body[k] === "string") values[k] = (body[k] as string).slice(0, 200);
      const page = { requestId, client: pending.client, redirectUri: pending.params.redirectUri, hooks: oauth.hooks, values };
      const wait = authFails.peek(ip);
      if (wait) {
        sendConsentPage(res, { ...page, error: "Too many failed attempts. Wait a minute and try again.", status: 429 });
        return;
      }
      const result = await oauth.approve(requestId, body);
      if ("error" in result) {
        if (result.status === 401) authFails.hit(ip);
        log.warn("OAuth consent failed", { ip, reason: result.error });
        sendConsentPage(res, { ...page, error: result.error, status: result.status });
        return;
      }
      res.redirect(302, result.redirect);
    });
  }

  // Queue and limiter status (only this key's accounts)
  app.get("/api/v1/status", auth, (req, res) => {
    const s = req.session!;
    const ids = new Set(s.kind === "single" ? [s.ctx.runtime.tenant.id] : s.tenants.map((t) => t.id));
    const all = registry.stats();
    res.json({ globalQueued: all.globalQueued, globalPausedMs: all.globalPausedMs, tenants: all.tenants.filter((t) => ids.has(t.id)) });
  });

  // ───────────── MCP (Streamable HTTP, stateless) ─────────────
  app.post("/mcp", auth, json, async (req, res) => {
    const server = createMcpServer(req.session!);
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    res.on("close", () => {
      void transport.close();
      void server.close();
    });
    try {
      await server.connect(transport);
      cleanToolCallBody(req.body);
      await transport.handleRequest(req, res, req.body);
    } catch (e) {
      log.error("error in /mcp", { error: String(e) });
      if (!res.headersSent) {
        res.status(500).json({ jsonrpc: "2.0", error: { code: -32603, message: "Internal error" }, id: null });
      }
    }
  });
  const methodNotAllowed = (_req: Request, res: Response) => {
    res.status(405).set("Allow", "POST").json({ jsonrpc: "2.0", error: { code: -32000, message: "Method not allowed (stateless server)" }, id: null });
  };
  app.get("/mcp", methodNotAllowed);
  app.delete("/mcp", methodNotAllowed);

  // ───────────── REST (for deterministic n8n steps, no AI) ─────────────
  app.get("/api/v1/tools", auth, (req, res) => {
    res.json(toolsForSession(req.session!).map((t) => ({ name: t.name, title: t.title, description: t.description })));
  });

  app.post("/api/v1/tools/:name", auth, json, async (req, res) => {
    const session = req.session!;
    const tool = toolsForSession(session).find((t) => t.name === req.params.name);
    if (!tool) {
      res.status(404).json({ ok: false, error: { code: "NOT_FOUND", message: `Tool "${req.params.name}" does not exist or is not enabled for this API key.` } });
      return;
    }
    let body = (req.body ?? {}) as Record<string, unknown>;
    // Binary files: multipart/form-data (e.g. n8n HTTP Request → Form-Data → n8n Binary File)
    let files: Map<string, BinaryFile> | undefined;
    if (req.is("multipart/form-data")) {
      if (tool.name !== "send_message") {
        res.status(415).json({ ok: false, error: { code: "VALIDATION", message: "multipart/form-data is only accepted by send_message." } });
        return;
      }
      try {
        const form = await parseMultipart(req, sec.maxBodyMb * 1048576);
        files = form.files;
        body = shapeSendMessageForm(form.fields, form.files);
        const unused = unreferencedFiles(body, files);
        if (unused.length) {
          res.status(400).json({ ok: false, error: { code: "VALIDATION", message: `Uploaded file(s) not referenced by any message: ${unused.join(", ")}. Use "attachment": { "file": "<field name>" }.` } });
          return;
        }
      } catch (e) {
        const status = e instanceof MultipartError ? e.status : 400;
        res.status(status).json({ ok: false, error: { code: "VALIDATION", message: (e as Error).message } });
        return;
      }
    }
    let ctx;
    if (session.kind === "single") {
      ctx = session.ctx;
    } else {
      try {
        // Kommo webhooks: without account, it is taken from the webhook's own subdomain
        let account = body.account;
        if (account === undefined && tool.name === "get_incoming_message_context" && body.payload && typeof body.payload === "object") {
          const sub = parseIncomingWebhook(body.payload).subdomain?.toLowerCase();
          account = session.tenants.find((t) => t.subdomain.toLowerCase() === sub)?.id ?? `(subdomain ${sub ?? "unknown"})`;
        }
        ctx = resolveAccount(session, account);
      } catch (e) {
        const err = toToolError(e);
        res.status(400).json({ ok: false, error: { code: err.code, message: err.message } });
        return;
      }
      const { account: _a, ...rest } = body;
      body = rest;
    }
    const result = await runTool(tool, files ? { ...ctx, files } : ctx, body);
    const payload = result.structuredContent as { ok: boolean; error?: { code: string } };
    res.status(payload.ok ? 200 : httpStatusFor(payload.error?.code)).json(payload);
  });

  app.use((_req: Request, res: Response) => {
    res.status(404).json({ ok: false, error: { code: "NOT_FOUND", message: "Route not found" } });
  });

  // Final handler: never returns stack traces or HTML (malformed JSON, body too large, unexpected errors)
  app.use((err: unknown, req: Request, res: Response, _next: NextFunction) => {
    const e = err as { status?: number; type?: string; message?: string };
    const status = typeof e.status === "number" && e.status >= 400 && e.status < 500 ? e.status : 500;
    const message =
      e.type === "entity.parse.failed" ? "Invalid JSON" :
      e.type === "entity.too.large" ? "Body too large" :
      status === 500 ? "Internal error" : "Invalid request";
    if (status === 500) log.error("unhandled error", { path: req.path, error: String(e.message ?? err) });
    if (!res.headersSent) res.status(status).json({ jsonrpc: "2.0", error: { code: status === 500 ? -32603 : -32700, message }, id: null });
  });

  return app;
}

function httpStatusFor(code?: string): number {
  switch (code) {
    case "VALIDATION":
    case "AMBIGUOUS":
      return 400;
    case "NOT_FOUND":
      return 404;
    case "POLICY":
      return 403;
    case "GUARD_FAILED":
    case "CONFLICT":
      return 409;
    case "RATE_LIMITED":
    case "BLOCKED":
      return 429;
    case "UNAUTHORIZED":
      return 502;
    default:
      return 500;
  }
}
