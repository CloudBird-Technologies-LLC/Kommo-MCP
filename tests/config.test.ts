import { describe, expect, it } from "vitest";
import { loadConfig } from "../src/config.js";
import { TenantStore, sha256 } from "../src/tenants/store.js";

const tenants = {
  tenants: [
    {
      id: "demo",
      name: "Demo",
      subdomain: "demo",
      token: "literal-token",
      apiKeys: [{ label: "k", sha256: sha256("kmcp_demo_key_1234567890"), toolsets: ["read"] }],
    },
  ],
};

describe("tenants from the environment (Docker panels)", () => {
  it("accepts TENANTS_JSON as plain JSON, with or without a BOM", () => {
    const json = JSON.stringify(tenants);
    expect(TenantStore.fromJson(json).get("demo")?.subdomain).toBe("demo");
    expect(TenantStore.fromJson("﻿" + json).get("demo")).toBeDefined();
  });

  it("accepts TENANTS_JSON as base64", () => {
    const b64 = Buffer.from(JSON.stringify(tenants)).toString("base64");
    const store = TenantStore.fromJson(b64);
    expect(store.authenticate("kmcp_demo_key_1234567890")?.kind).toBe("tenant");
  });

  it("rejects garbage with a clear message", () => {
    expect(() => TenantStore.fromJson("not json at all")).toThrow(/neither JSON nor base64/);
    expect(() => TenantStore.fromJson('{"tenants": 1}')).toThrow(/invalid/);
  });

  it("TENANTS_JSON wins over TENANTS_FILE; empty means unset", () => {
    const cfg = loadConfig({ TENANTS_JSON: JSON.stringify(tenants), TENANTS_FILE: "/does/not/exist.json" });
    expect(TenantStore.fromConfig(cfg).list()).toHaveLength(1);
    expect(loadConfig({ TENANTS_JSON: "  " }).TENANTS_JSON).toBeUndefined();
    expect(loadConfig({ PUBLIC_URL: "" }).PUBLIC_URL).toBeUndefined();
  });
});
