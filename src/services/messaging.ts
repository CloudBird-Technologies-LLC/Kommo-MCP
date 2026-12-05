import { ToolError } from "../errors.js";
import { log } from "../logger.js";
import type { KChatTemplate, KEvent, KTemplateAttachment, KTemplateButton } from "../kommo/types.js";
import type { MessagingConfig } from "../tenants/schema.js";
import { sleep } from "../util/text.js";
import { type AttachmentArg, type AttachmentSource, type BinaryFile, resolveInput, templateType } from "./attachments.js";
import type { TenantRuntime } from "./runtime.js";

export interface OutgoingMessage {
  text: string;
  buttons?: KTemplateButton[];
  /** Optional file (image, video, PDF…): URL, base64 or binary. */
  attachment?: AttachmentArg;
}

export type AttachmentResult =
  | {
      source: AttachmentSource;
      name: string;
      type: KTemplateAttachment["type"];
      mime: string;
      size: number;
      /** true = already in the Kommo Drive, not uploaded again. */
      reused: boolean;
      /** true = above the channel's media limit: the client receives a kommo.cc link instead of the media. */
      channel_link?: boolean;
    }
  /** The URL was a web page: nothing was downloaded or uploaded; the link went in the text. */
  | { link: string; reason: "web_page" };

export interface SendResult {
  index: number;
  status: "sent" | "unconfirmed" | "dry_run";
  /** How the send was confirmed: by reading the conversation ("messages") or by event ("events"). */
  confirmed_by?: "messages" | "events" | "delay";
  /** Delivery status reported by the channel (e.g. sent, delivered, read, error), when available. */
  delivery_status?: string | null;
  message_id?: string;
  /** true if the channel has no buttons and they were sent as a numbered list in the text. */
  buttons_as_text?: boolean;
  attachment?: AttachmentResult;
  slot: { templateId: number; botId: number };
  queued_ms: number;
  total_ms: number;
}

type SlotKind = "any" | "text" | "buttons";
type MsgKind = "text" | "buttons";

const serves = (slot: { kind: SlotKind }, kind: MsgKind) => slot.kind === "any" || slot.kind === kind;
const MB = 1048576;

interface Slot {
  templateId: number;
  botId: number;
  kind: SlotKind;
  busy: boolean;
  /** true = read from Kommo (linked from chat with link_message_bot), not from the configuration. */
  linked?: boolean;
}

/**
 * Templates created by the MCP carry a mark at the end of their name, and the linked salesbot lives in it:
 *   "Main message [MCP]"            created, no salesbot linked yet
 *   "Main message [MCP bot 62358]"  linked: send_message uses this template with salesbot 62358
 * So the link is stored in Kommo itself: every server and every client using the same token sees it, and it
 * survives restarts, with nothing stored on the server.
 */
const MARK_RE = /\s*\[MCP(?:\s+bot\s+(\d+))?\]\s*$/i;
const NAME_MAX = 60;

export function parseTemplateMark(name: string): { managed: boolean; base: string; botId?: number } {
  const m = MARK_RE.exec(name ?? "");
  if (!m) return { managed: false, base: name };
  return { managed: true, base: name.slice(0, m.index).trim(), ...(m[1] ? { botId: Number(m[1]) } : {}) };
}

export function markedTemplateName(base: string, botId?: number): string {
  const mark = botId ? `[MCP bot ${botId}]` : "[MCP]";
  return `${[...base.trim()].slice(0, NAME_MAX).join("")} ${mark}`;
}

const DISCOVERY_TTL_MS = 60_000;
const PLACEHOLDER = "Template managed by the MCP (do not edit by hand)";

/**
 * Sends messages through a CHAT TEMPLATE + SALESBOT with a work queue.
 *
 * The problem it solves: the template is a shared resource. If two sends edit the same
 * template at once, a lead can receive another lead's text. Here each template ("slot") is
 * locked for the whole cycle:
 *
 *   1. PATCH the template with the text/buttons/attachment
 *   2. GET the template to verify it was saved exactly (optional, on by default)
 *   3. Launch the salesbot that sends that template to the lead
 *   4. Wait for confirmation (the outgoing message in the conversation, or an event)
 *   5. Release the slot → the next job in the queue runs
 *
 * Messages to the same lead are sent in strict order (per-lead lock). With several slots,
 * different leads are served in parallel.
 */
