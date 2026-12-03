import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { AccessKeyStore } from "../src/auth/accessKeys.js";
import { createApp, RequestCredentialsAccess } from "../src/http.js";
import { sha256, TenantStore } from "../src/tenants/store.js";
import { setup } from "./helpers.js";

const KOMMO_TOKEN = "eyJ0eXAiOiJKV1QiLCJhbGciOiJSUzI1NiJ9.test-token";
const ADMIN_TOKEN = "admin-token-for-tests-0123456789";

const dir = mkdtempSync(join(tmpdir(), "kmcp-keys-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

describe("AccessKeyStore", () => {
  it("creates keys, stores only their hash, checks and revokes them", () => {
    const file = join(dir, "a.json");
    const store = new AccessKeyStore(file);
    expect(store.required).toBe(false);

    const { key, record } = store.create("n8n production");
    expect(key).toMatch(/^kmcp_[A-Za-z0-9_-]{43}$/);
    expect(record.sha256).toBe(sha256(key));
    expect(store.required).toBe(true);
    expect(store.check(key)).toBe(record.sha256);
    expect(store.check(key + "x")).toBeUndefined();
    expect(readFileSync(file, "utf8")).not.toContain(key);

    // A new instance (another process, e.g. the console command) sees the same keys
    expect(new AccessKeyStore(file).check(key)).toBe(record.sha256);

    expect(store.revoke("nope")).toBe(false);
    expect(store.revoke(record.id)).toBe(true);
    expect(store.check(key)).toBeUndefined();
    expect(store.required).toBe(false);
  });

  it("picks up keys created by another process without a restart", () => {
    const file = join(dir, "b.json");
    const server = new AccessKeyStore(file);
    const { key } = new AccessKeyStore(file).create("console");
    const now = Date.now();
    const spy = vi.spyOn(Date, "now").mockReturnValue(now + 5000);
    try {
      expect(server.check(key)).toBeTruthy();
    } finally {
      spy.mockRestore();
    }
  });

  it("rejects bad labels; keys from ACCESS_KEYS work but cannot be revoked", () => {
    const envKey = "kmcp_env_key_for_tests_123456789";
    const store = new AccessKeyStore(undefined, [sha256(envKey)]);
    expect(() => store.create("")).toThrow();
    expect(() => store.create("<script>")).toThrow();
    expect(store.required).toBe(true);
    expect(store.check(envKey)).toBeTruthy();
    expect(store.revoke("env1")).toBe(false);
    expect(store.list()[0]).toMatchObject({ id: "env1", source: "env" });
  });
});

function server(adminToken?: string) {
  const { registry } = setup();
  const keys = new AccessKeyStore(join(dir, `srv-${Math.random().toString(36).slice(2)}.json`));
  const s = createApp(new TenantStore([]), registry, { requestCredentials: new RequestCredentialsAccess(true, keys), adminToken }).listen(0);
  return { s, keys, base: () => `http://127.0.0.1:${(s.address() as AddressInfo).port}` };
}

async function mcp(base: string, headers: Record<string, string> = {}) {
  const res = await fetch(`${base}/mcp?subdomain=demo`, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json, text/event-stream", "x-kommo-token": KOMMO_TOKEN, ...headers },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
  });
  return res.status;
}

describe("admin API (/admin/api/keys)", () => {
  const srv = server(ADMIN_TOKEN);
  let base = "";
  const api = (path: string, init: RequestInit & { token?: string } = {}) =>
    fetch(`${base}/admin/api${path}`, {
      ...init,
      headers: { "content-type": "application/json", authorization: `Bearer ${init.token ?? ADMIN_TOKEN}`, ...(init.headers as Record<string, string>) },
    });
  beforeAll(async () => {
    await new Promise((r) => (srv.s.listening ? r(undefined) : srv.s.once("listening", r)));
    base = srv.base();
  });
  afterAll(() => srv.s.close());

  it("wrong admin token → 401", async () => {
    expect((await api("/keys", { token: "wrong-token-wrong-token-xx" })).status).toBe(401);
  });

  it("open until the first key exists; then the key is required; revoking applies at once", async () => {
    expect(await mcp(base)).toBe(200);

    const created = await api("/keys", { method: "POST", body: JSON.stringify({ label: "codex" }) });
    expect(created.status).toBe(201);
    const body = (await created.json()) as { key: string; id: string };
    expect(body.key).toMatch(/^kmcp_/);

    expect(await mcp(base)).toBe(401);
    expect(await mcp(base, { "x-api-key": body.key })).toBe(200);

    const list = (await (await api("/keys")).json()) as { required: boolean; keys: Array<Record<string, unknown>> };
    expect(list.required).toBe(true);
    expect(list.keys).toHaveLength(1);
    expect(JSON.stringify(list)).not.toContain(body.key);
    expect(JSON.stringify(list)).not.toContain(sha256(body.key));

    expect((await api(`/keys/${body.id}`, { method: "DELETE" })).status).toBe(200);
    expect(await mcp(base, { "x-api-key": body.key })).toBe(200); // no keys left → open again
    expect((await api(`/keys/${body.id}`, { method: "DELETE" })).status).toBe(404);
  });

  it("invalid label → 400", async () => {
    expect((await api("/keys", { method: "POST", body: JSON.stringify({ label: "" }) })).status).toBe(400);
  });
});

describe("admin page (/admin)", () => {
  const srv = server(ADMIN_TOKEN);
  let base = "";
  let origin = "";
  beforeAll(async () => {
    await new Promise((r) => (srv.s.listening ? r(undefined) : srv.s.once("listening", r)));
    base = srv.base();
    origin = base;
  });
  afterAll(() => srv.s.close());

  const post = (path: string, form: Record<string, string>, headers: Record<string, string> = {}) =>
    fetch(`${base}${path}`, {
      method: "POST",
      redirect: "manual",
      headers: { "content-type": "application/x-www-form-urlencoded", origin, ...headers },
      body: new URLSearchParams(form).toString(),
    });

  it("login, create a key (shown once), revoke it, and reject other sites", async () => {
    const login = await fetch(`${base}/admin`);
    expect(login.status).toBe(200);
    expect(await login.text()).toContain("Admin token");

    expect((await post("/admin/login", { token: "wrong" })).status).toBe(401);
    expect((await post("/admin/login", { token: ADMIN_TOKEN }, { origin: "https://evil.example" })).status).toBe(403);

    const ok = await post("/admin/login", { token: ADMIN_TOKEN });
    expect(ok.status).toBe(303);
    const setCookie = ok.headers.get("set-cookie")!;
    expect(setCookie).toMatch(/HttpOnly/);
    expect(setCookie).toMatch(/SameSite=Strict/);
    const cookie = setCookie.split(";")[0]!;

    const page = await fetch(`${base}/admin`, { headers: { cookie } });
    expect(await page.text()).toContain("Create a key");

    // Without a session, or from another site, nothing is created
    expect((await post("/admin/keys", { label: "x" })).status).toBe(303);
    expect((await post("/admin/keys", { label: "x" }, { cookie, origin: "https://evil.example" })).status).toBe(403);
    expect(srv.keys.list()).toHaveLength(0);

    const created = await post("/admin/keys", { label: "n8n" }, { cookie });
    expect(created.status).toBe(200);
    const html = await created.text();
    const key = /value="(kmcp_[A-Za-z0-9_-]+)"/.exec(html)?.[1];
    expect(key).toBeTruthy();
    expect(srv.keys.check(key)).toBeTruthy();

    // The listing never shows the key again
    expect(await (await fetch(`${base}/admin`, { headers: { cookie } })).text()).not.toContain(key!);

    const id = srv.keys.list()[0]!.id;
    const revoked = await post(`/admin/keys/${id}/revoke`, {}, { cookie });
    expect(revoked.status).toBe(303);
    expect(srv.keys.check(key)).toBeUndefined();
  });

  it("disabled without ADMIN_TOKEN", async () => {
    const off = server();
    await new Promise((r) => (off.s.listening ? r(undefined) : off.s.once("listening", r)));
    try {
      expect((await fetch(`${off.base()}/admin`)).status).toBe(404);
      expect((await fetch(`${off.base()}/admin/api/keys`, { headers: { authorization: `Bearer ${ADMIN_TOKEN}` } })).status).toBe(404);
    } finally {
      off.s.close();
    }
  });
});
