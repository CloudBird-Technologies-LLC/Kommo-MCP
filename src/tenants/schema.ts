import { z } from "zod";

export const TOOLSETS = ["read", "write", "messaging", "bots"] as const;
export type Toolset = (typeof TOOLSETS)[number];

const ApiKeySchema = z.object({
  /** Descriptive name (shown in the audit log), e.g. "n8n-production". */
  label: z.string().min(1),
  /** Hex SHA-256 of the API key. The plain key is never stored. Generate with `npm run keygen`. */
  sha256: z.string().regex(/^[a-f0-9]{64}$/i, "sha256 must be a 64-character hex hash"),
  toolsets: z.array(z.enum(TOOLSETS)).min(1).default(["read"]),
});

export const MessagingSchema = z.object({
  /**
   * Template + salesbot pairs. Each salesbot must be set up in Kommo to send ITS template.
   * With several pairs, messages to different leads are sent in parallel.
   * Optional: pairs created from chat (create_message_template + link_message_bot) are read from Kommo
   * itself and added to these.
   */
  slots: z
    .array(
      z.object({
        templateId: z.number().int().positive(),
        botId: z.number().int().positive(),
        /**
         * "any" (default): one template for everything; for text-only messages the buttons are
         *   cleared with buttons: [null] (Kommo rejects [] and omitting the field keeps the old ones).
         * "text": the template never has buttons. "buttons": it always has ≥1 button.
         */
        kind: z.enum(["any", "text", "buttons"]).default("any"),
      }),
    )
    .default([]),
  maxLength: z.number().int().positive().default(4096),
  maxButtons: z.number().int().min(0).default(3),
  maxButtonTextLength: z.number().int().positive().default(20),
  /**
   * Channels (conversation origin) that do NOT show buttons. WhatsApp Lite (QR) =
   * "com.amocrm.amocrmwa". There, buttons are handled according to buttonsFallback.
   */
  buttonlessOrigins: z.array(z.string()).default(["com.amocrm.amocrmwa"]),
  /** "text": turn the buttons into a numbered list in the message · "error": do not send. */
  buttonsFallback: z.enum(["text", "error"]).default("text"),
  /** Maximum attachment size in MB (the Kommo Drive accepts up to 300 MB). */
  maxAttachmentMB: z.number().positive().max(300).default(100),
  /** Accept attachments by URL (public https; private IPs are always blocked). false = base64/binary only. */
  allowAttachmentUrls: z.boolean().default(true),
  /**
   * What to do when an attachment URL is a web page instead of a file:
   * "link" = nothing is downloaded or uploaded; the URL goes in the message text · "error" = reject.
   */
  webPageUrls: z.enum(["link", "error"]).default("link"),
  /**
   * Media limits per channel (conversation origin). Above them the channel does not deliver the
   * media itself (Kommo turns it into a kommo.cc link). WhatsApp: images 5 MB, video/audio 16 MB, documents 100 MB.
   */
  channelMediaLimits: z
    .array(
      z.object({
        /** Origins this rule applies to (substring match, e.g. "amocrmwa", "waba", "whatsapp"). */
        origins: z.array(z.string().min(1)).min(1),
        pictureMB: z.number().positive(),
        videoMB: z.number().positive(),
        fileMB: z.number().positive(),
      }),
    )
    .default([{ origins: ["amocrmwa", "waba", "whatsapp"], pictureMB: 5, videoMB: 16, fileMB: 100 }]),
  /**
   * A file above the channel limit. The Kommo Drive classifies files by their content (an MP4 is always a
   * video, whatever its name), so it cannot be forced to go as a document: the channel delivers a kommo.cc link.
   * "link" = send it anyway and flag it (channel_link: true) · "error" = reject it so a smaller file is sent.
   */
  oversizeMedia: z.enum(["link", "error"]).default("link"),
  /** Verify with a GET that the template holds the exact content before launching the bot. */
  verifyTemplate: z.boolean().default(true),
  confirm: z
    .object({
      /**
       * "auto" (recommended): confirms by reading the lead's conversation (outgoing message with the same
       *   text + delivery_status). Needs the token's list_external_messages scope; without it, events
       *   are used automatically.
       * "messages": conversation only · "events": outgoing_chat_message event · "delay": fixed time.
       */
      mode: z.enum(["auto", "messages", "events", "delay"]).default("auto"),
      /** Minimum time the template is held after launching the bot. */
      minHoldMs: z.number().int().nonnegative().default(2500),
      /** Maximum time waiting for confirmation. */
      timeoutMs: z.number().int().positive().default(20000),
      pollIntervalMs: z.number().int().positive().default(2000),
    })
    .default({ mode: "auto", minHoldMs: 2500, timeoutMs: 20000, pollIntervalMs: 2000 }),
});

