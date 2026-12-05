/**
 * Per-request Kommo credentials: the client (n8n credential, Claude/Codex MCP config, REST caller…) sends the
 * Kommo subdomain and long-lived token with every request, so the server stores no account data.
 *
 * Settings are read from the URL query or from headers (set by whoever configures the client, never by the
 * model), with safe defaults:
 *   subdomain    ?subdomain=      X-Kommo-Subdomain    required
 *   token                         X-Kommo-Token        required (or Authorization: Bearer <token>)
 *   timezone     ?timezone=       X-Kommo-Timezone     default: the account's own (read from Kommo)
 *   toolsets     ?toolsets=       X-Kommo-Toolsets     default: read,write,messaging,bots
 *   template_id  ?template_id=    X-Kommo-Template-Id  messaging slot(s), comma-separated
 *   bot_id       ?bot_id=         X-Kommo-Bot-Id       salesbot(s) for those templates
 *   messaging    ?messaging=      X-Kommo-Messaging    full messaging settings (JSON or base64)
 *   policy       ?policy=         X-Kommo-Policy       policy overrides (JSON or base64)
 *   agent        ?agent=          X-Kommo-Agent        label for the audit log
 */
import { TOOLSETS, type TenantConfig, TenantSchema, type Toolset } from "./schema.js";
import { isValidTimeZone } from "../validation/dates.js";
import type { DynamicAccount } from "../services/runtime.js";

export class ConnectionError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
  }
}

/** Reads a setting by its query name and header name. */
export type ParamGetter = (query: string, header: string) => string | undefined;

/**
 * Default policy for per-request credentials. Whoever holds the token already controls the account, so the
 * defaults allow normal agent work; irreversible or noisy actions stay off unless the policy turns them on.
 */
export const REQUEST_DEFAULT_POLICY = {
  writableLeadFields: ["*"],
  writableContactFields: ["*"],
  writableLeadProps: ["name", "price"],
  allowedPipelines: ["*"],
  allowCloseLeads: false,
  allowCreateTags: false,
  allowClearFields: false,
  allowedBots: ["*"],
  assignableUsers: ["*"],
};

const SUBDOMAIN_RE = /^[a-z0-9][a-z0-9-]{0,62}$/;

/** "acme", "acme.kommo.com" or "https://acme.kommo.com/" → "acme". */
export function normalizeSubdomain(raw: string): string {
  const s = raw.trim().toLowerCase().replace(/^https?:\/\//, "").replace(/\/.*$/, "").replace(/\.kommo\.com$/, "");
  if (!SUBDOMAIN_RE.test(s)) throw new ConnectionError(400, `Invalid Kommo subdomain: "${raw}". Use the part before .kommo.com.`);
  return s;
}

function jsonParam(name: string, raw: string): Record<string, unknown> {
  let text = raw.trim();
  if (!text.startsWith("{")) {
    const decoded = Buffer.from(text, "base64").toString("utf8").trim();
    if (decoded.startsWith("{")) text = decoded;
  }
  try {
    const v = JSON.parse(text) as unknown;
    if (v && typeof v === "object" && !Array.isArray(v)) return v as Record<string, unknown>;
  } catch {
    /* fall through */
  }
  throw new ConnectionError(400, `${name} must be a JSON object (or base64 of one)`);
}

function idList(name: string, raw: string | undefined): number[] {
  if (raw === undefined) return [];
  const ids = raw.split(",").map((s) => s.trim()).filter(Boolean).map(Number);
  if (!ids.length || ids.some((n) => !Number.isInteger(n) || n <= 0)) throw new ConnectionError(400, `${name} must be positive integer IDs, comma-separated`);
  return ids;
}

export interface ParsedConnection {
  account: DynamicAccount;
  toolsets: Set<Toolset>;
  actor: string;
}

/** Builds the account from the request's credentials and settings. Throws ConnectionError (400) on bad input. */
export function parseConnection(subdomainRaw: string, token: string, get: ParamGetter): ParsedConnection {
  const subdomain = normalizeSubdomain(subdomainRaw);
  if (token.length < 20 || /\s/.test(token)) throw new ConnectionError(401, "The Kommo token looks invalid (it must be the long-lived token, without spaces)");

  const tz = get("timezone", "x-kommo-timezone");
  if (tz !== undefined && !isValidTimeZone(tz)) throw new ConnectionError(400, `Invalid time zone: "${tz}" (use an IANA name such as America/Bogota)`);

  let toolsets = new Set<Toolset>(TOOLSETS);
  const ts = get("toolsets", "x-kommo-toolsets");
  if (ts !== undefined) {
    const list = ts.split(",").map((s) => s.trim()).filter(Boolean);
    const bad = list.filter((s) => !(TOOLSETS as readonly string[]).includes(s));
    if (!list.length || bad.length) throw new ConnectionError(400, `Invalid toolsets: "${ts}". Use: ${TOOLSETS.join(", ")}`);
    toolsets = new Set(list as Toolset[]);
  }

  let messaging: Record<string, unknown> | undefined;
  const m = get("messaging", "x-kommo-messaging");
  if (m !== undefined) messaging = jsonParam("messaging", m);
  const templates = idList("template_id", get("template_id", "x-kommo-template-id"));
  const bots = idList("bot_id", get("bot_id", "x-kommo-bot-id"));
  if (templates.length || bots.length) {
    if (templates.length !== bots.length) throw new ConnectionError(400, "template_id and bot_id must have the same number of IDs (one salesbot per template)");
    messaging = { ...(messaging ?? {}), slots: templates.map((templateId, i) => ({ templateId, botId: bots[i]!, kind: "any" })) };
  }

  const p = get("policy", "x-kommo-policy");
  const policy = { ...REQUEST_DEFAULT_POLICY, ...(p !== undefined ? jsonParam("policy", p) : {}) };

  const agent = get("agent", "x-kommo-agent")?.slice(0, 64) || "agent";
  const parsed = TenantSchema.safeParse({
    id: subdomain,
    name: subdomain,
    subdomain,
    token,
    timezone: tz ?? "UTC",
    apiKeys: [{ label: agent, sha256: "0".repeat(64), toolsets: [...toolsets] }],
    ...(messaging ? { messaging } : {}),
    policy,
  });
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    throw new ConnectionError(400, `Invalid connection settings (${issue?.path.join(".") || "?"}): ${issue?.message ?? parsed.error.message}`);
  }
  const tenant: TenantConfig = parsed.data;
  // Without template_id/bot_id the messaging tools stay: the agent can create the template and link the
  // salesbot from chat (create_message_template + link_message_bot), and send_message reads that pair from Kommo.
  return { account: { tenant, timezoneKnown: tz !== undefined }, toolsets, actor: `${agent}@${subdomain}` };
}
