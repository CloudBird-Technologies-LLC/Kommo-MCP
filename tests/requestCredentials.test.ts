import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApp, RequestCredentialsAccess } from "../src/http.js";
import { parseConnection } from "../src/tenants/dynamic.js";
import { sha256, TenantStore } from "../src/tenants/store.js";
import { setup } from "./helpers.js";

const KOMMO_TOKEN = "eyJ0eXAiOiJKV1QiLCJhbGciOiJSUzI1NiJ9.test-token";
const ACCESS_KEY = "kmcp_access_key_for_tests_12345";

function server(access: RequestCredentialsAccess) {
  const { registry } = setup();
  const s = createApp(new TenantStore([]), registry, { requestCredentials: access }).listen(0);
  return { s, registry, base: () => `http://127.0.0.1:${(s.address() as AddressInfo).port}` };
}

async function rpc(base: string, headers: Record<string, string>, method: string, params: unknown = {}, query = "") {
  const res = await fetch(`${base}/mcp${query}`, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json, text/event-stream", ...headers },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
  return { status: res.status, body: (await res.json()) as any };
}

const names = (r: { body: any }) => r.body.result.tools.map((t: { name: string }) => t.name) as string[];

describe("per-request Kommo credentials (open server)", () => {
  const srv = server(new RequestCredentialsAccess(true));
  let base = "";
  beforeAll(async () => {
    await new Promise((r) => (srv.s.listening ? r(undefined) : srv.s.once("listening", r)));
    base = srv.base();
  });
  afterAll(() => srv.s.close());

  it("subdomain in the URL + Kommo token as Bearer (e.g. n8n Bearer credential)", async () => {
    const r = await rpc(base, { authorization: `Bearer ${KOMMO_TOKEN}` }, "tools/list", {}, "?subdomain=demo");
    expect(r.status).toBe(200);
    expect(names(r)).toContain("update_lead");
    // No template configured: the messaging tools stay so the agent can set the template + salesbot up from chat
    expect(names(r)).toEqual(expect.arrayContaining(["send_message", "create_message_template", "link_message_bot", "list_message_templates"]));
  });

  it("headers only (X-Kommo-Subdomain + X-Kommo-Token), messaging from template_id/bot_id", async () => {
    const r = await rpc(base, { "x-kommo-subdomain": "demo.kommo.com", "x-kommo-token": KOMMO_TOKEN, "x-kommo-template-id": "501", "x-kommo-bot-id": "901" }, "tools/list");
    expect(r.status).toBe(200);
    expect(names(r)).toContain("send_message");
  });

  it("reads the account's time zone from Kommo and binds to a lead", async () => {
    const r = await rpc(base, { "x-kommo-token": KOMMO_TOKEN }, "tools/call", { name: "get_lead_context", arguments: {} }, "?subdomain=demo&lead_id=100");
    expect(r.status).toBe(200);
    expect(r.body.result.isError).toBeFalsy();
    const rt = (await srv.registry.forDynamic(parseConnection("demo", KOMMO_TOKEN, () => undefined).account));
    expect(rt.tenant.timezone).toBe("America/Bogota");

    const other = await rpc(base, { "x-kommo-token": KOMMO_TOKEN }, "tools/call", { name: "get_lead_context", arguments: { lead_id: 101 } }, "?subdomain=demo&lead_id=100");
    expect(other.body.result.isError).toBe(true);
    expect(other.body.result.content[0].text).toContain("POLICY");
  });

  it("toolsets limit what the connection sees", async () => {
    const r = await rpc(base, { "x-kommo-token": KOMMO_TOKEN }, "tools/list", {}, "?subdomain=demo&toolsets=read");
    expect(names(r)).toContain("get_lead_context");
    expect(names(r)).not.toContain("update_lead");
  });

  it("a token Kommo rejects → 401 with a clear message", async () => {
    const r = await rpc(base, { "x-kommo-token": "revoked-token-xxxxxxxxxxxxxxxx" }, "tools/list", {}, "?subdomain=demo");
    expect(r.status).toBe(401);
    expect(r.body.error.message).toContain("Kommo rejected the token");
  });

  it("bad settings → 400; a Kommo token without subdomain → helpful 401", async () => {
    expect((await rpc(base, { "x-kommo-token": KOMMO_TOKEN }, "tools/list", {}, "?subdomain=bad_sub!")).status).toBe(400);
    expect((await rpc(base, { "x-kommo-token": KOMMO_TOKEN }, "tools/list", {}, "?subdomain=demo&template_id=1,2&bot_id=3")).status).toBe(400);
    expect((await rpc(base, { "x-kommo-token": KOMMO_TOKEN }, "tools/list", {}, "?subdomain=demo&timezone=Mars/Base")).status).toBe(400);
    const r = await rpc(base, { authorization: `Bearer ${KOMMO_TOKEN}` }, "tools/list");
    expect(r.status).toBe(401);
    expect(r.body.error.message).toContain("subdomain");
  });

  it("REST works the same way", async () => {
    const res = await fetch(`${base}/api/v1/tools/get_lead_context?subdomain=demo`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-kommo-token": KOMMO_TOKEN },
      body: JSON.stringify({ lead_id: 100 }),
    });
    expect(res.status).toBe(200);
    expect(((await res.json()) as any).ok).toBe(true);
  });
});

