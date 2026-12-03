import { createHash, randomBytes } from "node:crypto";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { KommoOAuthProvider, type OAuthHooks } from "../src/auth/oauth.js";
import { connectWithKommoCredentials, createApp, RequestCredentialsAccess } from "../src/http.js";
import { sha256, TenantStore } from "../src/tenants/store.js";
import { setup } from "./helpers.js";

const KEY = "kmcp_test_key_oauth_full_123456";
const KEY_READ = "kmcp_test_key_oauth_read_123456";
const KOMMO_TOKEN = "eyJ0eXAiOiJKV1QiLCJhbGciOiJSUzI1NiJ9.oauth-test-token";
const SECRET = "test-secret-test-secret-test-secret-1234";
const REDIRECT = "http://127.0.0.1:9/callback";

let base = "";
let server: Server;
let store: TenantStore;
let hooks: OAuthHooks;
let registry: ReturnType<typeof setup>["registry"];

const provider = (secret = SECRET) =>
  new KommoOAuthProvider(store, { publicUrl: new URL(`${base}/`), secret, accessTtlSec: 3600, refreshTtlSec: 86400 }, hooks);

beforeAll(async () => {
  const s = setup();
  registry = s.registry;
  store = new TenantStore([
    {
      ...s.tenant,
      apiKeys: [
        { label: "oauth-full", sha256: sha256(KEY), toolsets: ["read", "write", "messaging", "bots"] },
        { label: "oauth-read", sha256: sha256(KEY_READ), toolsets: ["read"] },
      ],
    },
  ]);
  const access = new RequestCredentialsAccess(true);
  hooks = {
    apiKeys: true,
    kommo: true,
    accessRequired: false,
    checkAccessKey: (k) => access.check(k),
    accessKeyHashValid: (h) => access.hashValid(h),
    verifyKommo: async (sub, token, params) => {
      await connectWithKommoCredentials(registry, sub, token, (q) => params[q]);
    },
  };
  // Listen first: the issuer URL needs the port
  let app: ReturnType<typeof createApp> | undefined;
  server = createServer((req, res) => app!(req, res));
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  app = createApp(store, registry, { oauth: provider(), authFailsPerMin: 5, requestCredentials: access });
});
afterAll(() => server.close());

const b64url = (b: Buffer) => b.toString("base64url");

async function register() {
  const res = await fetch(`${base}/register`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ client_name: "Test <Client>", redirect_uris: [REDIRECT], token_endpoint_auth_method: "none" }),
  });
  expect(res.status).toBe(201);
  return (await res.json()) as { client_id: string };
}

async function startAuthorize(clientId: string, challenge: string, state = "xyz") {
  const q = new URLSearchParams({
    response_type: "code",
    client_id: clientId,
    redirect_uri: REDIRECT,
    code_challenge: challenge,
    code_challenge_method: "S256",
    state,
    resource: `${base}/mcp`,
  });
  const res = await fetch(`${base}/authorize?${q}`, { redirect: "manual" });
  expect(res.status).toBe(200);
  const html = await res.text();
  const requestId = /name="request" value="([^"]+)"/.exec(html)?.[1];
  expect(requestId).toBeTruthy();
  return { html, requestId: requestId!, headers: res.headers };
}

function approve(requestId: string, form: Record<string, string>) {
  return fetch(`${base}/oauth/approve`, {
    method: "POST",
    redirect: "manual",
    headers: { "content-type": "application/x-www-form-urlencoded", origin: base },
    body: new URLSearchParams({ request: requestId, action: "approve", ...form }),
  });
}

async function token(params: Record<string, string>) {
  const res = await fetch(`${base}/token`, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams(params) });
  return { status: res.status, body: (await res.json()) as any };
}

