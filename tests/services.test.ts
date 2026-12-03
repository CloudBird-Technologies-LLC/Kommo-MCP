import { describe, expect, it } from "vitest";
import { setup } from "./helpers.js";

const W = { actor: "test" };

describe("LeadService", () => {
  it("get_lead_context resume lead + contacto", async () => {
    const { ctx } = setup();
    const c = await ctx.runtime.leads.getLeadContext(100);
    expect(c.lead.pipeline).toEqual({ id: 1, name: "Ventas", is_archive: false });
    expect(c.lead.stage).toEqual({ id: 11, name: "Nuevo", is_incoming: false });
    expect(c.lead.state).toBe("open");
    expect(c.warnings).toEqual([]);
    expect(c.lead.tags).toEqual(["VIP"]);
    expect(c.contact?.fields).toMatchObject({ "Teléfono": "+5215511112222" });
  });

  it("move_lead by name, idempotent and with guards", async () => {
    const { ctx, fake } = setup();
    const r = await ctx.runtime.leads.moveLead({ lead_id: 100, stage: "calificado", expected_stage: "Nuevo" }, W);
    expect(r.status).toBe("changed");
    expect(fake.leads.get(100)!.status_id).toBe(12);
    const again = await ctx.runtime.leads.moveLead({ lead_id: 100, stage: "Calificado" }, W);
    expect(again.status).toBe("unchanged");
    await expect(ctx.runtime.leads.moveLead({ lead_id: 100, stage: "Nuevo", expected_stage: "Nuevo" }, W))
      .rejects.toMatchObject({ code: "GUARD_FAILED" });
  });

  it("move_lead blocks closing leads and the incoming stage", async () => {
    const { ctx } = setup();
    await expect(ctx.runtime.leads.moveLead({ lead_id: 100, stage: "Ganado" }, W)).rejects.toMatchObject({ code: "POLICY" });
    await expect(ctx.runtime.leads.moveLead({ lead_id: 100, stage: "Incoming leads" }, W)).rejects.toMatchObject({ code: "POLICY" });
    await expect(ctx.runtime.leads.moveLead({ lead_id: 100, stage: "Inexistente" }, W)).rejects.toMatchObject({ code: "NOT_FOUND" });
  });

  it("update_lead_fields: no overwrite without overwrite=true, all-or-nothing", async () => {
    const { ctx, fake } = setup();
    await expect(
      ctx.runtime.leads.updateFields({ entity: "leads", lead_id: 100, fields: { "Interés": "Bajo", Presupuesto: 500 }, overwrite: false }, W),
    ).rejects.toMatchObject({ code: "CONFLICT" });
    expect(fake.calls.some((c) => c.method === "PATCH")).toBe(false);

    const r = await ctx.runtime.leads.updateFields({ entity: "leads", lead_id: 100, fields: { "Interés": "Bajo", Presupuesto: 500 }, overwrite: true }, W);
    expect(r.status).toBe("changed");
    const patches = fake.calls.filter((c) => c.method === "PATCH");
    expect(patches).toHaveLength(1);
    expect(patches[0]!.body).toEqual({ custom_fields_values: [{ field_id: 2001, values: [{ enum_id: 32 }] }, { field_id: 2002, values: [{ value: "500" }] }] });
  });

  it("update_lead_fields: field outside the allowlist and invalid value", async () => {
    const { ctx, fake } = setup();
    await expect(ctx.runtime.leads.updateFields({ entity: "leads", lead_id: 101, fields: { "Notas internas": "x" }, overwrite: false }, W))
      .rejects.toMatchObject({ code: "POLICY" });
    await expect(ctx.runtime.leads.updateFields({ entity: "leads", lead_id: 101, fields: { Presupuesto: "1,000" }, overwrite: false }, W))
      .rejects.toMatchObject({ code: "VALIDATION" });
    expect(fake.calls.some((c) => c.method === "PATCH")).toBe(false);
  });

  it("update_lead_fields: no-op when the value is the same", async () => {
    const { ctx, fake } = setup();
    const r = await ctx.runtime.leads.updateFields({ entity: "leads", lead_id: 100, fields: { "interes": "alto" }, overwrite: false }, W);
    expect(r.status).toBe("unchanged");
    expect(fake.calls.some((c) => c.method === "PATCH")).toBe(false);
  });

  it("update_contact_fields appends a phone without deleting the existing one", async () => {
    const { ctx, fake } = setup();
    await ctx.runtime.leads.updateFields({ entity: "contacts", lead_id: 100, fields: { PHONE: "+52 55 9999 8888" }, overwrite: false }, W);
    const phones = fake.contacts.get(300)!.custom_fields_values![0]!.values!.map((v) => v.value);
    expect(phones).toEqual(["+5215511112222", "+525599998888"]);
  });

  it("dry_run does not write", async () => {
    const { ctx, fake } = setup();
    const r = await ctx.runtime.leads.moveLead({ lead_id: 100, stage: "Calificado" }, { ...W, dryRun: true });
    expect(r.status).toBe("dry_run");
    expect(fake.calls.some((c) => c.method === "PATCH")).toBe(false);
  });

  it("tags: keeps existing ones and does not create new ones without permission", async () => {
    const { ctx, fake } = setup();
    const r = await ctx.runtime.leads.updateTags({ lead_id: 100, add: ["interesado"], remove: [] }, W);
    expect(r.status).toBe("changed");
    expect(fake.leads.get(100)!._embedded!.tags!.map((t) => t.id)).toEqual([71, 72]);
    await expect(ctx.runtime.leads.updateTags({ lead_id: 100, add: ["Nueva"], remove: [] }, W)).rejects.toMatchObject({ code: "POLICY" });
  });

  it("salesbot: solo bots permitidos", async () => {
    const { ctx } = setup();
    await expect(ctx.runtime.leads.runSalesbot({ lead_id: 100, bot: "Bot IA 1" }, W)).rejects.toMatchObject({ code: "POLICY" });
    const r = await ctx.runtime.leads.runSalesbot({ lead_id: 100, bot: "bot bienvenida" }, W);
    expect(r.status).toBe("launched");
  });

  it("lead inexistente", async () => {
    const { ctx } = setup();
    await expect(ctx.runtime.leads.getLeadContext(999)).rejects.toMatchObject({ code: "NOT_FOUND" });
  });
});

