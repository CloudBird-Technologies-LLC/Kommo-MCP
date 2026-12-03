/**
 * OAuth 2.1 authorization server for MCP clients that only take a URL
 * (claude.ai / Claude Desktop custom connectors, `codex mcp login`, MCP Inspector…).
 *
 * Stateless: the server keeps nothing on disk. Client registrations and tokens are sealed (AES-256-GCM with
 * OAUTH_SECRET) and carry their own data. On the consent page the user enters either:
 *   - their Kommo subdomain + long-lived token (+ the server access key, if the server requires one), or
 *   - a server API key from tenants.json (when the server has any).
 * The issued token then acts exactly like those credentials sent by a header.
 *
 * Only pending consent requests and authorization codes live in memory, for a few minutes.
 */
import { randomBytes } from "node:crypto";
import type { Response } from "express";
import type { OAuthRegisteredClientsStore } from "@modelcontextprotocol/sdk/server/auth/clients.js";
import { InvalidGrantError, InvalidTargetError, InvalidTokenError } from "@modelcontextprotocol/sdk/server/auth/errors.js";
import type { AuthorizationParams, OAuthServerProvider } from "@modelcontextprotocol/sdk/server/auth/provider.js";
import type { AuthInfo } from "@modelcontextprotocol/sdk/server/auth/types.js";
import type { OAuthClientInformationFull, OAuthTokens } from "@modelcontextprotocol/sdk/shared/auth.js";
import { log } from "../logger.js";
import { sha256, type TenantStore } from "../tenants/store.js";
import { Sealer } from "./crypto.js";

export const ACCESS_PREFIX = "kmcpat_";
const REFRESH_PREFIX = "kmcprt_";
const CLIENT_PREFIX = "kmcpc_";
const CODE_TTL_MS = 5 * 60_000;
const PENDING_TTL_MS = 10 * 60_000;
const MAX_PENDING = 500;
const MAX_CODES = 1000;

/** What a token stands for. */
export type Credential =
  /** A tenants.json key, by its sha256. */
  | { t: "key"; h: string }
  /** Kommo credentials (s = subdomain, k = token, p = settings such as template_id), a = access key hash. */
  | { t: "kommo"; s: string; k: string; p?: Record<string, string>; a?: string };

interface TokenPayload {
  typ: "at" | "rt";
  cid: string;
  exp: number;
  cred: Credential;
  scope?: string[];
  res?: string;
}

export interface OAuthOptions {
  /** Public base URL of the server (issuer), e.g. https://mcp.example.com */
  publicUrl: URL;
  /** Secret used to seal tokens. Without it, tokens stop working when the server restarts. */
  secret?: string;
  accessTtlSec: number;
  refreshTtlSec: number;
}

export interface OAuthHooks {
  /** The server has tenants.json API keys (shows the "server API key" option). */
  apiKeys: boolean;
  /** Per-request Kommo credentials are allowed (shows the subdomain + token option). */
  kommo: boolean;
  /** An access key is required together with Kommo credentials. */
  accessRequired: boolean;
  /** Returns the key's sha256 if it is a valid access key. */
  checkAccessKey(key: string): string | undefined;
  /** Whether an access key hash is still accepted (lets the operator revoke it). */
  accessKeyHashValid(hash: string): boolean;
  /** Checks the Kommo credentials against Kommo; throws an Error with a user-facing message if they fail. */
  verifyKommo(subdomain: string, token: string, params: Record<string, string>): Promise<void>;
}

interface PendingRequest {
  client: OAuthClientInformationFull;
  params: AuthorizationParams;
  expires: number;
}

interface IssuedCode {
  clientId: string;
  cred: Credential;
  params: AuthorizationParams;
  expires: number;
}

const nowSec = () => Math.floor(Date.now() / 1000);

export function escapeHtml(s: string): string {
  return s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
}

const str = (v: unknown) => (typeof v === "string" ? v.trim() : "");

export class KommoOAuthProvider implements OAuthServerProvider {
  private readonly sealer: Sealer;
  private pending = new Map<string, PendingRequest>();
  private codes = new Map<string, IssuedCode>();

  constructor(
    private readonly store: TenantStore,
    readonly opts: OAuthOptions,
    readonly hooks: OAuthHooks,
  ) {
    this.sealer = new Sealer(opts.secret);
  }

  /** Resource identifier of the MCP endpoint (RFC 8707). */
  get resourceUrl(): URL {
    return new URL("/mcp", this.opts.publicUrl);
  }