export class MessagingService {
  private slots: Slot[];
  /** Single FIFO queue: each waiter says which kind of message it needs. */
  private waiters: Array<{ kind: MsgKind; resolve: (slot: Slot) => void }> = [];
  private sent = 0;
  private unconfirmed = 0;
  private failed = 0;
  /** Event IDs already used as confirmation (one event never confirms two messages). */
  private usedEvents = new Set<string>();
  /** When the linked templates were last read from Kommo (0 = never). */
  private discoveredAt = 0;
  private discovering?: Promise<void>;

  constructor(
    private readonly rt: TenantRuntime,
    private readonly cfg: MessagingConfig,
  ) {
    this.slots = cfg.slots.map((s) => ({ ...s, busy: false }));
  }

  stats() {
    return {
      slots: this.slots.length,
      busy: this.slots.filter((s) => s.busy).length,
      queued: this.waiters.length,
      sent: this.sent,
      unconfirmed: this.unconfirmed,
      failed: this.failed,
    };
  }

  /** Strict validation of a message before it is queued. */
  validate(msg: OutgoingMessage): OutgoingMessage {
    const text = msg.text?.replace(/\r\n/g, "\n").trim();
    if (!text) throw new ToolError("VALIDATION", "The message is empty.");
    const len = [...text].length; // an emoji counts as 1 character
    if (len > this.cfg.maxLength) {
      throw new ToolError("VALIDATION", `The message has ${len} characters; the maximum is ${this.cfg.maxLength}. Split it into several messages.`);
    }
    const buttons = msg.buttons ?? [];
    const kind: MsgKind = buttons.length ? "buttons" : "text";
    if (!this.slots.length) {
      throw new ToolError(
        "POLICY",
        "No message template is linked to a salesbot yet, so messages cannot be sent. Setup (once per account): " +
          "1) create_message_template creates the template with this connection's token (Kommo only lets an integration edit templates it created); " +
          "2) in Kommo, a person creates a salesbot whose only step is 'Send message' with that template; " +
          "3) link_message_bot with the template and the salesbot's name or ID. Then send_message works.",
      );
    }
    if (!this.slots.some((s) => serves(s, kind))) {
      throw new ToolError(
        "POLICY",
        kind === "buttons"
          ? "This account has no template configured for messages with buttons. Send the message without buttons."
          : "This account has no template configured for text-only messages.",
      );
    }
    if (buttons.length > this.cfg.maxButtons) {
      throw new ToolError("VALIDATION", `At most ${this.cfg.maxButtons} buttons per message (got ${buttons.length}).`);
    }
    const seen = new Set<string>();
    const clean = buttons.map((b, i) => {
      const t = b.text?.trim();
      if (!t) throw new ToolError("VALIDATION", `Button ${i + 1} has no text.`);
      if ([...t].length > this.cfg.maxButtonTextLength) {
        throw new ToolError("VALIDATION", `The button text "${t}" exceeds ${this.cfg.maxButtonTextLength} characters.`);
      }
      if (seen.has(t.toLowerCase())) throw new ToolError("VALIDATION", `Duplicate button: "${t}".`);
      seen.add(t.toLowerCase());
      if (b.type === "url") {
        let u: URL;
        try {
          u = new URL(b.url ?? "");
        } catch {
          throw new ToolError("VALIDATION", `The button "${t}" is of type url and needs a valid URL.`);
        }
        if (u.protocol !== "https:" && u.protocol !== "http:") throw new ToolError("VALIDATION", `URL not allowed in "${t}".`);
        return { type: "url" as const, text: t, url: u.toString() };
      }
      if (b.type !== "inline") throw new ToolError("VALIDATION", `Invalid button type "${String(b.type)}" (use inline or url).`);
      if (b.url) throw new ToolError("VALIDATION", `The inline button "${t}" does not accept a url.`);
      return { type: "inline" as const, text: t };
    });
    return { text, buttons: clean, ...(msg.attachment !== undefined ? { attachment: msg.attachment } : {}) };
  }

