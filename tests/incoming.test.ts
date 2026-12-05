import { describe, expect, it } from "vitest";
import { RateLimiter } from "../src/kommo/rateLimiter.js";
import { KommoClient } from "../src/kommo/client.js";
import { SchemaCache } from "../src/kommo/schemaCache.js";
import { parseIncomingWebhook } from "../src/services/incoming.js";
import { setup } from "./helpers.js";

/** Incoming message webhook exactly as n8n delivers it (flat form keys). Fictitious data. */
const webhook = (over: Record<string, string> = {}) => ({
  "account[subdomain]": "demo",
  "account[id]": "123",
  "message[add][0][id]": "msg-1",
  "message[add][0][chat_id]": "chat-1",
  "message[add][0][talk_id]": "7001",
  "message[add][0][contact_id]": "300",
  "message[add][0][text]": "Precio",
  "message[add][0][created_at]": "1792623620",
  "message[add][0][message_type]": "text",
  "message[add][0][entity_type]": "lead",
  "message[add][0][entity_id]": "100",
  "message[add][0][type]": "incoming",
  "message[add][0][author][type]": "external",
  "message[add][0][author][name]": "Cliente Prueba",
  "message[add][0][origin]": "instagram_business",
  ...over,
});

describe("parseIncomingWebhook", () => {
  it("normalizes flat and nested keys the same way", () => {
    const flat = parseIncomingWebhook(webhook());
    const nested = parseIncomingWebhook({
      account: { subdomain: "demo", id: "123" },
      message: { add: [{ id: "msg-1", text: "Precio", entity_type: "lead", entity_id: "100", talk_id: "7001", type: "incoming", author: { type: "external" } }] },
    });
    expect(flat.subdomain).toBe("demo");
    expect(flat.messages[0]).toMatchObject({ lead_id: 100, talk_id: 7001, kind: "text", text: "Precio", origin: "instagram_business" });
    expect(nested.messages[0]).toMatchObject({ lead_id: 100, talk_id: 7001, kind: "text", text: "Precio" });
  });

  it("detects voice notes, images and media without an attachment", () => {
    const voice = parseIncomingWebhook(webhook({ "message[add][0][attachment][type]": "voice", "message[add][0][attachment][link]": "https://x/a.ogg" }));
    expect(voice.messages[0]).toMatchObject({ kind: "voice", attachment: { type: "voice", link: "https://x/a.ogg" } });
    const ph = parseIncomingWebhook(webhook({ "message[add][0][text]": "Recibiste un mensaje multimedia (id del mensaje: abc)" }));
    expect(ph.messages[0]!.kind).toBe("unsupported_media");
  });
});

describe("get_incoming_message_context", () => {
  const opts = { verifyTalk: true, skipClosed: true };

  it("valid message: full context with 1 lead + 1 contact + 1 talk", async () => {
    const { ctx, fake } = setup();
    await ctx.runtime.schema.get(); // schema already cached, as in production
    fake.calls.length = 0;
    const r = await ctx.runtime.incoming.context(webhook(), opts);
    expect(r.should_process).toBe(true);
    expect(r.context!.lead).toMatchObject({ id: 100, state: "open", stage: { name: "Nuevo" }, pipeline: { name: "Ventas" } });
    expect(r.context!.contact).toMatchObject({ id: 300, phones: ["+5215511112222"] });
    expect(r.talk).toMatchObject({ id: 7001, is_in_work: true });
    expect(fake.calls.map((c) => c.path)).toEqual(["/api/v4/leads/100", "/api/v4/contacts/300", "/api/v4/talks/7001"]);
  });

  it("filters without calling Kommo: outgoing, internal authors and non-leads", async () => {
    const { ctx, fake } = setup();
    expect((await ctx.runtime.incoming.context(webhook({ "message[add][0][type]": "outgoing" }), opts)).skip_reason).toBe("not_incoming");
    expect((await ctx.runtime.incoming.context(webhook({ "message[add][0][author][type]": "internal" }), opts)).skip_reason).toBe("author_not_external");
    expect((await ctx.runtime.incoming.context(webhook({ "message[add][0][entity_type]": "contact" }), opts)).skip_reason).toBe("not_a_lead");
    expect(fake.calls).toHaveLength(0);
  });

  it("missing lead, closed lead and another lead's conversation", async () => {
    const { ctx } = setup();
    expect((await ctx.runtime.incoming.context(webhook({ "message[add][0][entity_id]": "999" }), opts)).skip_reason).toBe("lead_not_found");
    const closed = await ctx.runtime.incoming.context(webhook({ "message[add][0][entity_id]": "102", "message[add][0][talk_id]": "" }), opts);
    expect(closed.skip_reason).toBe("lead_closed");
    expect(closed.context!.lead.state).toBe("won");
    expect((await ctx.runtime.incoming.context(webhook({ "message[add][0][talk_id]": "7002" }), opts)).skip_reason).toBe("talk_mismatch");
  });

  it("rejects webhooks from another account", async () => {
    const { ctx } = setup();
    await expect(ctx.runtime.incoming.context(webhook({ "account[subdomain]": "otra" }), opts)).rejects.toMatchObject({ code: "POLICY" });
  });
});