  private prune() {
    const ms = Date.now();
    for (const [id, p] of this.pending) if (p.expires <= ms) this.pending.delete(id);
    for (const [c, v] of this.codes) if (v.expires <= ms) this.codes.delete(c);
  }

  // ───────────── clients (dynamic registration, sealed into the client_id) ─────────────

  get clientsStore(): OAuthRegisteredClientsStore {
    return {
      getClient: (id: string) => {
        if (!id.startsWith(CLIENT_PREFIX)) return undefined;
        const info = this.sealer.open<OAuthClientInformationFull>(id.slice(CLIENT_PREFIX.length));
        return info ? { ...info, client_id: id } : undefined;
      },
      registerClient: (client) => {
        const { client_id: _ignored, ...rest } = client as OAuthClientInformationFull;
        const full = { ...rest, client_id: CLIENT_PREFIX + this.sealer.seal(rest) } as OAuthClientInformationFull;
        log.info("OAuth client registered", { client: full.client_name ?? "(unnamed)" });
        return full;
      },
    };
  }

  // ───────────── authorization (consent page) ─────────────

  async authorize(client: OAuthClientInformationFull, params: AuthorizationParams, res: Response): Promise<void> {
    this.prune();
    if (params.resource && params.resource.origin !== this.opts.publicUrl.origin) {
      throw new InvalidTargetError("The resource does not belong to this server");
    }
    if (this.pending.size >= MAX_PENDING) {
      const oldest = this.pending.keys().next().value;
      if (oldest) this.pending.delete(oldest);
    }
    const requestId = randomBytes(24).toString("base64url");
    this.pending.set(requestId, { client, params, expires: Date.now() + PENDING_TTL_MS });
    sendConsentPage(res, { requestId, client, redirectUri: params.redirectUri, hooks: this.hooks });
  }

  /** Looks up a pending consent request (does not consume it). */
  pendingRequest(requestId: string): PendingRequest | undefined {
    const p = this.pending.get(requestId);
    if (!p || p.expires <= Date.now()) return undefined;
    return p;
  }

  dropRequest(requestId: string) {
    this.pending.delete(requestId);
  }

  /**
   * Handles the consent form. Returns the redirect URL with the code, or an error message to show
   * (the request stays pending so the user can retry).
   */
  async approve(requestId: string, form: Record<string, unknown>): Promise<{ redirect: string } | { error: string; status: number }> {
    const p = this.pendingRequest(requestId);
    if (!p) return { error: "This authorization request expired. Start the connection again from your MCP client.", status: 400 };

    let cred: Credential | undefined;
    const subdomain = str(form.subdomain);
    const kommoToken = str(form.kommo_token);
    const apiKey = str(form.api_key);
    if (this.hooks.kommo && (subdomain || kommoToken)) {
      if (!subdomain || !kommoToken) return { error: "Enter both the Kommo subdomain and the token.", status: 400 };
      let a: string | undefined;
      if (this.hooks.accessRequired) {
        a = this.hooks.checkAccessKey(str(form.access_key));
        if (!a) return { error: "The server access key is not valid.", status: 401 };
      }
      const settings: Record<string, string> = {};
      for (const k of ["template_id", "bot_id"] as const) if (str(form[k])) settings[k] = str(form[k]);
      try {
        await this.hooks.verifyKommo(subdomain, kommoToken, settings);
      } catch (e) {
        return { error: (e as Error).message, status: 401 };
      }
      cred = { t: "kommo", s: subdomain, k: kommoToken, ...(Object.keys(settings).length ? { p: settings } : {}), ...(a ? { a } : {}) };
    } else if (this.hooks.apiKeys && apiKey) {
      if (!this.store.authenticate(apiKey)) return { error: "That API key is not valid.", status: 401 };
      cred = { t: "key", h: sha256(apiKey) };
    } else {
      return { error: this.hooks.kommo ? "Enter your Kommo subdomain and token." : "Enter your API key.", status: 400 };
    }

    this.pending.delete(requestId);
    this.prune();
    if (this.codes.size >= MAX_CODES) {
      const oldest = this.codes.keys().next().value;
      if (oldest) this.codes.delete(oldest);
    }
    const code = randomBytes(32).toString("base64url");
    this.codes.set(code, { clientId: p.client.client_id, cred, params: p.params, expires: Date.now() + CODE_TTL_MS });
    const url = new URL(p.params.redirectUri);
    url.searchParams.set("code", code);
    if (p.params.state !== undefined) url.searchParams.set("state", p.params.state);
    log.info("OAuth access approved", { client: p.client.client_name ?? "(unnamed)", via: cred.t === "kommo" ? `kommo:${cred.s}` : "api key" });
    return { redirect: url.href };
  }