  /** Media limits of the lead's channel, if a rule matches its origin. */
  private limitsFor(origin: string | null | undefined) {
    if (!origin) return undefined;
    const o = origin.toLowerCase();
    return this.cfg.channelMediaLimits.find((r) => r.origins.some((x) => o.includes(x.toLowerCase())));
  }

  /**
   * Sends one or more messages to a lead, in order. Everything is validated (and every file
   * uploaded) before the first message goes out.
   */
  async send(
    leadId: number,
    messages: OutgoingMessage[],
    opts: { actor: string; dryRun?: boolean; expectedPipeline?: string | number; expectedStage?: string | number; files?: ReadonlyMap<string, BinaryFile> },
  ): Promise<SendResult[]> {
    if (messages.length === 0) throw new ToolError("VALIDATION", "There are no messages to send.");
    if (messages.length > 5) throw new ToolError("VALIDATION", "At most 5 messages per call.");
    await this.refreshLinked(this.slots.length === 0);
    const valid = messages.map((m) => this.validate(m));
    // Classify every attachment (URL / base64 / binary) without touching the network: bad input fails first.
    valid.forEach((m, i) => {
      if (m.attachment === undefined) return;
      try {
        resolveInput(m.attachment, opts.files);
      } catch (e) {
        if (e instanceof ToolError) throw new ToolError(e.code, `Message ${i + 1}: ${e.message}`);
        throw e;
      }
    });

    // Per-lead lock: messages to the same lead never interleave or overtake each other.
    return this.rt.leadLocks.run(`msg:${leadId}`, async () => {
      const lead = await this.rt.leads.fetchLead(leadId, false);
      await this.rt.leads.checkGuard(lead, { expected_pipeline: opts.expectedPipeline, expected_stage: opts.expectedStage });

      // Is there a chat conversation to send through? (avoids launching bots that cannot deliver)
      // (also needed to know the channel's button support and media limits)
      const needsTalk = this.cfg.confirm.mode === "auto" || this.cfg.confirm.mode === "messages";
      const needsChannel = valid.some((m) => m.attachment !== undefined || m.buttons?.length);
      const talk = needsTalk || needsChannel ? await this.findTalk(leadId) : undefined;
      if (talk === null && needsTalk) {
        throw new ToolError(
          "VALIDATION",
          `Lead ${leadId} has no chat conversation (WhatsApp, Instagram…): there is no channel to send the message through. Nothing was sent.`,
        );
      }
      const talkId = talk ? talk.id : undefined;

      // Channel without buttons (e.g. WhatsApp Lite via QR): convert them to text or reject, BEFORE sending anything
      const buttonless = !!talk?.origin && this.cfg.buttonlessOrigins.includes(talk.origin);
      const converted = new Set<number>();
      if (buttonless) {
        valid.forEach((m, i) => {
          if (!m.buttons?.length) return;
          if (this.cfg.buttonsFallback === "error") {
            throw new ToolError("VALIDATION", `This lead's channel (${talk!.origin}) does not show buttons. Send the message without buttons or write the options in the text.`);
          }
          const list = m.buttons.map((b, n) => `${n + 1}. ${b.text}${b.type === "url" && b.url ? `: ${b.url}` : ""}`).join("\n");
          valid[i] = this.validate({ text: `${m.text}\n\n${list}`, ...(m.attachment !== undefined ? { attachment: m.attachment } : {}) });
          converted.add(i);
        });
      }

      // Attachments: ALL are inspected, validated and uploaded BEFORE the first message is sent
      // (outside the slot, so a large upload never holds the template).
      const limits = this.limitsFor(talk?.origin);
      const prepared: Array<{ template: KTemplateAttachment | null; info?: AttachmentResult }> = [];
      for (let i = 0; i < valid.length; i++) {
        const m = valid[i]!;
        if (m.attachment === undefined) {
          prepared.push({ template: null });
          continue;
        }
        const fail = (msg: string): never => {
          throw new ToolError("VALIDATION", `Message ${i + 1}: ${msg}`);
        };
        let loaded;
        try {
          loaded = await this.rt.attachments.load(m.attachment, opts.files);
        } catch (e) {
          if (e instanceof ToolError) throw new ToolError(e.code, `Message ${i + 1}: ${e.message}`);
          throw e;
        }
        if (loaded.kind === "page") {
          if (this.cfg.webPageUrls === "error") fail(`${loaded.url} is a web page, not a file. Put the link in the text or send a direct file URL.`);
          const text = m.text.includes(loaded.url) ? m.text : `${m.text}\n\n${loaded.url}`;
          valid[i] = this.validate({ text, buttons: m.buttons });
          prepared.push({ template: null, info: { link: loaded.url, reason: "web_page" } });
          continue;
        }
        const type = templateType(loaded.mime);
        const size = loaded.bytes.length;
        let channelLink = false;
        if (limits) {
          const limitMB = type === "picture" ? limits.pictureMB : type === "video" ? limits.videoMB : limits.fileMB;
          if (size > limitMB * MB) {
            const what = type === "picture" ? "image" : type === "video" ? "video" : "file";
            if (this.cfg.oversizeMedia === "error") {
              fail(`the ${what} is ${(size / MB).toFixed(1)} MB and this channel (${talk!.origin}) delivers ${what}s up to ${limitMB} MB; above that the client gets a link instead of the file. Compress it or send a smaller file.`);
            }
            channelLink = true;
            log.warn("attachment above the channel limit: it will arrive as a link", { tenant: this.rt.tenant.id, leadId, size, limitMB, origin: talk!.origin });
          }
        }
        const up = opts.dryRun
          ? { id: "(dry_run)", name: loaded.fileName, mime: loaded.mime, size, reused: false }
          : await this.rt.attachments.upload(loaded);
        prepared.push({
          template: { id: up.id, name: up.name, type },
          info: { source: loaded.source, name: up.name, type, mime: up.mime, size: up.size, reused: up.reused, ...(channelLink ? { channel_link: true } : {}) },
        });
      }
      const extras = (i: number) => ({
        ...(converted.has(i) ? { buttons_as_text: true } : {}),
        ...(prepared[i]?.info ? { attachment: prepared[i]!.info } : {}),
      });

      const results: SendResult[] = [];
      for (let i = 0; i < valid.length; i++) {
        const enqueuedAt = Date.now();
        if (opts.dryRun) {
          const s = this.slots.find((x) => serves(x, valid[i]!.buttons?.length ? "buttons" : "text"))!;
          results.push({ index: i, status: "dry_run", ...extras(i), slot: { templateId: s.templateId, botId: s.botId }, queued_ms: 0, total_ms: 0 });
          continue;
        }
        const slot = await this.acquireSlot(valid[i]!.buttons?.length ? "buttons" : "text");
        const startedAt = Date.now();
        try {
          const d = await this.rt.templateLocks.run(`template:${slot.templateId}`, () => this.deliver(slot, leadId, valid[i]!, talkId, prepared[i]!.template));
          results.push({
            index: i,
            status: d.status,
            confirmed_by: d.by,
            ...extras(i),
            delivery_status: d.delivery ?? null,
            ...(d.messageId ? { message_id: d.messageId } : {}),
            slot: { templateId: slot.templateId, botId: slot.botId },
            queued_ms: startedAt - enqueuedAt,
            total_ms: Date.now() - enqueuedAt,
          });
          if (d.status === "sent") this.sent++;
          else this.unconfirmed++;
          await this.rt.audit.write({
            tenant: this.rt.tenant.id, actor: opts.actor, action: "send_message", entity: "lead", entityId: leadId,
            after: {
              text: valid[i]!.text, buttons: valid[i]!.buttons, templateId: slot.templateId, botId: slot.botId,
              ...(prepared[i]!.template ? { attachment: prepared[i]!.template } : {}),
            },
            result: d.status === "sent" ? "ok" : "unconfirmed",
          });
        } catch (e) {
          this.failed++;
          await this.rt.audit.write({
            tenant: this.rt.tenant.id, actor: opts.actor, action: "send_message", entity: "lead", entityId: leadId,
            after: { text: valid[i]!.text }, result: "error", detail: String((e as Error).message),
          });
          const prefix = i > 0 ? `${i} of ${valid.length} messages were sent; message ${i + 1} failed: ` : "";
          if (e instanceof ToolError) throw new ToolError(e.code, prefix + e.message, e.details);
          throw e;
        } finally {
          this.releaseSlot(slot);
        }
      }
      return results;
    });
  }

