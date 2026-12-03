import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { loadConfig } from "./config.js";
import { AccessKeyStore } from "./auth/accessKeys.js";
import { KommoOAuthProvider } from "./auth/oauth.js";
import { connectWithKommoCredentials, createApp, RequestCredentialsAccess } from "./http.js";
import { log, setLogLevel } from "./logger.js";
import { createMcpServer } from "./mcp/server.js";
import { RuntimeRegistry } from "./services/runtime.js";
import { TOOLSETS } from "./tenants/schema.js";
import { TenantStore } from "./tenants/store.js";
import { isValidTimeZone } from "./validation/dates.js";

async function main() {
  const config = loadConfig();
  setLogLevel(config.LOG_LEVEL);
  const store = TenantStore.fromConfig(config);
  for (const t of store.list()) {
    if (!isValidTimeZone(t.timezone)) throw new Error(`Invalid time zone for ${t.id}: ${t.timezone}`);
  }
  const registry = new RuntimeRegistry(config);

  const access = new RequestCredentialsAccess(
    config.ALLOW_REQUEST_CREDENTIALS,
    new AccessKeyStore(config.ACCESS_KEYS_FILE, config.ACCESS_KEYS),
  );
  if (!store.list().length && !access.enabled) {
    throw new Error("No accounts: set ALLOW_REQUEST_CREDENTIALS=true, or provide TENANTS_JSON / a tenants file.");
  }

  if (process.argv.includes("--stdio")) {
    // Local mode (Claude Desktop / Claude Code / Inspector).
    if (config.KOMMO_SUBDOMAIN && config.KOMMO_TOKEN) {
      // Kommo credentials from the environment (KOMMO_TEMPLATE_ID, KOMMO_BOT_ID, KOMMO_POLICY… optional)
      const env = (q: string) => process.env[`KOMMO_${q.toUpperCase()}`]?.trim() || undefined;
      const ctx = await connectWithKommoCredentials(registry, config.KOMMO_SUBDOMAIN, config.KOMMO_TOKEN, env).catch((e: Error) => {
        throw new Error(e.message);
      });
      await createMcpServer({ kind: "single", ctx }).connect(new StdioServerTransport());
      log.info("MCP on stdio", { tenant: ctx.runtime.tenant.id, source: "KOMMO_SUBDOMAIN/KOMMO_TOKEN" });
      return;
    }
    // STDIO_TENANT_ID="*" = all accounts of tenants.json
    const tenantId = config.STDIO_TENANT_ID;
    if (tenantId === "*") {
      const server = createMcpServer({ kind: "multi", actor: "stdio", toolsets: new Set(TOOLSETS), tenants: store.list(), registry });
      await server.connect(new StdioServerTransport());
      log.info("MCP on stdio (multi-account)", { tenants: store.list().length });
      return;
    }
    const tenant = tenantId ? store.get(tenantId) : store.list()[0];
    if (!tenant) throw new Error("No account for stdio: set KOMMO_SUBDOMAIN + KOMMO_TOKEN, or STDIO_TENANT_ID with a tenants file.");
    const ctx = registry.context(tenant, { label: "stdio", toolsets: [...TOOLSETS] });
    const server = createMcpServer({ kind: "single", ctx });
    await server.connect(new StdioServerTransport());
    log.info("MCP on stdio", { tenant: tenant.id });
    return;
  }

  let oauth: KommoOAuthProvider | undefined;
  if (config.PUBLIC_URL) {
    if (!config.OAUTH_SECRET) log.warn("OAUTH_SECRET is not set: OAuth connections will stop working when the server restarts");
    oauth = new KommoOAuthProvider(
      store,
      {
        publicUrl: new URL(config.PUBLIC_URL.replace(/\/+$/, "") + "/"),
        secret: config.OAUTH_SECRET,
        accessTtlSec: config.OAUTH_ACCESS_TTL_MIN * 60,
        refreshTtlSec: config.OAUTH_REFRESH_TTL_DAYS * 86400,
      },
      {
        apiKeys: store.list().length > 0,
        kommo: access.enabled,
        // Live: creating or revoking keys applies without a restart
        get accessRequired() {
          return access.required;
        },
        checkAccessKey: (k) => access.check(k),
        accessKeyHashValid: (h) => access.hashValid(h),
        verifyKommo: async (sub, token, params) => {
          await connectWithKommoCredentials(registry, sub, token, (q) => params[q]);
        },
      },
    );
  }
  if (access.enabled && !access.required) {
    log.warn(
      `Any valid Kommo token can use this server. Create an access key to restrict it to your agents: ${
        config.ADMIN_TOKEN ? "open /admin, or run" : "run"
      } node dist/cli.js keys create <label>`,
    );
  }
  const app = createApp(store, registry, {
    inboundRpmPerKey: config.INBOUND_RPM_PER_KEY,
    authFailsPerMin: config.AUTH_FAILS_PER_MIN,
    allowedOrigins: config.ALLOWED_ORIGINS.split(",").map((o) => o.trim()).filter(Boolean),
    trustProxy: config.TRUST_PROXY,
    maxBodyMb: config.MAX_BODY_MB,
    oauth,
    requestCredentials: access,
    adminToken: config.ADMIN_TOKEN,
  });
  process.once("SIGINT", () => process.exit(0));
  process.once("SIGTERM", () => process.exit(0));
  app.listen(config.PORT, config.HOST, () => {
    log.info("MCP HTTP listening", {
      url: `http://${config.HOST}:${config.PORT}/mcp`,
      requestCredentials: access.enabled ? (access.required ? "on (access key required)" : "on") : "off",
      tenants: store.list().length,
      admin: config.ADMIN_TOKEN ? "/admin" : "off (set ADMIN_TOKEN)",
      oauth: oauth ? oauth.opts.publicUrl.origin : "off (set PUBLIC_URL)",
    });
  });
}

main().catch((e) => {
  log.error("startup failed", { error: e instanceof Error ? e.message : String(e) });
  process.exit(1);
});