  async challengeForAuthorizationCode(client: OAuthClientInformationFull, code: string): Promise<string> {
    const c = this.codes.get(code);
    if (!c || c.expires <= Date.now() || c.clientId !== client.client_id) throw new InvalidGrantError("Invalid or expired authorization code");
    return c.params.codeChallenge;
  }

  async exchangeAuthorizationCode(client: OAuthClientInformationFull, code: string, _verifier?: string, redirectUri?: string, resource?: URL): Promise<OAuthTokens> {
    const c = this.codes.get(code);
    this.codes.delete(code); // single use
    if (!c || c.expires <= Date.now() || c.clientId !== client.client_id) throw new InvalidGrantError("Invalid or expired authorization code");
    if (redirectUri !== undefined && redirectUri !== c.params.redirectUri) throw new InvalidGrantError("redirect_uri does not match the authorization request");
    if (resource && c.params.resource && resource.href !== c.params.resource.href) throw new InvalidGrantError("resource does not match the authorization request");
    return this.issue(client.client_id, c.cred, c.params.scopes ?? [], (resource ?? c.params.resource)?.href);
  }

  async exchangeRefreshToken(client: OAuthClientInformationFull, refreshToken: string, scopes?: string[], resource?: URL): Promise<OAuthTokens> {
    const t = this.openToken(refreshToken, REFRESH_PREFIX, "rt");
    if (!t || t.cid !== client.client_id) throw new InvalidGrantError("Invalid or expired refresh token");
    if (!this.credentialStillValid(t.cred)) throw new InvalidGrantError("The key behind this authorization was revoked");
    return this.issue(client.client_id, t.cred, scopes?.length ? scopes : (t.scope ?? []), resource?.href ?? t.res);
  }

  private issue(cid: string, cred: Credential, scope: string[], res?: string): OAuthTokens {
    const now = nowSec();
    const base = { cid, cred, ...(scope.length ? { scope } : {}), ...(res ? { res } : {}) };
    const access = ACCESS_PREFIX + this.sealer.seal({ ...base, typ: "at", exp: now + this.opts.accessTtlSec } satisfies TokenPayload);
    const refresh = REFRESH_PREFIX + this.sealer.seal({ ...base, typ: "rt", exp: now + this.opts.refreshTtlSec } satisfies TokenPayload);
    return {
      access_token: access,
      token_type: "bearer",
      expires_in: this.opts.accessTtlSec,
      refresh_token: refresh,
      ...(scope.length ? { scope: scope.join(" ") } : {}),
    };
  }

  private openToken(token: string, prefix: string, typ: TokenPayload["typ"]): TokenPayload | undefined {
    if (!token.startsWith(prefix)) return undefined;
    const t = this.sealer.open<TokenPayload>(token.slice(prefix.length));
    if (!t || t.typ !== typ || typeof t.exp !== "number" || t.exp <= nowSec()) return undefined;
    return t;
  }

  private credentialStillValid(cred: Credential): boolean {
    if (cred.t === "key") return !!this.store.authenticateHash(cred.h);
    if (!this.hooks.kommo) return false;
    if (this.hooks.accessRequired) return !!cred.a && this.hooks.accessKeyHashValid(cred.a);
    return true;
  }

  /** The credential behind a valid access token, or undefined (expired, tampered, or revoked key). */
  credentialForAccessToken(accessToken: string): Credential | undefined {
    const t = this.openToken(accessToken, ACCESS_PREFIX, "at");
    if (!t || !this.credentialStillValid(t.cred)) return undefined;
    return t.cred;
  }

  async verifyAccessToken(accessToken: string): Promise<AuthInfo> {
    const t = this.openToken(accessToken, ACCESS_PREFIX, "at");
    if (!t || !this.credentialStillValid(t.cred)) throw new InvalidTokenError("Invalid or expired access token");
    return { token: accessToken, clientId: t.cid, scopes: t.scope ?? [], expiresAt: t.exp, ...(t.res ? { resource: new URL(t.res) } : {}) };
  }
}

// ───────────── consent page ─────────────