  // ───────────── Templates created and linked from chat ─────────────

  /** Templates of the account that carry the MCP mark. */
  private async managedTemplates(): Promise<KChatTemplate[]> {
    const all = await this.rt.kommo.getAll<KChatTemplate>("/api/v4/chats/templates", "chat_templates", { limit: 50 }, 10);
    return all.filter((t) => parseTemplateMark(t.name).managed);
  }

  /**
   * Reads from Kommo the templates linked to a salesbot and merges them with the configured slots.
   * Cached for a minute; `force` reads again. A failure keeps the current slots (it never blocks a send).
   */
  async refreshLinked(force = false): Promise<void> {
    if (!force && this.discoveredAt && Date.now() - this.discoveredAt < DISCOVERY_TTL_MS) return;
    if (this.discovering) return this.discovering;
    this.discovering = (async () => {
      try {
        const linked = new Map<number, number>();
        for (const t of await this.managedTemplates()) {
          const botId = parseTemplateMark(t.name).botId;
          if (botId) linked.set(t.id, botId);
        }
        const configured = new Set(this.cfg.slots.map((s) => s.templateId));
        // Drop (or update) linked slots that changed in Kommo; a busy one is updated when it is released
        this.slots = this.slots.filter((s) => !s.linked || s.busy || linked.has(s.templateId));
        for (const s of this.slots) {
          const botId = linked.get(s.templateId);
          if (s.linked && !s.busy && botId) s.botId = botId;
        }
        for (const [templateId, botId] of linked) {
          if (configured.has(templateId) || this.slots.some((s) => s.templateId === templateId)) continue;
          this.slots.push({ templateId, botId, kind: "any", busy: false, linked: true });
        }
        this.discoveredAt = Date.now();
      } catch (e) {
        log.warn("could not read the account's message templates", { tenant: this.rt.tenant.id, error: String(e) });
      } finally {
        this.discovering = undefined;
      }
    })();
    return this.discovering;
  }