describe("MessagingService (template + salesbot queue)", () => {
  it("serializes concurrent sends: each lead gets ITS text", async () => {
    const { ctx, fake } = setup();
    const m = ctx.runtime.messaging!;
    const results = await Promise.all([
      m.send(100, [{ text: "Hola Ana 👋 ¿cómo estás?" }], W),
      m.send(101, [{ text: "Hola Beto 🚀" }], W),
      m.send(100, [{ text: "Segundo para Ana" }], W),
    ]);
    expect(results.flat().every((r) => r.status === "sent")).toBe(true);
    expect(fake.delivered).toEqual([
      { leadId: 100, text: "Hola Ana 👋 ¿cómo estás?", templateId: 501 },
      { leadId: 101, text: "Hola Beto 🚀", templateId: 501 },
      { leadId: 100, text: "Segundo para Ana", templateId: 501 },
    ]);
    // The template is never edited while a bot has yet to read it
    const seq = fake.calls.filter((c) => (c.path.includes("templates") && c.method === "PATCH") || c.path.includes("/run")).map((c) => c.method);
    expect(seq).toEqual(["PATCH", "POST", "PATCH", "POST", "PATCH", "POST"]);
  });

  it("messages with buttons go to the buttons template; text ones never send buttons", async () => {
    const { ctx, fake } = setup();
    await ctx.runtime.messaging!.send(100, [
      { text: "Elige una opción", buttons: [{ type: "inline", text: "Sí" }, { type: "url", text: "Web", url: "https://kommo.com" }] },
      { text: "Solo texto" },
    ], W);
    expect(fake.delivered.map((d) => [d.text, d.templateId])).toEqual([["Elige una opción", 502], ["Solo texto", 501]]);
    const textPatch = fake.calls.find((c) => c.method === "PATCH" && (c.body as any)?.[0]?.id === 501)!;
    expect((textPatch.body as any)[0]).not.toHaveProperty("buttons");
    expect(fake.templates.get(501)!.buttons).toEqual([]);
  });

  it("single template (kind any): sets buttons and clears them with [null] on the next text message", async () => {
    const { ctx, fake } = setup({
      messaging: {
        slots: [{ templateId: 502, botId: 902, kind: "any" }],
        confirm: { mode: "events", minHoldMs: 10, timeoutMs: 2000, pollIntervalMs: 20 },
      },
    });
    const r = await ctx.runtime.messaging!.send(100, [
      { text: "¿Agendamos?", buttons: [{ type: "inline", text: "Sí ✅" }, { type: "inline", text: "No ❌" }] },
      { text: "Mensaje sin botones 🙂" },
    ], W);
    expect(r.map((x) => x.status)).toEqual(["sent", "sent"]);
    expect(fake.delivered.map((d) => [d.text, d.templateId])).toEqual([["¿Agendamos?", 502], ["Mensaje sin botones 🙂", 502]]);
    const patches = fake.calls.filter((c) => c.method === "PATCH" && c.path === "/api/v4/chats/templates").map((c) => (c.body as any)[0].buttons);
    expect(patches[0]).toHaveLength(2);
    expect(patches[1]).toEqual([null]);
    expect(fake.templates.get(502)!.buttons).toEqual([null]);
  });

  it("varios mensajes al mismo lead salen en orden", async () => {
    const { ctx, fake } = setup();
    await ctx.runtime.messaging!.send(100, [{ text: "1" }, { text: "2" }, { text: "3" }], W);
    expect(fake.delivered.map((d) => d.text)).toEqual(["1", "2", "3"]);
  });

  it("with 2 slots it serves leads in parallel without mixing them", async () => {
    const { ctx, fake } = setup({
      messaging: {
        slots: [{ templateId: 501, botId: 901, kind: "text" }, { templateId: 502, botId: 902, kind: "text" }],
        confirm: { mode: "events", minHoldMs: 10, timeoutMs: 2000, pollIntervalMs: 20 },
      },
    });
    await Promise.all([
      ctx.runtime.messaging!.send(100, [{ text: "para Ana" }], W),
      ctx.runtime.messaging!.send(101, [{ text: "para Beto" }], W),
    ]);
    const byLead = Object.fromEntries(fake.delivered.map((d) => [d.leadId, d.text]));
    expect(byLead).toEqual({ 100: "para Ana", 101: "para Beto" });
    expect(new Set(fake.delivered.map((d) => d.templateId))).toEqual(new Set([501, 502]));
  });

  it("validates before sending anything", async () => {
    const { ctx, fake } = setup();
    const m = ctx.runtime.messaging!;
    await expect(m.send(100, [{ text: "ok" }, { text: "   " }], W)).rejects.toMatchObject({ code: "VALIDATION" });
    await expect(m.send(100, [{ text: "x", buttons: [{ type: "url", text: "Web" }] }], W)).rejects.toMatchObject({ code: "VALIDATION" });
    await expect(m.send(100, [{ text: "x", buttons: [1, 2, 3, 4].map((i) => ({ type: "inline" as const, text: `B${i}` })) }], W)).rejects.toMatchObject({ code: "VALIDATION" });
    await expect(m.send(100, [{ text: "a".repeat(5000) }], W)).rejects.toMatchObject({ code: "VALIDATION" });
    expect(fake.delivered).toHaveLength(0);
  });
});