export function sendConsentPage(
  res: Response,
  o: {
    requestId: string;
    client: OAuthClientInformationFull;
    redirectUri: string;
    hooks: Pick<OAuthHooks, "apiKeys" | "kommo" | "accessRequired">;
    error?: string;
    status?: number;
    values?: Record<string, string>;
  },
) {
  const name = escapeHtml(o.client.client_name || "An MCP client");
  let host = o.redirectUri;
  try {
    host = new URL(o.redirectUri).host || o.redirectUri;
  } catch {
    /* keep the raw value */
  }
  const v = (k: string) => escapeHtml(o.values?.[k] ?? "");
  const kommo = o.hooks.kommo
    ? `<label for="subdomain">Kommo subdomain</label>
<input id="subdomain" name="subdomain" placeholder="yourcompany (from yourcompany.kommo.com)" value="${v("subdomain")}" autocomplete="off" spellcheck="false">
<label for="kommo_token">Kommo long-lived token</label>
<input id="kommo_token" name="kommo_token" type="password" autocomplete="off" spellcheck="false">
<details${v("template_id") || v("bot_id") ? " open" : ""}><summary>Messaging (optional): template and salesbot IDs</summary>
<label for="template_id">Template ID</label><input id="template_id" name="template_id" inputmode="numeric" value="${v("template_id")}">
<label for="bot_id">Salesbot ID</label><input id="bot_id" name="bot_id" inputmode="numeric" value="${v("bot_id")}">
</details>
${o.hooks.accessRequired ? `<label for="access_key">Server access key</label><input id="access_key" name="access_key" type="password" autocomplete="off" spellcheck="false">` : ""}`
    : "";
  const apiKey = o.hooks.apiKeys
    ? `${o.hooks.kommo ? `<p class="or">or, if this server gave you an API key</p>` : ""}
<label for="api_key">Server API key (<code>kmcp_…</code>)</label>
<input id="api_key" name="api_key" type="password" autocomplete="off" spellcheck="false">`
    : "";
  const html = `<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Connect to Kommo MCP</title>
<style>
body{font-family:system-ui,-apple-system,Segoe UI,Roboto,sans-serif;background:#f5f3ff;margin:0;display:flex;min-height:100vh;align-items:center;justify-content:center;color:#1f1147}
main{background:#fff;max-width:440px;width:100%;margin:16px;padding:28px;border-radius:14px;box-shadow:0 8px 30px rgba(76,29,149,.12)}
h1{font-size:20px;margin:0 0 6px}p{line-height:1.5;margin:8px 0;color:#4b3f72;font-size:14px}
label{display:block;font-weight:600;margin:14px 0 6px;font-size:14px}
input{width:100%;box-sizing:border-box;padding:10px 12px;border:1px solid #c4b5fd;border-radius:8px;font:inherit}
details{margin-top:12px;font-size:14px;color:#4b3f72}summary{cursor:pointer}
.or{text-align:center;margin-top:18px;font-size:13px}
.row{display:flex;gap:10px;margin-top:20px}button{flex:1;padding:10px;border-radius:8px;font:inherit;font-weight:600;cursor:pointer;border:1px solid #7c3aed}
.ok{background:#7c3aed;color:#fff}.no{background:#fff;color:#7c3aed}.err{background:#fef2f2;color:#b91c1c;padding:8px 10px;border-radius:8px;font-size:14px}
code{background:#f5f3ff;padding:1px 5px;border-radius:4px}
</style></head><body><main>
<h1>Connect to Kommo MCP</h1>
<p><strong>${name}</strong> wants to use Kommo tools through this server. It will return to <code>${escapeHtml(host)}</code>.</p>
<p>The connection keeps these credentials sealed inside its own token; the server does not store them.</p>
${o.error ? `<p class="err">${escapeHtml(o.error)}</p>` : ""}
<form method="post" action="/oauth/approve" autocomplete="off">
<input type="hidden" name="request" value="${escapeHtml(o.requestId)}">
${kommo}
${apiKey}
<div class="row"><button class="no" type="submit" name="action" value="deny" formnovalidate>Cancel</button><button class="ok" type="submit" name="action" value="approve">Connect</button></div>
</form></main></body></html>`;
  res
    .status(o.status ?? 200)
    .set({
      "Content-Type": "text/html; charset=utf-8",
      // Same-origin referrer so the browser sends a real Origin on the form POST (no-referrer would send "null")
      "Referrer-Policy": "same-origin",
      "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'",
    })
    .send(html);
}