  /** Creates a chat template with THIS token, so the MCP can edit it on every send. */
  async createTemplate(args: { name?: string; content?: string }, opts: { actor: string; dryRun?: boolean }) {
    const base = (args.name ?? "").trim() || "MCP Message";
    if (parseTemplateMark(base).managed) throw new ToolError("VALIDATION", "Give the name without the [MCP] mark: the server adds it.");
    const name = markedTemplateName(base);
    const content = args.content?.trim() || PLACEHOLDER;
    const nextSteps = [
      `In Kommo, create a salesbot whose only step is "Send message" with the template "${name}". Do not edit the template by hand: the MCP rewrites it on every send.`,
      "Share the salesbot's name or ID, and call link_message_bot with this template_id and that salesbot.",
    ];
    if (opts.dryRun) return { status: "dry_run" as const, name, content, next_steps: nextSteps };
    const res = await this.rt.kommo.post<{ _embedded?: { chat_templates?: Array<{ id: number; name: string }> } }>(
      "/api/v4/chats/templates",
      [{ name, content, is_editable: true, type: "amocrm" }],
    );
    const created = res?._embedded?.chat_templates?.[0];
    if (!created?.id) throw new ToolError("KOMMO_ERROR", "Kommo did not return the new template's ID.");
    await this.rt.audit.write({
      tenant: this.rt.tenant.id, actor: opts.actor, action: "create_message_template", entity: "template", entityId: created.id,
      after: { name, content }, result: "ok",
    });
    return { status: "created" as const, template_id: created.id, name: created.name ?? name, linked: false, next_steps: nextSteps };
  }

