// Picks the Kommo account for the CLI scripts:
//   KOMMO_SUBDOMAIN + KOMMO_TOKEN in the environment (no tenants.json needed), or
//   a stored account id from tenants.json / TENANTS_JSON.
import type { AppConfig } from "../src/config.js";
import { parseConnection } from "../src/tenants/dynamic.js";
import type { TenantConfig } from "../src/tenants/schema.js";
import { TenantStore } from "../src/tenants/store.js";

export function scriptAccount(config: AppConfig, storedId?: string): TenantConfig | undefined {
  if (config.KOMMO_SUBDOMAIN && config.KOMMO_TOKEN && !storedId) {
    const env = (q: string) => process.env[`KOMMO_${q.toUpperCase()}`]?.trim() || undefined;
    return parseConnection(config.KOMMO_SUBDOMAIN, config.KOMMO_TOKEN, env).account.tenant;
  }
  const store = TenantStore.fromConfig(config);
  return storedId ? store.get(storedId) : (store.get(config.STDIO_TENANT_ID ?? "") ?? store.list()[0]);
}
