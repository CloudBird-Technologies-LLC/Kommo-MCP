import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApp } from "../src/http.js";
import { TenantStore, sha256 } from "../src/tenants/store.js";
import { setup } from "./helpers.js";

const KEY_FULL = "kmcp_test_key_full_access_123456";
const KEY_READ = "kmcp_test_key_read_only_1234567";
const KEY_PARTNER = "kmcp_test_key_partner_12345678";

let base = "";
let close: () => void;
let fakeKommo: ReturnType<typeof setup>["fake"];

beforeAll(async () => {
  const { registry, tenant, fake } = setup();
  fakeKommo = fake;
  const store = new TenantStore(
    [
      {
        ...tenant,
        apiKeys: [
          { label: "full", sha256: sha256(KEY_FULL), toolsets: ["read", "write", "messaging", "bots"] },
          { label: "lectura", sha256: sha256(KEY_READ), toolsets: ["read"] },
        ],
      },
    ],
    [{ label: "partner", sha256: sha256(KEY_PARTNER), toolsets: ["read", "write"], tenants: ["*"] }],
  );
  const server = createApp(store, registry).listen(0);
  await new Promise((r) => server.once("listening", r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  close = () => server.close();
});
afterAll(() => close());

async function rpc(key: string, method: string, params: unknown = {}, query = "") {
  const res = await fetch(`${base}/mcp${query}`, {
    method: "POST",
    headers: { authorization: `Bearer ${key}`, "content-type": "application/json", accept: "application/json, text/event-stream" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
  return { status: res.status, body: (await res.json()) as any };
}

describe("HTTP", () => {
  it("rejects without an API key", async () => {
    const r = await rpc("mala-key-xxxxxxxxxxxxxx", "tools/list");
    expect(r.status).toBe(401);
  });

  it("MCP: initialize and tools/list filtered by toolsets", async () => {
    const init = await rpc(KEY_FULL, "initialize", {
      protocolVersion: "2025-06-18",
      capabilities: {},
      clientInfo: { name: "test", version: "1" },
    });
    expect(init.status).toBe(200);
    expect(init.body.result.serverInfo.name).toBe("kommo-mcp");

    const full = await rpc(KEY_FULL, "tools/list");
    const names = full.body.result.tools.map((t: { name: string }) => t.name);
    expect(names).toContain("send_message");
    expect(names).toContain("move_lead");

    const ro = await rpc(KEY_READ, "tools/list");
    const roNames = ro.body.result.tools.map((t: { name: string }) => t.name);
    expect(roNames).toContain("get_lead_context");
    expect(roNames).not.toContain("move_lead");
  });

  it("MCP: tools/call devuelve errores accionables", async () => {
    const r = await rpc(KEY_FULL, "tools/call", { name: "move_lead", arguments: { lead_id: 100, stage: "Calificad" } });
    expect(r.body.result.isError).toBe(true);
    expect(r.body.result.content[0].text).toMatch(/NOT_FOUND.*Did you mean: "Calificado"/);
  });

  it("REST: runs tools for deterministic steps", async () => {
    const res = await fetch(`${base}/api/v1/tools/get_lead_context`, {
      method: "POST",
      headers: { "x-api-key": KEY_FULL, "content-type": "application/json" },
      body: JSON.stringify({ lead_id: 100 }),
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as any;
    expect(body.result.lead.name).toBe("Lead Ana");

    const denied = await fetch(`${base}/api/v1/tools/move_lead`, {
      method: "POST",
      headers: { "x-api-key": KEY_READ, "content-type": "application/json" },
      body: JSON.stringify({ lead_id: 100, stage: "Nuevo" }),
    });
    expect(denied.status).toBe(404);
  });

  it("lead-bound session: hides account tools and blocks other leads", async () => {
    const q = "?lead_id=100";
    const list = await rpc(KEY_FULL, "tools/list", {}, q);
    const names = list.body.result.tools.map((t: { name: string }) => t.name);
    expect(names).toContain("update_lead");
    expect(names).not.toContain("search_leads");
    expect(names).not.toContain("sales_report");

    const own = await rpc(KEY_FULL, "tools/call", { name: "get_lead_context", arguments: {} }, q);
    expect(own.body.result.isError).toBeFalsy();
    expect(own.body.result.structuredContent.result.lead.id).toBe(100);

    const other = await rpc(KEY_FULL, "tools/call", { name: "get_lead_context", arguments: { lead_id: 101 } }, q);
    expect(other.body.result.isError).toBe(true);
    expect(other.body.result.content[0].text).toMatch(/POLICY.*can only act on lead 100/);

    const bad = await rpc(KEY_FULL, "tools/list", {}, "?lead_id=abc");
    expect(bad.status).toBe(400);
  });

  it("partner key: multi-account with the account parameter", async () => {
    const list = await rpc(KEY_PARTNER, "tools/list");
    const tools = list.body.result.tools as Array<{ name: string; inputSchema: { properties: Record<string, unknown>; required?: string[] } }>;
    expect(tools.map((t) => t.name)).toContain("list_accounts");
    const ctxTool = tools.find((t) => t.name === "get_lead_context")!;
    expect(ctxTool.inputSchema.required).toContain("account");
    expect(tools.map((t) => t.name)).not.toContain("send_message"); // no messaging toolset

    const call = await rpc(KEY_PARTNER, "tools/call", { name: "get_lead_context", arguments: { account: "demo", lead_id: 100 } });
    expect(call.body.result.structuredContent.result.lead.name).toBe("Lead Ana");

    const ligada = await rpc(KEY_PARTNER, "tools/list", {}, "?account=demo&lead_id=100");
    expect(ligada.body.result.tools.map((t: { name: string }) => t.name)).not.toContain("list_accounts");

    const noAccount = await rpc(KEY_PARTNER, "tools/list", {}, "?account=otra");
    expect(noAccount.status).toBe(403);

    const rest = await fetch(`${base}/api/v1/tools/get_lead_context`, {
      method: "POST",
      headers: { "x-api-key": KEY_PARTNER, "content-type": "application/json" },
      body: JSON.stringify({ account: "demo", lead_id: 101 }),
    });
    expect(((await rest.json()) as any).result.lead.name).toBe("Lead Beto");
  });
});

describe("HTTP: hardening", () => {
  let b = "";
  let stop: () => void;
  beforeAll(async () => {
    const { registry, tenant } = setup();
    const store = new TenantStore([{ ...tenant, apiKeys: [{ label: "full", sha256: sha256(KEY_FULL), toolsets: ["read"] }] }]);
    const server = createApp(store, registry, { inboundRpmPerKey: 3, authFailsPerMin: 2, allowedOrigins: ["https://panel.ejemplo.com"] }).listen(0);
    await new Promise((r) => server.once("listening", r));
    b = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    stop = () => server.close();
  });
  afterAll(() => stop());

  const post = (headers: Record<string, string>, body = '{"jsonrpc":"2.0","id":1,"method":"tools/list"}') =>
    fetch(`${b}/mcp`, { method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream", ...headers }, body });

  it("malformed JSON: 400 as JSON, no traces or HTML; without auth it is not even parsed", async () => {
    const r = await post({ authorization: `Bearer ${KEY_FULL}` }, "{malo");
    expect(r.status).toBe(400);
    const text = await r.text();
    expect(text).toContain("Invalid JSON");
    expect(text).not.toMatch(/at |node_modules|<html/i);
    expect(r.headers.get("x-content-type-options")).toBe("nosniff");
    const noAuth = await post({}, "{malo");
    expect(noAuth.status).toBe(401);
  });

  it("rejects a disallowed Origin and accepts an allowed one", async () => {
    expect((await post({ authorization: `Bearer ${KEY_FULL}`, origin: "https://evil.com" })).status).toBe(403);
    expect((await post({ authorization: `Bearer ${KEY_FULL}`, origin: "https://panel.ejemplo.com" })).status).toBe(200);
  });

  it("limits per API key and per failed attempts", async () => {
    const codes: number[] = [];
    for (let i = 0; i < 3; i++) codes.push((await post({ authorization: `Bearer ${KEY_FULL}` })).status);
    expect(codes.at(-1)).toBe(429); // 1 was already used in the Origin test + these
    const fails: number[] = [];
    for (let i = 0; i < 3; i++) fails.push((await post({ authorization: "Bearer kmcp_clave_incorrecta_123456" })).status);
    expect(fails).toEqual([401, 429, 429]); // the first test's keyless attempt also counts (max 2/min)
  });

  it("rutas desconocidas devuelven JSON 404", async () => {
    const r = await fetch(`${b}/no-existe`);
    expect(r.status).toBe(404);
    expect(((await r.json()) as any).ok).toBe(false);
  });
});

describe("HTTP: binary attachments (multipart/form-data)", () => {
  const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x01]);
  const post = (tool: string, form: FormData) =>
    fetch(`${base}/api/v1/tools/${tool}`, { method: "POST", headers: { "x-api-key": KEY_FULL }, body: form });

  it("flat form: lead_id + text + one file → one message with that file", async () => {
    const form = new FormData();
    form.set("lead_id", "100");
    form.set("text", "Your thumbnail 📸");
    form.set("photo", new Blob([PNG], { type: "image/png" }), "Miniatura.png");
    const res = await post("send_message", form);
    const body = (await res.json()) as any;
    expect(res.status).toBe(200);
    expect(body.result.results[0].attachment).toMatchObject({ source: "binary", name: "Miniatura.png", type: "picture" });
    expect(fakeKommo.delivered.at(-1)).toMatchObject({ text: "Your thumbnail 📸", attachment: "Miniatura.png" });
  });

  it("messages JSON referencing file fields; unreferenced files are rejected", async () => {
    const form = new FormData();
    form.set("lead_id", "100");
    form.set("messages", JSON.stringify([{ text: "First" }, { text: "With file", attachment: { file: "doc" } }]));
    form.set("doc", new Blob([PNG]), "a.png");
    form.set("extra", new Blob([PNG]), "b.png");
    const res = await post("send_message", form);
    expect(res.status).toBe(400);
    expect(((await res.json()) as any).error.message).toMatch(/not referenced.*extra/);
  });

  it("only send_message accepts multipart", async () => {
    const form = new FormData();
    form.set("lead_id", "100");
    const res = await post("get_lead_context", form);
    expect(res.status).toBe(415);
  });
});