describe("per-request credentials with ACCESS_KEYS", () => {
  const srv = server(new RequestCredentialsAccess(true, [sha256(ACCESS_KEY)]));
  let base = "";
  beforeAll(async () => {
    await new Promise((r) => (srv.s.listening ? r(undefined) : srv.s.once("listening", r)));
    base = srv.base();
  });
  afterAll(() => srv.s.close());

  it("requires the server access key", async () => {
    expect((await rpc(base, { "x-kommo-token": KOMMO_TOKEN }, "tools/list", {}, "?subdomain=demo")).status).toBe(401);
    expect((await rpc(base, { "x-kommo-token": KOMMO_TOKEN, "x-api-key": "kmcp_wrong_wrong_wrong_wrong" }, "tools/list", {}, "?subdomain=demo")).status).toBe(401);
    expect((await rpc(base, { "x-kommo-token": KOMMO_TOKEN, "x-api-key": ACCESS_KEY }, "tools/list", {}, "?subdomain=demo")).status).toBe(200);
    // access key as Bearer + Kommo token in its own header
    expect((await rpc(base, { "x-kommo-token": KOMMO_TOKEN, authorization: `Bearer ${ACCESS_KEY}` }, "tools/list", {}, "?subdomain=demo")).status).toBe(200);
  });
});

describe("per-request credentials disabled", () => {
  const srv = server(new RequestCredentialsAccess(false));
  afterAll(() => srv.s.close());
  it("answers 403", async () => {
    await new Promise((r) => (srv.s.listening ? r(undefined) : srv.s.once("listening", r)));
    expect((await rpc(srv.base(), { "x-kommo-token": KOMMO_TOKEN }, "tools/list", {}, "?subdomain=demo")).status).toBe(403);
  });
});

describe("connection settings", () => {
  it("policy overrides merge with the defaults", () => {
    const c = parseConnection("demo", KOMMO_TOKEN, (q) => (q === "policy" ? JSON.stringify({ allowCloseLeads: true }) : undefined));
    expect(c.account.tenant.policy.allowCloseLeads).toBe(true);
    expect(c.account.tenant.policy.writableLeadFields).toEqual(["*"]);
    const b64 = Buffer.from(JSON.stringify({ writableLeadFields: ["Budget"] })).toString("base64");
    const c2 = parseConnection("demo", KOMMO_TOKEN, (q) => (q === "policy" ? b64 : undefined));
    expect(c2.account.tenant.policy.writableLeadFields).toEqual(["Budget"]);
    expect(c2.account.tenant.policy.allowCloseLeads).toBe(false);
  });

  it("different tokens for one account share lead locks", async () => {
    const { registry } = setup();
    const a = await registry.forDynamic(parseConnection("demo", KOMMO_TOKEN, () => undefined).account);
    const b = await registry.forDynamic(parseConnection("demo", KOMMO_TOKEN + "-other", () => undefined).account);
    expect(a).not.toBe(b);
    const order: string[] = [];
    await Promise.all([
      a.leadLocks.run("lead:1", async () => {
        order.push("a-start");
        await new Promise((r) => setTimeout(r, 30));
        order.push("a-end");
      }),
      b.leadLocks.run("lead:1", async () => {
        order.push("b");
      }),
    ]);
    expect(order).toEqual(["a-start", "a-end", "b"]);
  });
});

describe("tolerant tool arguments (AI clients that send {} / null / \"\" for unused options)", () => {
  const srv = server(new RequestCredentialsAccess(true));
  let base = "";
  beforeAll(async () => {
    await new Promise((r) => (srv.s.listening ? r(undefined) : srv.s.once("listening", r)));
    base = srv.base();
  });
  afterAll(() => srv.s.close());

  it("MCP: empty values are treated as not given", async () => {
    const r = await rpc(base, { "x-kommo-token": KOMMO_TOKEN }, "tools/call", { name: "search_leads", arguments: { query: {}, pipeline: null, stage: "" } }, "?subdomain=demo");
    expect(r.status).toBe(200);
    expect(r.body.result.isError).toBeFalsy();
  });

  it("REST: the same", async () => {
    const res = await fetch(`${base}/api/v1/tools/search_leads?subdomain=demo`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-kommo-token": KOMMO_TOKEN },
      body: JSON.stringify({ query: {}, limit: 5 }),
    });
    const body = (await res.json()) as any;
    expect(body.ok).toBe(true);
  });
});
