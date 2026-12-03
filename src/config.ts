import { z } from "zod";

const EnvSchema = z.object({
  PORT: z.coerce.number().int().positive().default(3000),
  HOST: z.string().default("0.0.0.0"),
  TENANTS_FILE: z.string().default("./tenants.json"),
  /**
   * The tenants.json content itself (JSON or base64 of it). Wins over TENANTS_FILE. Handy on Docker panels
   * (Easypanel, Coolify…) where an environment variable is easier than mounting a file.
   */
  TENANTS_JSON: z.string().optional().transform((v) => (v?.trim() ? v : undefined)),
  /** Audit log (JSONL with lead data). "off" disables it, so the server writes nothing to disk. */
  AUDIT_LOG_FILE: z.string().default("./data/audit.log"),
  LOG_LEVEL: z.enum(["debug", "info", "warn", "error"]).default("info"),

  /** Global limit (all accounts together). Kommo documents 7 req/s and blocks the IP with a 403 on abuse. */
  KOMMO_GLOBAL_RPS: z.coerce.number().positive().default(7),
  /** Default limit per Kommo account (can be overridden per account). */
  KOMMO_ACCOUNT_RPS: z.coerce.number().positive().default(6),
  /** Global pause when Kommo answers a blocking 403 (not a permissions one). */
  KOMMO_BLOCK_COOLDOWN_MS: z.coerce.number().int().nonnegative().default(120_000),
  /** If Kommo asks to wait longer than this (429 retry_after), there is no retry: fail fast. */
  KOMMO_MAX_RETRY_WAIT_MS: z.coerce.number().int().nonnegative().default(5_000),
  KOMMO_TIMEOUT_MS: z.coerce.number().int().positive().default(15_000),

  SCHEMA_CACHE_TTL_MS: z.coerce.number().int().nonnegative().default(300_000),

  /** Maximum inbound requests per API key per minute (0 = unlimited). Stops looping agents. */
  INBOUND_RPM_PER_KEY: z.coerce.number().int().nonnegative().default(120),
  /** Invalid-API-key attempts allowed per IP per minute before answering 429. */
  AUTH_FAILS_PER_MIN: z.coerce.number().int().nonnegative().default(20),
  /**
   * Allowed browser origins (comma-separated). Requests with an Origin header not listed here are rejected
   * (DNS rebinding / CSRF protection from the MCP spec). n8n, Claude Code and Codex send no Origin.
   */
  ALLOWED_ORIGINS: z.string().default(""),
  /**
   * Maximum request body in MB (JSON or multipart; read only after authentication). base64 takes ~1.37× the
   * file size, so 140 MB fits a 100 MB file in base64. Multipart (binary) has no such overhead.
   */
  MAX_BODY_MB: z.coerce.number().positive().max(450).default(140),
  /** Number of proxies in front (Easypanel/Traefik = 1) to get the client's real IP. */
  TRUST_PROXY: z.coerce.number().int().nonnegative().default(0),

  /**
   * Public HTTPS URL of this server (e.g. https://mcp.example.com). When set, OAuth 2.1 is enabled for MCP
   * clients that cannot send a header (claude.ai / Claude Desktop connectors, `codex mcp login`…).
   * Header API keys keep working either way.
   */
  PUBLIC_URL: z
    .string()
    .url()
    .refine((u) => !/[?#]/.test(u), "PUBLIC_URL must not have a query or fragment")
    .optional()
    .or(z.literal("").transform(() => undefined)),
  /**
   * Secret that seals OAuth tokens and client registrations (the server stores nothing). Use 32+ random
   * characters and keep it stable: changing it disconnects every OAuth client. Without it, a random one is
   * used and OAuth connections stop working when the server restarts.
   */
  OAUTH_SECRET: z.string().min(32, "OAUTH_SECRET must have at least 32 characters").optional().or(z.literal("").transform(() => undefined)),
  /** Lifetime of OAuth access tokens (clients renew them with the refresh token). */
  OAUTH_ACCESS_TTL_MIN: z.coerce.number().int().positive().default(60),
  /** Lifetime of OAuth refresh tokens; after this the user pastes the key again. */
  OAUTH_REFRESH_TTL_DAYS: z.coerce.number().int().positive().default(90),

  /**
   * Accept Kommo credentials sent with each request (subdomain + token). The server then stores no account
   * data. true by default.
   */
  ALLOW_REQUEST_CREDENTIALS: z
    .enum(["true", "false", "1", "0"])
    .default("true")
    .transform((v) => v === "true" || v === "1"),
  /**
   * Where the server keeps its access keys (sha256 hashes only). Keys are created at /admin, with the admin API
   * or with `node dist/cli.js keys create <label>`. Once one exists, requests with Kommo credentials must send one.
   */
  ACCESS_KEYS_FILE: z.string().default("./data/access-keys.json"),
  /**
   * Password of the admin page (/admin) and the admin API (/admin/api/keys). Unset = both disabled (404).
   * At least 24 characters.
   */
  ADMIN_TOKEN: z.string().min(24, "ADMIN_TOKEN must have at least 24 characters").optional().or(z.literal("").transform(() => undefined)),
  /**
   * Optional, legacy: extra access keys as sha256 hashes (comma-separated). They work like keys created on the
   * server but cannot be revoked from it.
   */
  ACCESS_KEYS: z
    .string()
    .default("")
    .transform((v) => v.split(",").map((s) => s.trim().toLowerCase()).filter(Boolean))
    .refine((list) => list.every((h) => /^[a-f0-9]{64}$/.test(h)), "ACCESS_KEYS must be sha256 hashes (64 hex characters), comma-separated"),

  /** stdio mode: Kommo credentials for a local agent (instead of tenants.json). */
  KOMMO_SUBDOMAIN: z.string().optional(),
  KOMMO_TOKEN: z.string().optional(),

  /** stdio mode (development / Claude Desktop): account to use. */
  STDIO_TENANT_ID: z.string().optional(),
});

export type AppConfig = z.infer<typeof EnvSchema>;

export function loadConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
  const parsed = EnvSchema.safeParse(env);
  if (!parsed.success) {
    throw new Error(`Invalid configuration: ${parsed.error.message}`);
  }
  return parsed.data;
}