  /**
   * Links a template created by the MCP to the salesbot that sends it. The link is written in the template's name
   * (see MARK_RE), which also proves the template is editable with this token.
   */
  async linkBot(args: { template: string | number; bot: string | number }, opts: { actor: string; dryRun?: boolean }) {
    const managed = await this.managedTemplates();
    const tpl = this.findTemplate(managed, args.template);
    const bot = await this.rt.schema.bot(args.bot);
    if (bot.settings?.active === false) throw new ToolError("POLICY", `Salesbot "${bot.name}" is disabled: enable it in Kommo first.`);
    const mark = parseTemplateMark(tpl.name);
    // One salesbot sends one template: another template linked to the same bot is unlinked
    const others = managed.filter((t) => t.id !== tpl.id && parseTemplateMark(t.name).botId === bot.id);
    const result = {
      template_id: tpl.id,
      name: markedTemplateName(mark.base, bot.id),
      bot: { id: bot.id, name: bot.name },
      ...(mark.botId && mark.botId !== bot.id ? { replaced_bot_id: mark.botId } : {}),
      ...(others.length ? { unlinked_templates: others.map((t) => t.id) } : {}),
      note: `Check in Kommo that salesbot "${bot.name}" only sends the template "${markedTemplateName(mark.base, bot.id)}". From now on send_message uses this pair.`,
    };
    if (mark.botId === bot.id && !others.length) {
      await this.refreshLinked(true);
      return { status: "unchanged" as const, ...result };
    }
    if (opts.dryRun) return { status: "dry_run" as const, ...result };

    const rename = (id: number, name: string) =>
      this.rt.templateLocks.run(`template:${id}`, async () => {
        try {
          await this.rt.kommo.patch("/api/v4/chats/templates", [{ id, name }]);
        } catch (e) {
          if (e instanceof ToolError && /Template with id \d+ not found/i.test(e.message)) throw notEditable(id);
          throw e;
        }
      });
    await rename(tpl.id, result.name);
    for (const t of others) await rename(t.id, markedTemplateName(parseTemplateMark(t.name).base));
    await this.refreshLinked(true);
    await this.rt.audit.write({
      tenant: this.rt.tenant.id, actor: opts.actor, action: "link_message_bot", entity: "template", entityId: tpl.id,
      before: { name: tpl.name }, after: { name: result.name, bot_id: bot.id, unlinked: others.map((t) => t.id) }, result: "ok",
    });
    return { status: "linked" as const, ...result };
  }

  /** Templates the MCP manages (with their salesbot) and the configured slots. */
  async listTemplates() {
    const managed = await this.managedTemplates();
    await this.refreshLinked(true);
    return {
      can_send: this.slots.length > 0,
      templates: managed.map((t) => {
        const m = parseTemplateMark(t.name);
        return { template_id: t.id, name: t.name, bot_id: m.botId ?? null, linked: !!m.botId };
      }),
      configured_slots: this.cfg.slots.map((s) => ({ template_id: s.templateId, bot_id: s.botId, kind: s.kind })),
    };
  }

  private findTemplate(managed: KChatTemplate[], ref: string | number): KChatTemplate {
    const byId = typeof ref === "number" || /^\d+$/.test(String(ref).trim()) ? Number(ref) : undefined;
    const norm = (x: string) => x.normalize("NFD").replace(/\p{M}/gu, "").trim().toLowerCase();
    const hits = byId !== undefined
      ? managed.filter((t) => t.id === byId)
      : managed.filter((t) => norm(t.name) === norm(String(ref)) || norm(parseTemplateMark(t.name).base) === norm(String(ref)));
    if (hits.length === 1) return hits[0]!;
    if (hits.length > 1) throw new ToolError("AMBIGUOUS", `Several MCP templates match "${String(ref)}": ${hits.map((t) => `${t.id} (${t.name})`).join(", ")}. Use the ID.`);
    const list = managed.length ? managed.map((t) => `${t.id} (${t.name})`).join(", ") : "none yet";
    throw new ToolError(
      "NOT_FOUND",
      `"${String(ref)}" is not a template created by the MCP. Templates created by the MCP: ${list}. ` +
        "Templates made by hand in Kommo or by another integration cannot be used (Kommo does not let this token edit them): create one with create_message_template.",
    );
  }