const PolicySchema = z.object({
  /** Writable lead fields (name, code or ID). Empty/absent = none. ["*"] = all. */
  writableLeadFields: z.array(z.union([z.string(), z.number()])).default([]),
  writableContactFields: z.array(z.union([z.string(), z.number()])).default([]),
  /** Pipelines leads may be moved to (name or ID). ["*"] = all. */
  allowedPipelines: z.array(z.union([z.string(), z.number()])).default(["*"]),
  /** Allow moving to "Won" (142) / "Lost" (143). */
  allowCloseLeads: z.boolean().default(false),
  /** Allow creating tags that do not exist in the account. */
  allowCreateTags: z.boolean().default(false),
  /** Allow clearing fields. */
  allowClearFields: z.boolean().default(false),
  /** Salesbots that may be launched, by name or ID. ["*"] = all. */
  allowedBots: z.array(z.union([z.string(), z.number()])).default([]),
  /** Writable native lead properties (besides custom fields). */
  writableLeadProps: z.array(z.enum(["name", "price"])).default([]),
  /**
   * Users leads may be assigned to (name, email or ID). ["*"] = all active users.
   * Also defines the rotation for responsible="next" ("hand it to another agent").
   */
  assignableUsers: z.array(z.union([z.string(), z.number()])).default(["*"]),
});

export const TenantSchema = z.object({
  id: z.string().regex(/^[a-z0-9_-]+$/i, "id only accepts letters, digits, - and _"),
  name: z.string().min(1),
  subdomain: z.string().min(1),
  /** Long-lived token. Accepts "${VARIABLE_NAME}" to read it from the environment. */
  token: z.string().min(1),
  timezone: z.string().default("UTC"),
  /** Requests per second for this account (default KOMMO_ACCOUNT_RPS). */
  rps: z.number().positive().max(7).optional(),
  /** "v4" (POST /api/v4/bots/{id}/run) or "v2" (POST /api/v2/salesbot/run, legacy). */
  salesbotApi: z.enum(["v4", "v2"]).default("v4"),
  apiKeys: z.array(ApiKeySchema).min(1),
  messaging: MessagingSchema.optional(),
  policy: PolicySchema.default(PolicySchema.parse({})),
});

/** Partner key: access to several accounts (Claude Code, Codex, the partner's n8n…). */
const PartnerKeySchema = z.object({
  label: z.string().min(1),
  sha256: z.string().regex(/^[a-f0-9]{64}$/i, "sha256 must be a 64-character hex hash"),
  toolsets: z.array(z.enum(TOOLSETS)).min(1).default(["read"]),
  /** Accessible account IDs, or ["*"] for all. */
  tenants: z.array(z.string()).min(1),
});

export const TenantsFileSchema = z.object({
  tenants: z.array(TenantSchema),
  partners: z.array(PartnerKeySchema).default([]),
});

export type TenantConfig = z.infer<typeof TenantSchema>;
export type TenantPolicy = z.infer<typeof PolicySchema>;
export type MessagingConfig = z.infer<typeof MessagingSchema>;
export type ApiKeyConfig = z.infer<typeof ApiKeySchema>;
export type PartnerKeyConfig = z.infer<typeof PartnerKeySchema>;
