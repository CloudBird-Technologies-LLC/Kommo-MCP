import { describe, expect, it } from "vitest";
import { MessagingService, markedTemplateName, parseTemplateMark } from "../src/services/messaging.js";
import { MessagingSchema } from "../src/tenants/schema.js";
import { setup } from "./helpers.js";

const W = { actor: "test" };
const confirm = { mode: "events", minHoldMs: 10, timeoutMs: 2000, pollIntervalMs: 20 } as const;
/** An account connected without template_id/bot_id: nothing configured on the server. */
const unconfigured = () => setup({ messaging: { slots: [], confirm } });

describe("template mark", () => {
  it("round-trips the base name and the linked salesbot", () => {
    expect(markedTemplateName("Mensaje General")).toBe("Mensaje General [MCP]");
    expect(markedTemplateName("Mensaje General", 62358)).toBe("Mensaje General [MCP bot 62358]");
    expect(parseTemplateMark("Mensaje General [MCP bot 62358]")).toEqual({ managed: true, base: "Mensaje General", botId: 62358 });
    expect(parseTemplateMark("Mensaje General [MCP]")).toEqual({ managed: true, base: "Mensaje General" });
    expect(parseTemplateMark("Hecha a mano").managed).toBe(false);
  });
});

describe("template setup from chat (create_message_template + link_message_bot)", () => {
  it("full flow: no template → create → person makes the salesbot → link → send", async () => {
    const { ctx, fake } = unconfigured();
    const m = ctx.runtime.messaging;

    await expect(m.send(100, [{ text: "Hola" }], W)).rejects.toMatchObject({ code: "POLICY", message: expect.stringContaining("create_message_template") });

    const created = await m.createTemplate({ name: "Mensaje General", content: "Hola, este es un mensaje de prueba" }, W);
    expect(created).toMatchObject({ status: "created", name: "Mensaje General [MCP]", linked: false });
    const tplId = (created as { template_id: number }).template_id;
    expect(fake.templates.get(tplId)!.content).toBe("Hola, este es un mensaje de prueba");
    expect((await m.listTemplates()).can_send).toBe(false);

    // The person creates in Kommo the salesbot that sends this template
    fake.botTemplate.set(950, tplId);

    const linked = await m.linkBot({ template: "mensaje general", bot: "Bot Bienvenida" }, W);
    expect(linked).toMatchObject({ status: "linked", template_id: tplId, bot: { id: 950, name: "Bot Bienvenida" } });
    expect(fake.templates.get(tplId)!.name).toBe("Mensaje General [MCP bot 950]");

    const r = await m.send(100, [{ text: "Hola Ana 👋" }], W);
    expect(r[0]).toMatchObject({ status: "sent", slot: { templateId: tplId, botId: 950 } });
    expect(fake.delivered).toEqual([{ leadId: 100, text: "Hola Ana 👋", templateId: tplId }]);

    expect(await m.listTemplates()).toMatchObject({ can_send: true, templates: [{ template_id: tplId, bot_id: 950, linked: true }] });
    // Linking again changes nothing
    expect(await m.linkBot({ template: tplId, bot: 950 }, W)).toMatchObject({ status: "unchanged" });
  });

  it("the link lives in Kommo: a fresh server (restart, another client) finds it", async () => {
    const { ctx, fake } = unconfigured();
    const created = await ctx.runtime.messaging.createTemplate({}, W);
    const tplId = (created as { template_id: number }).template_id;
    fake.botTemplate.set(950, tplId);
    await ctx.runtime.messaging.linkBot({ template: tplId, bot: 950 }, W);

    const fresh = new MessagingService(ctx.runtime, MessagingSchema.parse({ confirm }));
    const r = await fresh.send(101, [{ text: "Hola Beto" }], W);
    expect(r[0]!.status).toBe("sent");
    expect(fake.delivered.at(-1)).toEqual({ leadId: 101, text: "Hola Beto", templateId: tplId });
  });

  it("moving a salesbot to another template unlinks the first one", async () => {
    const { ctx, fake } = unconfigured();
    const m = ctx.runtime.messaging;
    const a = (await m.createTemplate({ name: "A" }, W)) as { template_id: number };
    const b = (await m.createTemplate({ name: "B" }, W)) as { template_id: number };
    await m.linkBot({ template: a.template_id, bot: 950 }, W);
    const moved = await m.linkBot({ template: "B", bot: 950 }, W);
    expect(moved).toMatchObject({ status: "linked", unlinked_templates: [a.template_id] });
    expect(fake.templates.get(a.template_id)!.name).toBe("A [MCP]");
    expect(fake.templates.get(b.template_id)!.name).toBe("B [MCP bot 950]");
  });

  it("rejects templates the token cannot edit, with a clear way out", async () => {
    const { ctx, fake } = unconfigured();
    const m = ctx.runtime.messaging;
    await expect(m.linkBot({ template: 600, bot: 950 }, W)).rejects.toMatchObject({ code: "NOT_FOUND", message: expect.stringContaining("create_message_template") });
    // Someone typed the mark by hand on a template from another integration
    fake.templates.get(600)!.name = "Hecha a mano [MCP]";
    await expect(m.linkBot({ template: 600, bot: 950 }, W)).rejects.toMatchObject({ code: "POLICY", message: expect.stringContaining("create_message_template") });
    await expect(m.linkBot({ template: 600, bot: "No existe" }, W)).rejects.toMatchObject({ code: "NOT_FOUND" });
  });

  it("dry_run creates and links nothing", async () => {
    const { ctx, fake } = unconfigured();
    const before = fake.templates.size;
    expect(await ctx.runtime.messaging.createTemplate({ name: "X" }, { ...W, dryRun: true })).toMatchObject({ status: "dry_run", name: "X [MCP]" });
    expect(fake.templates.size).toBe(before);
  });
});