  // ───────────── Slot queue (FIFO) ─────────────

  private acquireSlot(kind: MsgKind): Promise<Slot> {
    // Prefer specific slots; "any" is the wildcard
    const free =
      this.slots.find((s) => !s.busy && s.kind === kind) ?? this.slots.find((s) => !s.busy && s.kind === "any");
    if (free) {
      free.busy = true;
      return Promise.resolve(free);
    }
    return new Promise((resolve) => this.waiters.push({ kind, resolve }));
  }

  private releaseSlot(slot: Slot): void {
    const i = this.waiters.findIndex((w) => serves(slot, w.kind));
    if (i >= 0) {
      const [w] = this.waiters.splice(i, 1);
      w!.resolve(slot); // handed over directly, stays busy
    } else {
      slot.busy = false;
    }
  }

  // ───────────── Send cycle ─────────────

  private async deliver(
    slot: Slot,
    leadId: number,
    msg: OutgoingMessage,
    talkId: number | undefined,
    attachment: KTemplateAttachment | null,
  ): Promise<{ status: "sent" | "unconfirmed"; by?: SendResult["confirmed_by"]; delivery?: string | null; messageId?: string }> {
    const kommo = this.rt.kommo;
    const buttons = msg.buttons ?? [];

    // 1. Write the template. Kommo rejects buttons: [] and omitting the field keeps the old ones:
    //    "any" templates are cleared with [null]; "text" templates never get the field.
    const item: Record<string, unknown> = { id: slot.templateId, content: msg.text };
    if (buttons.length) item.buttons = buttons;
    else if (slot.kind === "any") item.buttons = [null];
    // Same as buttons: omitting "attachment" KEEPS the previous file, so it is always sent (null = remove).
    item.attachment = attachment;
    try {
      await kommo.patch("/api/v4/chats/templates", [item]);
    } catch (e) {
      if (e instanceof ToolError && /Template with id \d+ not found/i.test(e.message)) {
        throw new ToolError(
          "POLICY",
          `Template ${slot.templateId} cannot be edited with this account's token: Kommo only lets an integration edit the templates it created. Create one with create_message_template, make salesbot ${slot.botId} send it and link them with link_message_bot.`,
        );
      }
      throw e;
    }

    // 2. Verify
    if (this.cfg.verifyTemplate) {
      const tpl = await kommo.get<KChatTemplate>(`/api/v4/chats/templates/${slot.templateId}`);
      if (!tpl) throw new ToolError("NOT_FOUND", `Template ${slot.templateId} does not exist (check the account configuration).`);
      const okContent = tpl.content?.trim() === msg.text;
      const saved = (tpl.buttons ?? []).filter((b): b is KTemplateButton => b !== null && typeof b === "object");
      const okButtons = saved.length === buttons.length &&
        buttons.every((b, i) => saved[i]?.text === b.text && (b.type !== "url" || saved[i]?.url === b.url));
      const okAttachment = (tpl.attachment?.id ?? null) === (attachment?.id ?? null);
      if (!okContent || !okButtons || !okAttachment) {
        throw new ToolError(
          "KOMMO_ERROR",
          !okButtons && slot.kind === "text"
            ? `Text template ${slot.templateId} has saved buttons (Kommo does not allow removing them). Create a new template for text.`
            : "The template was not saved as expected; the bot was not launched to avoid sending a wrong message.",
        );
      }
    }

    // 3. Launch the salesbot (asynchronous in Kommo)
    const sinceSec = Math.floor(Date.now() / 1000) - 2;
    const launchedAt = Date.now();
    await this.rt.leads.launchBot(slot.botId, leadId);

    // 4. Hold the slot until confirmed
    const c = this.cfg.confirm;
    if (c.mode === "delay") {
      await sleep(c.minHoldMs);
      return { status: "sent", by: "delay" };
    }
    const deadline = launchedAt + c.timeoutMs;
    await sleep(Math.min(c.minHoldMs, c.pollIntervalMs));
    while (Date.now() < deadline) {
      let found: { by: "messages" | "events"; delivery?: string | null; messageId?: string } | null = null;
      if (talkId && this.messagesReadable && c.mode !== "events") {
        found = await this.outgoingInTalk(talkId, sinceSec, msg.text);
      }
      if (!found && (c.mode === "events" || (c.mode === "auto" && !this.messagesReadable))) {
        found = (await this.outgoingMessageSeen(leadId, sinceSec)) ? { by: "events" } : null;
      }
      if (found) {
        const rest = launchedAt + c.minHoldMs - Date.now();
        if (rest > 0) await sleep(rest);
        return { status: "sent", ...found };
      }
      await sleep(c.pollIntervalMs);
    }
    log.warn("message not confirmed", { tenant: this.rt.tenant.id, leadId, templateId: slot.templateId });
    return { status: "unconfirmed" };
  }