describe("lead context: validation chain", () => {
  it("a deleted contact does not break: contact null + warning", async () => {
    const { ctx } = setup();
    const r = await ctx.runtime.leads.getLeadContext(102);
    expect(r.contact).toBeNull();
    expect(r.warnings.join(" ")).toMatch(/399 does not exist/);
    expect(r.lead.is_closed).toBe(true);
  });

  it("stage created after the cache loaded: reloads once and finds it", async () => {
    const { ctx, fake } = setup();
    const prev = SchemaCache.MIN_REFRESH_MS;
    SchemaCache.MIN_REFRESH_MS = 0;
    try {
      await ctx.runtime.schema.get();
      fake.pipelines[0]!._embedded.statuses.push({ id: 13, name: "Atención urgente", sort: 30, is_editable: true, pipeline_id: 1, type: 0 });
      const r = await ctx.runtime.leads.moveLead({ lead_id: 101, stage: "Atención urgente" }, { actor: "t" });
      expect(r.status).toBe("changed");
      expect(fake.leads.get(101)!.status_id).toBe(13);
    } finally {
      SchemaCache.MIN_REFRESH_MS = prev;
    }
  });
});

describe("KommoClient: a private-API 403 does not pause every account", () => {
  it("403 with a JSON body → POLICY without a global pause", async () => {
    const global = new RateLimiter(1000);
    const c = new KommoClient({
      subdomain: "demo", token: "t", accountLimiter: new RateLimiter(1000), globalLimiter: global,
      timeoutMs: 1000, maxRetryWaitMs: 1000, blockCooldownMs: 60_000,
      fetchImpl: async () => new Response(JSON.stringify({ title: "Forbidden", status: 403, detail: "Invalid scope" }), { status: 403 }),
    });
    await expect(c.get("/api/v4/talks/1/messages")).rejects.toMatchObject({ code: "POLICY" });
    expect(global.pauseRemaining()).toBe(0);
  });
});

describe("leads in 'Incoming leads' (unsorted)", () => {
  it("search_leads includes them and finds them by the contact's name", async () => {
    const { ctx } = setup();
    const all = await ctx.runtime.leads.searchLeads({ limit: 10 });
    expect(all.find((l) => l.id === 150)).toMatchObject({ state: "incoming", stage: "Incoming leads" });
    const byContact = await ctx.runtime.leads.searchLeads({ query: "florama", limit: 10 });
    expect(byContact.map((l) => l.id)).toEqual([150]);
    const byStage = await ctx.runtime.leads.searchLeads({ pipeline: "Ventas", stage: "Calificado", limit: 10 });
    expect(byStage.some((l) => l.state === "incoming")).toBe(false);
  });
});