describe("update_lead (combined action)", () => {
  it("stage + price + tag + owner + note in a single PATCH + note", async () => {
    const { ctx, fake } = setup();
    const r = await ctx.runtime.leads.updateLead(
      { lead_id: 101, stage: "Nuevo", price: "1500", tags_add: ["VIP"], responsible: "next", note: "Atención personalizada" },
      W,
    );
    expect(r.status).toBe("changed");
    const patches = fake.calls.filter((c) => c.method === "PATCH");
    expect(patches).toHaveLength(1);
    expect(patches[0]!.body).toEqual({ pipeline_id: 1, status_id: 11, price: 1500, _embedded: { tags: [{ id: 71 }] }, responsible_user_id: 2 });
    expect(fake.calls.filter((c) => c.path === "/api/v4/leads/notes")).toHaveLength(1);
    expect(r.changes.responsible).toMatchObject({ before: "Laura", after: "Pedro" });
  });

  it("all or nothing: an invalid field prevents the stage move", async () => {
    const { ctx, fake } = setup();
    await expect(
      ctx.runtime.leads.updateLead({ lead_id: 101, stage: "Nuevo", fields: { Presupuesto: "mil" } }, W),
    ).rejects.toMatchObject({ code: "VALIDATION" });
    expect(fake.calls.some((c) => c.method === "PATCH" || c.method === "POST")).toBe(false);
  });

  it("price: no replace without overwrite, rejects ambiguous formats", async () => {
    const { ctx, fake } = setup();
    fake.leads.get(100)!.price = 900;
    await expect(ctx.runtime.leads.updateLead({ lead_id: 100, price: 1500 }, W)).rejects.toMatchObject({ code: "CONFLICT" });
    await expect(ctx.runtime.leads.updateLead({ lead_id: 100, price: "$1,500", overwrite: true }, W)).rejects.toMatchObject({ code: "VALIDATION" });
    const r = await ctx.runtime.leads.updateLead({ lead_id: 100, price: 1500, overwrite: true }, W);
    expect(r.changes.price).toMatchObject({ before: 900, after: 1500, status: "changed" });
  });

  it("price blocked when the policy does not allow it", async () => {
    const { ctx } = setup({ policy: { writableLeadFields: [], writableLeadProps: [] } });
    await expect(ctx.runtime.leads.updateLead({ lead_id: 100, price: 10 }, W)).rejects.toMatchObject({ code: "POLICY" });
  });

  it("owner: only active, allowed users", async () => {
    const { ctx } = setup({ policy: { assignableUsers: ["Laura"] } });
    await expect(ctx.runtime.leads.updateLead({ lead_id: 100, responsible: "Pedro" }, W)).rejects.toMatchObject({ code: "POLICY" });
    await expect(ctx.runtime.leads.updateLead({ lead_id: 100, responsible: "next" }, W)).rejects.toThrow(/no other agent/);
  });

  it("no real changes → unchanged and nothing written", async () => {
    const { ctx, fake } = setup();
    const r = await ctx.runtime.leads.updateLead({ lead_id: 100, stage: "Nuevo", tags_add: ["vip"] }, W);
    expect(r.status).toBe("unchanged");
    expect(fake.calls.some((c) => c.method === "PATCH")).toBe(false);
  });
});