  /** false if the token cannot read messages (list_external_messages scope): events are used instead. */
  private messagesReadable = true;
  private usedMessages = new Set<string>();

  /**
   * The lead's most recent conversation (talk). null = the lead has none;
   * undefined = could not be determined (does not block the send).
   */
  private async findTalk(leadId: number): Promise<{ id: number; origin: string | null } | null | undefined> {
    try {
      const res = await this.rt.kommo.get<{ _embedded?: { talks?: Array<{ talk_id: number; updated_at: number; entity_id: number | null; origin?: string }> } }>(
        "/api/v4/talks",
        { "filter[entity_type]": "lead", "filter[entity_id]": leadId, limit: 10 },
      );
      const talks = (res?._embedded?.talks ?? []).filter((t) => t.entity_id === leadId);
      if (!talks.length) return null;
      const t = talks.sort((a, b) => b.updated_at - a.updated_at)[0]!;
      return { id: t.talk_id, origin: t.origin ?? null };
    } catch (e) {
      log.warn("could not read the lead's conversation", { leadId, error: String(e) });
      return undefined;
    }
  }

  /** Looks in the conversation for a new outgoing message with the same text that was sent. */
  private async outgoingInTalk(talkId: number, sinceSec: number, text: string) {
    let res: { _embedded?: { messages?: Array<{ id: string; type: string; text?: string; created_at: number; delivery_status?: string | null }> } } | null;
    try {
      res = await this.rt.kommo.get(`/api/v4/talks/${talkId}/messages`, { limit: 50 });
    } catch (e) {
      if (e instanceof ToolError && e.code === "POLICY") {
        this.messagesReadable = false; // the token cannot read messages: confirm by events
        log.warn("the token cannot read conversation messages; confirming by events", { tenant: this.rt.tenant.id });
        return null;
      }
      throw e;
    }
    const norm = (t: string) => t.replace(/\r\n/g, "\n").trim();
    const hit = (res?._embedded?.messages ?? []).find(
      (m) => m.type === "outgoing" && m.created_at >= sinceSec && !this.usedMessages.has(m.id) && norm(m.text ?? "") === norm(text),
    );
    if (!hit) return null;
    this.usedMessages.add(hit.id);
    if (this.usedMessages.size > 2000) this.usedMessages.delete(this.usedMessages.values().next().value!);
    return { by: "messages" as const, delivery: hit.delivery_status ?? null, messageId: hit.id };
  }

  private async outgoingMessageSeen(leadId: number, sinceSec: number): Promise<boolean> {
    const res = await this.rt.kommo.get<{ _embedded?: { events?: KEvent[] } }>("/api/v4/events", {
      "filter[type]": "outgoing_chat_message",
      "filter[entity]": "lead",
      "filter[entity_id]": leadId,
      "filter[created_at][from]": sinceSec,
      limit: 10,
    });
    const fresh = (res?._embedded?.events ?? []).find((e) => !this.usedEvents.has(e.id));
    if (!fresh) return false;
    this.usedEvents.add(fresh.id);
    if (this.usedEvents.size > 2000) {
      const first = this.usedEvents.values().next().value;
      if (first !== undefined) this.usedEvents.delete(first);
    }
    return true;
  }
}

function notEditable(id: number): ToolError {
  return new ToolError(
    "POLICY",
    `Template ${id} cannot be edited with this connection's token: Kommo only lets an integration edit the templates it created. Create a new one with create_message_template.`,
  );
}