describe("send_message: confirmation by reading the conversation", () => {
  const auto = { slots: [{ templateId: 502, botId: 902, kind: "any" }], confirm: { mode: "auto", minHoldMs: 10, timeoutMs: 2000, pollIntervalMs: 20 } };

  it("confirms with the conversation's outgoing message and its delivery_status", async () => {
    const { ctx } = setup({ messaging: auto });
    const r = await ctx.runtime.messaging!.send(100, [{ text: "Hola 👋" }, { text: "¿Agendamos?", buttons: [{ type: "inline", text: "Sí" }] }], { actor: "t" });
    expect(r.map((x) => [x.status, x.confirmed_by, x.delivery_status])).toEqual([["sent", "messages", "sent"], ["sent", "messages", "sent"]]);
    expect(r[0]!.message_id).not.toBe(r[1]!.message_id);
  });

  it("without permission to read messages: falls back to events without pausing anything", async () => {
    const { ctx, fake } = setup({ messaging: auto });
    fake.flags.messagesForbidden = true;
    const r = await ctx.runtime.messaging!.send(101, [{ text: "Hola Beto" }], { actor: "t" });
    expect(r[0]).toMatchObject({ status: "sent", confirmed_by: "events" });
  });

  it("lead without a chat conversation: neither edits the template nor launches the bot", async () => {
    const { ctx, fake } = setup({ messaging: auto });
    fake.talks.delete(7001);
    await expect(ctx.runtime.messaging!.send(100, [{ text: "Hola" }], { actor: "t" })).rejects.toMatchObject({ code: "VALIDATION" });
    expect(fake.calls.some((c) => (c.path.includes("templates") && c.method !== "GET") || c.path.includes("/run"))).toBe(false);
  });

  it("template created by another integration: clear error with the fix", async () => {
    const { ctx } = setup({ messaging: { ...auto, slots: [{ templateId: 777, botId: 902, kind: "any" }] } });
    await expect(ctx.runtime.messaging!.send(100, [{ text: "Hola" }], { actor: "t" })).rejects.toThrow(/create_message_template/);
  });
});

describe("send_message: channels without buttons (WhatsApp Lite via QR)", () => {
  const auto = { slots: [{ templateId: 502, botId: 902, kind: "any" }], confirm: { mode: "auto", minHoldMs: 10, timeoutMs: 2000, pollIntervalMs: 20 } };

  it("turns buttons into a numbered list and keeps them off the template", async () => {
    const { ctx, fake } = setup({ messaging: auto });
    fake.talks.get(7001)!.origin = "com.amocrm.amocrmwa";
    const r = await ctx.runtime.messaging!.send(100, [{ text: "¿Agendamos?", buttons: [{ type: "inline", text: "Sí ✅" }, { type: "url", text: "Ver web", url: "https://ejemplo.com" }] }], { actor: "t" });
    expect(r[0]).toMatchObject({ status: "sent", buttons_as_text: true });
    expect(fake.delivered[0]!.text).toBe("¿Agendamos?\n\n1. Sí ✅\n2. Ver web: https://ejemplo.com/");
    const patch = fake.calls.find((c) => c.method === "PATCH" && c.path === "/api/v4/chats/templates")!;
    expect((patch.body as any)[0].buttons).toEqual([null]);
  });

  it("with buttonsFallback=error nothing is sent", async () => {
    const { ctx, fake } = setup({ messaging: { ...auto, buttonsFallback: "error" } });
    fake.talks.get(7001)!.origin = "com.amocrm.amocrmwa";
    await expect(ctx.runtime.messaging!.send(100, [{ text: "Hola" }, { text: "¿Sí?", buttons: [{ type: "inline", text: "Sí" }] }], { actor: "t" }))
      .rejects.toMatchObject({ code: "VALIDATION" });
    expect(fake.delivered).toHaveLength(0);
  });

  it("channel with buttons (WABA): buttons are kept", async () => {
    const { ctx, fake } = setup({ messaging: auto });
    const r = await ctx.runtime.messaging!.send(100, [{ text: "¿Agendamos?", buttons: [{ type: "inline", text: "Sí" }] }], { actor: "t" });
    expect(r[0]!.buttons_as_text).toBeUndefined();
    expect(fake.templates.get(502)!.buttons).toEqual([{ type: "inline", text: "Sí" }]);
  });
});