async function rpc(bearer: string, method: string, query = "", params: unknown = {}) {
  const res = await fetch(`${base}/mcp${query}`, {
    method: "POST",
    headers: { authorization: `Bearer ${bearer}`, "content-type": "application/json", accept: "application/json, text/event-stream" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
  return { status: res.status, headers: res.headers, body: (await res.json()) as any };
}

async function fullFlow(form: Record<string, string>) {
  const { client_id } = await register();
  const verifier = b64url(randomBytes(32));
  const challenge = b64url(createHash("sha256").update(verifier).digest());
  const { requestId } = await startAuthorize(client_id, challenge);
  const res = await approve(requestId, form);
  expect(res.status).toBe(302);
  const loc = new URL(res.headers.get("location")!);
  expect(loc.searchParams.get("state")).toBe("xyz");
  const code = loc.searchParams.get("code")!;
  const t = await token({ grant_type: "authorization_code", code, code_verifier: verifier, client_id, redirect_uri: REDIRECT });
  expect(t.status).toBe(200);
  return { client_id, code, verifier, tokens: t.body as { access_token: string; refresh_token: string; expires_in: number } };
}

const names = (r: { body: any }) => r.body.result.tools.map((t: { name: string }) => t.name) as string[];

describe("OAuth 2.1 (stateless)", () => {
  it("publishes the discovery metadata", async () => {
    const as = (await (await fetch(`${base}/.well-known/oauth-authorization-server`)).json()) as any;
    expect(as.authorization_endpoint).toBe(`${base}/authorize`);
    expect(as.registration_endpoint).toBe(`${base}/register`);
    expect(as.code_challenge_methods_supported).toEqual(["S256"]);
    const prm = (await (await fetch(`${base}/.well-known/oauth-protected-resource/mcp`)).json()) as any;
    expect(prm.resource).toBe(`${base}/mcp`);
  });

  it("answers 401 with WWW-Authenticate pointing to the metadata", async () => {
    const r = await rpc("not-a-valid-key-xxxxxxxx", "tools/list");
    expect(r.status).toBe(401);
    expect(r.headers.get("www-authenticate")).toContain(`resource_metadata="${base}/.well-known/oauth-protected-resource/mcp"`);
  });

  it("consent page offers Kommo credentials and API key, escapes the client name, cannot be framed", async () => {
    const { client_id } = await register();
    const { html, headers } = await startAuthorize(client_id, b64url(randomBytes(32)));
    expect(html).toContain('name="subdomain"');
    expect(html).toContain('name="kommo_token"');
    expect(html).toContain('name="api_key"');
    expect(html).toContain("Test &lt;Client&gt;");
    expect(html).not.toContain("<Client>");
    expect(headers.get("content-security-policy")).toContain("frame-ancestors 'none'");
  });

  it("Kommo credentials → token that works like the headers (messaging from template/bot)", async () => {
    const { tokens } = await fullFlow({ subdomain: "demo", kommo_token: KOMMO_TOKEN, template_id: "501", bot_id: "901" });
    expect(tokens.access_token.startsWith("kmcpat_")).toBe(true);
    expect(tokens.access_token).not.toContain(KOMMO_TOKEN);
    const list = await rpc(tokens.access_token, "tools/list");
    expect(list.status).toBe(200);
    expect(names(list)).toContain("send_message");
    const call = await rpc(tokens.access_token, "tools/call", "?lead_id=100", { name: "get_lead_context", arguments: {} });
    expect(call.body.result.isError).toBeFalsy();
  });

  it("a Kommo token that Kommo rejects is refused on the consent page", async () => {
    const { client_id } = await register();
    const { requestId } = await startAuthorize(client_id, b64url(randomBytes(32)));
    const bad = await approve(requestId, { subdomain: "demo", kommo_token: "revoked-token-xxxxxxxxxxxxxxxx" });
    expect(bad.status).toBe(401);
    const html = await bad.text();
    expect(html).toContain("Kommo rejected the token");
    expect(html).toContain('value="demo"'); // keeps what the user typed (never the token)
    expect(html).not.toContain("revoked-token");
  });

  it("API key → token with that key's toolsets", async () => {
    const { tokens } = await fullFlow({ api_key: KEY_READ });
    const list = await rpc(tokens.access_token, "tools/list");
    expect(names(list)).toContain("get_lead_context");
    expect(names(list)).not.toContain("update_lead");
  });

  it("an invalid API key keeps the request open; then the right one works", async () => {
    const { client_id } = await register();
    const { requestId } = await startAuthorize(client_id, b64url(randomBytes(32)));
    const bad = await approve(requestId, { api_key: "kmcp_wrong_key_000000000000" });
    expect(bad.status).toBe(401);
    expect(await bad.text()).toContain("not valid");
    expect((await approve(requestId, { api_key: KEY })).status).toBe(302);
  });

  it("cancel redirects with access_denied", async () => {
    const { client_id } = await register();
    const { requestId } = await startAuthorize(client_id, b64url(randomBytes(32)));
    const res = await approve(requestId, { action: "deny" });
    const loc = new URL(res.headers.get("location")!);
    expect(loc.searchParams.get("error")).toBe("access_denied");
    expect(loc.searchParams.get("state")).toBe("xyz");
  });

  it("rejects a wrong PKCE verifier and reused codes", async () => {
    const { client_id, code, verifier } = await fullFlow({ api_key: KEY });
    expect((await token({ grant_type: "authorization_code", code, code_verifier: verifier, client_id, redirect_uri: REDIRECT })).status).toBe(400);

    const { client_id: c2 } = await register();
    const v = b64url(randomBytes(32));
    const { requestId } = await startAuthorize(c2, b64url(createHash("sha256").update(v).digest()));
    const loc = new URL((await approve(requestId, { api_key: KEY })).headers.get("location")!);
    const wrong = await token({ grant_type: "authorization_code", code: loc.searchParams.get("code")!, code_verifier: b64url(randomBytes(32)), client_id: c2, redirect_uri: REDIRECT });
    expect(wrong.status).toBe(400);
  });

  it("refresh tokens issue new access tokens; another client cannot use them", async () => {
    const { client_id, tokens } = await fullFlow({ subdomain: "demo", kommo_token: KOMMO_TOKEN });
    const r1 = await token({ grant_type: "refresh_token", refresh_token: tokens.refresh_token, client_id });
    expect(r1.status).toBe(200);
    expect((await rpc(r1.body.access_token, "tools/list")).status).toBe(200);
    const { client_id: other } = await register();
    expect((await token({ grant_type: "refresh_token", refresh_token: tokens.refresh_token, client_id: other })).status).toBe(400);
  });

  it("nothing is stored: a new server instance with the same secret accepts the token and the client", async () => {
    const { client_id, tokens } = await fullFlow({ subdomain: "demo", kommo_token: KOMMO_TOKEN });
    const restarted = provider();
    expect(restarted.credentialForAccessToken(tokens.access_token)).toMatchObject({ t: "kommo", s: "demo" });
    expect(await restarted.clientsStore.getClient(client_id)).toMatchObject({ redirect_uris: [REDIRECT] });
    const otherSecret = provider("another-secret-another-secret-123456");
    expect(otherSecret.credentialForAccessToken(tokens.access_token)).toBeUndefined();
    expect(await otherSecret.clientsStore.getClient(client_id)).toBeUndefined();
  });

  it("tampered or unknown access tokens get invalid_token", async () => {
    const { tokens } = await fullFlow({ api_key: KEY });
    const tampered = tokens.access_token.slice(0, -4) + (tokens.access_token.endsWith("AAAA") ? "BBBB" : "AAAA");
    for (const bad of [tampered, "kmcpat_unknown_token_value_123456"]) {
      const r = await rpc(bad, "tools/list");
      expect(r.status).toBe(401);
      expect(r.headers.get("www-authenticate")).toContain('error="invalid_token"');
    }
  });

  it("header credentials keep working next to OAuth", async () => {
    expect((await rpc(KEY, "tools/list")).status).toBe(200);
    const res = await fetch(`${base}/mcp?subdomain=demo`, {
      method: "POST",
      headers: { "x-kommo-token": KOMMO_TOKEN, "content-type": "application/json", accept: "application/json, text/event-stream" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
    });
    expect(res.status).toBe(200);
  });
});
