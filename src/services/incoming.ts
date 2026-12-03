import { ToolError } from "../errors.js";
import type { TenantRuntime } from "./runtime.js";

/**
 * Normalizes Kommo's "incoming message" webhook and builds the lead's full context.
 *
 * Replaces, in one step, the first part of a Message Catcher-style flow:
 *   Incoming Message → Get Lead → Lead Exist → Get Contact → Contact Exist → Get Pipeline →
 *   Pipeline Exist → Search Stage in Pipeline → Stage Exist → Search Contact Data → is Attachment / is Text
 *
 * Accepts the body as n8n delivers it (flat keys "message[add][0][text]") or nested
 * ({ message: { add: [ { text } ] } }).
 */

export type MessageKind = "text" | "voice" | "picture" | "video" | "file" | "sticker" | "location" | "contact" | "unsupported_media" | "other";

export interface IncomingMessage {
  id: string | null;
  chat_id: string | null;
  talk_id: number | null;
  contact_id: number | null;
  lead_id: number | null;
  entity_type: string | null;
  /** incoming (from the customer) / outgoing (sent from Kommo) */
  direction: string | null;
  author: { type: string | null; name: string | null };
  origin: string | null;
  created_at: string | null;
  kind: MessageKind;
  text: string | null;
  attachment: { type: string | null; link: string | null; file_name: string | null } | null;
}

export type SkipReason =
  | "not_incoming"
  | "author_not_external"
  | "not_a_lead"
  | "lead_not_found"
  | "lead_closed"
  | "talk_mismatch"
  | "empty_message";

/** Flattens a nested object into form-style keys: a[b][0][c]. */
export function flattenPayload(input: unknown, prefix = "", out: Record<string, string> = {}): Record<string, string> {
  if (input === null || input === undefined) return out;
  if (typeof input !== "object") {
    if (prefix) out[prefix] = String(input);
    return out;
  }
  for (const [k, v] of Object.entries(input as Record<string, unknown>)) {
    const key = prefix ? `${prefix}[${k}]` : k;
    if (v !== null && typeof v === "object") flattenPayload(v, key, out);
    else if (v !== undefined && v !== null) out[key] = String(v);
  }
  return out;
}

const MEDIA_PLACEHOLDER = /mensaje multimedia|multimedia message|media message|mensagem multim[ií]dia/i;
const KNOWN_KINDS = new Set(["text", "voice", "picture", "video", "file", "sticker", "location", "contact"]);

/** Reads the account and messages from a Kommo webhook (flat or nested keys). */
export function parseIncomingWebhook(payload: unknown): { subdomain: string | null; accountId: number | null; messages: IncomingMessage[] } {
  if (!payload || typeof payload !== "object") throw new ToolError("VALIDATION", "payload must be the Kommo webhook body (an object).");
  const flat = flattenPayload(payload);
  const str = (k: string) => {
    const v = flat[k]?.trim();
    return v ? v : null;
  };
  const int = (k: string) => {
    const v = str(k);
    return v && /^\d+$/.test(v) ? Number(v) : null;
  };

  const messages: IncomingMessage[] = [];
  for (let i = 0; i < 50; i++) {
    const p = `message[add][${i}]`;
    if (!Object.keys(flat).some((k) => k.startsWith(`${p}[`))) break;
    const text = str(`${p}[text]`);
    const attType = str(`${p}[attachment][type]`);
    const attLink = str(`${p}[attachment][link]`);
    const declared = (attType ?? str(`${p}[message_type]`) ?? "text").toLowerCase();
    let kind: MessageKind = KNOWN_KINDS.has(declared) ? (declared as MessageKind) : "other";
    if (kind === "text" && !attLink && text && MEDIA_PLACEHOLDER.test(text)) kind = "unsupported_media";
    const entityType = str(`${p}[entity_type]`);
    const createdSec = int(`${p}[created_at]`);
    messages.push({
      id: str(`${p}[id]`),
      chat_id: str(`${p}[chat_id]`),
      talk_id: int(`${p}[talk_id]`),
      contact_id: int(`${p}[contact_id]`),
      lead_id: entityType === "lead" ? int(`${p}[entity_id]`) ?? int(`${p}[element_id]`) : null,
      entity_type: entityType,
      direction: str(`${p}[type]`),
      author: { type: str(`${p}[author][type]`), name: str(`${p}[author][name]`) },
      origin: str(`${p}[origin]`),
      created_at: createdSec ? new Date(createdSec * 1000).toISOString() : null,
      kind,
      text,
      attachment: attType || attLink ? { type: attType, link: attLink, file_name: str(`${p}[attachment][file_name]`) } : null,
    });
  }
  return { subdomain: str("account[subdomain]"), accountId: int("account[id]"), messages };
}

interface KTalk {
  talk_id: number;
  entity_id: number | null;
  entity_type: string | null;
  contact_id: number | null;
  origin: string;
  status: string;
  is_in_work: boolean;
  is_read: boolean;
}

export class IncomingService {
  constructor(private readonly rt: TenantRuntime) {}

  async context(payload: unknown, opts: { verifyTalk: boolean; skipClosed: boolean }) {
    const parsed = parseIncomingWebhook(payload);
    const tenant = this.rt.tenant;
    if (parsed.subdomain && parsed.subdomain.toLowerCase() !== tenant.subdomain.toLowerCase()) {
      throw new ToolError(
        "POLICY",
        `The webhook is from account "${parsed.subdomain}" but this key/account is "${tenant.subdomain}". It was not processed.`,
      );
    }
    const message = parsed.messages[0];
    if (!message) throw new ToolError("VALIDATION", "The webhook has no message[add][0]. Is it the incoming messages webhook?");

    const result = {
      account: { id: tenant.id, subdomain: tenant.subdomain },
      message,
      batch_size: parsed.messages.length,
      should_process: false,
      skip_reason: null as SkipReason | null,
      talk: null as null | { id: number; status: string; is_in_work: boolean; is_read: boolean; origin: string },
      context: null as Awaited<ReturnType<TenantRuntime["leads"]["getLeadContext"]>> | null,
    };
    const skip = (reason: SkipReason) => ({ ...result, should_process: false, skip_reason: reason });

    // Cheap filters first (no Kommo calls)
    if (message.direction && message.direction !== "incoming") return skip("not_incoming");
    if (message.author.type && message.author.type !== "external") return skip("author_not_external");
    if (!message.lead_id) return skip("not_a_lead");
    if (message.kind === "text" && !message.text) return skip("empty_message");

    // Lead → contact → pipeline → stage (2 requests; pipeline/stage from cache)
    try {
      result.context = await this.rt.leads.getLeadContext(message.lead_id);
    } catch (e) {
      if (e instanceof ToolError && e.code === "NOT_FOUND") return skip("lead_not_found");
      throw e;
    }

    // The conversation must belong to this lead (protects against tampered webhooks)
    if (opts.verifyTalk && message.talk_id) {
      const talk = await this.rt.kommo.get<KTalk>(`/api/v4/talks/${message.talk_id}`).catch((e) => {
        if (e instanceof ToolError && (e.code === "NOT_FOUND" || e.code === "POLICY")) return null;
        throw e;
      });
      if (talk) {
        result.talk = { id: talk.talk_id, status: talk.status, is_in_work: talk.is_in_work, is_read: talk.is_read, origin: talk.origin };
        if (talk.entity_type === "lead" && talk.entity_id && talk.entity_id !== message.lead_id) return skip("talk_mismatch");
      }
    }

    if (opts.skipClosed && result.context.lead.is_closed) return skip("lead_closed");
    return { ...result, should_process: true };
  }
}
