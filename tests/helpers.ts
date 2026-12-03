import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig } from "../src/config.js";
import { setLogLevel } from "../src/logger.js";

setLogLevel("error");
import { RuntimeRegistry } from "../src/services/runtime.js";
import { TenantSchema, TOOLSETS } from "../src/tenants/schema.js";
import { createFakeKommo } from "./fakeKommo.js";

export function setup(overrides: Record<string, unknown> = {}) {
  const fake = createFakeKommo();
  const config = loadConfig({
    KOMMO_GLOBAL_RPS: "1000",
    KOMMO_ACCOUNT_RPS: "1000",
    AUDIT_LOG_FILE: join(tmpdir(), `kommo-mcp-test-${process.pid}.log`),
    LOG_LEVEL: "error",
  } as NodeJS.ProcessEnv);
  const tenant = TenantSchema.parse({
    id: "demo",
    name: "Demo",
    subdomain: "demo",
    token: "test-token",
    timezone: "America/Mexico_City",
    apiKeys: [{ label: "test", sha256: "a".repeat(64), toolsets: [...TOOLSETS] }],
    messaging: {
      slots: [
        { templateId: 501, botId: 901, kind: "text" },
        { templateId: 502, botId: 902, kind: "buttons" },
      ],
      confirm: { mode: "events", minHoldMs: 10, timeoutMs: 2000, pollIntervalMs: 20 },
    },
    policy: {
      writableLeadFields: ["Interés", "Presupuesto", "Fecha de cita"],
      writableContactFields: ["PHONE", "EMAIL"],
      allowedBots: ["Bot Bienvenida"],
      writableLeadProps: ["price"],
    },
    ...overrides,
  });
  const registry = new RuntimeRegistry(config, fake.fetchImpl);
  const ctx = registry.context(tenant, { label: "test", toolsets: [...TOOLSETS] });
  return { fake, ctx, registry, tenant };
}
