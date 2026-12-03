import { describe, expect, it } from "vitest";
import { ToolError } from "../src/errors.js";
import { RateLimiter } from "../src/kommo/rateLimiter.js";
import { resolveOne } from "../src/kommo/schemaCache.js";
import type { KCustomField } from "../src/kommo/types.js";
import { KeyedMutex } from "../src/util/keyedMutex.js";
import { parseStrictDate } from "../src/validation/dates.js";
import { buildFieldValues } from "../src/validation/fields.js";
import { KommoClient } from "../src/kommo/client.js";

const opts = { timeZone: "America/Mexico_City", allowClear: false };
const f = (type: string, extra: Partial<KCustomField> = {}): KCustomField => ({ id: 1, name: "Campo", code: null, type, enums: null, ...extra });

describe("RateLimiter", () => {
  it("spaces requests according to rps", async () => {
    let now = 0;
    const waits: number[] = [];
    const rl = new RateLimiter(4, () => now, async (ms) => { waits.push(ms); });
    await rl.acquire();
    await rl.acquire();
    await rl.acquire();
    expect(waits).toEqual([250, 500]);
  });
  it("respeta pauseUntil", async () => {
    let now = 1000;
    const waits: number[] = [];
    const rl = new RateLimiter(10, () => now, async (ms) => { waits.push(ms); });
    rl.pauseUntil(4000);
    await rl.acquire();
    expect(waits).toEqual([3000]);
  });
});

describe("KeyedMutex", () => {
  it("serializes per key and parallelizes across keys", async () => {
    const m = new KeyedMutex();
    const log: string[] = [];
    const task = (k: string, id: string, ms: number) =>
      m.run(k, async () => { log.push(`start ${id}`); await new Promise((r) => setTimeout(r, ms)); log.push(`end ${id}`); });
    await Promise.all([task("a", "a1", 30), task("a", "a2", 1), task("b", "b1", 1)]);
    expect(log.indexOf("end a1")).toBeLessThan(log.indexOf("start a2"));
    expect(log.indexOf("start b1")).toBeLessThan(log.indexOf("end a1"));
  });
});

describe("field validation", () => {
  it("select: requires an existing option (accents/case ignored)", () => {
    const field = f("select", { enums: [{ id: 5, value: "Muy Alto" }, { id: 6, value: "Bajo" }] });
    expect(buildFieldValues(field, "muy alto", opts)).toEqual([{ enum_id: 5 }]);
    expect(() => buildFieldValues(field, "Alto", opts)).toThrow(/Allowed options/);
  });
  it("numeric: rejects commas and text", () => {
    expect(buildFieldValues(f("numeric"), 1500.5, opts)).toEqual([{ value: "1500.5" }]);
    expect(() => buildFieldValues(f("numeric"), "1,500", opts)).toThrow(ToolError);
    expect(() => buildFieldValues(f("numeric"), "mil", opts)).toThrow(ToolError);
  });
  it("checkbox: solo valores claros", () => {
    expect(buildFieldValues(f("checkbox"), "sí", opts)).toEqual([{ value: true }]);
    expect(() => buildFieldValues(f("checkbox"), "tal vez", opts)).toThrow(ToolError);
  });
  it("does not clear fields when the policy forbids it", () => {
    expect(() => buildFieldValues(f("text"), "", opts)).toThrow(/clearing fields/);
    expect(buildFieldValues(f("text"), null, { ...opts, allowClear: true })).toBeNull();
  });
  it("dangerous types cannot be written", () => {
    expect(() => buildFieldValues(f("legal_entity"), "x", opts)).toThrow(/for safety/);
  });
  it("phone: appended without deleting existing ones or duplicating", () => {
    const field = f("multitext", { code: "PHONE" });
    const current = { field_id: 1, values: [{ value: "+5215511112222", enum_code: "WORK" }] };
    const out = buildFieldValues(field, ["55 1111 2222", "+52 55 3333 4444"], { ...opts, current });
    expect(out).toEqual([
      { value: "+5215511112222", enum_code: "WORK" },
      { value: "+525533334444", enum_code: "WORK" },
    ]);
    expect(() => buildFieldValues(field, "123", opts)).toThrow(/phone number/);
  });
  it("invalid email", () => {
    expect(() => buildFieldValues(f("multitext", { code: "EMAIL" }), "ana@", opts)).toThrow(/email/);
  });
});

describe("strict dates", () => {
  it("YYYY-MM-DD in the account's time zone", () => {
    // 2026-06-01 00:00 in CDMX (UTC-6) = 06:00 UTC
    expect(parseStrictDate("2026-06-01", "America/Mexico_City")).toBe(Date.UTC(2026, 5, 1, 6) / 1000);
  });
  it("rejects ambiguous formats and impossible dates", () => {
    expect(() => parseStrictDate("05/06/2026", "UTC")).toThrow(/ambiguous/);
    expect(() => parseStrictDate("2026-02-30", "UTC")).toThrow(/does not exist/);
    expect(() => parseStrictDate(1_750_000_000_000, "UTC")).toThrow(/SECONDS/);
  });
});

describe("resolveOne", () => {
  const items = [{ id: 1, name: "Calificado" }, { id: 2, name: "Nuevo" }];
  it("resolves by normalized name or ID", () => {
    expect(resolveOne("etapa", "CALIFICADO", items, (i) => i.name).id).toBe(1);
    expect(resolveOne("etapa", 2, items, (i) => i.name).id).toBe(2);
  });
  it("never picks approximations: fails and suggests", () => {
    expect(() => resolveOne("stage", "Calificad", items, (i) => i.name)).toThrow(/Did you mean: "Calificado"/);
  });
});

describe("KommoClient", () => {
  const mk = (fetchImpl: typeof fetch, global = new RateLimiter(1000)) =>
    new KommoClient({
      subdomain: "demo", token: "t", accountLimiter: new RateLimiter(1000), globalLimiter: global,
      timeoutMs: 1000, maxRetryWaitMs: 2000, blockCooldownMs: 60_000, fetchImpl,
    });

  it("403 without a permissions detail → global pause (BLOCKED)", async () => {
    const global = new RateLimiter(1000);
    const c = mk(async () => new Response("", { status: 403 }), global);
    await expect(c.get("/api/v4/leads")).rejects.toMatchObject({ code: "BLOCKED" });
    expect(global.pauseRemaining()).toBeGreaterThan(50_000);
    await expect(c.get("/api/v4/leads")).rejects.toMatchObject({ code: "BLOCKED" }); // does not even call
  });

  it("429 with a short retry_after → retries", async () => {
    let n = 0;
    const c = mk(async () => (++n === 1 ? new Response(JSON.stringify({ retry_after: 1 }), { status: 429 }) : new Response("{\"ok\":1}", { status: 200 })));
    await expect(c.get("/x")).resolves.toEqual({ ok: 1 });
    expect(n).toBe(2);
  });

  it("traduce validation-errors", async () => {
    const c = mk(async () => new Response(JSON.stringify({ "validation-errors": [{ errors: [{ path: "status_id", detail: "invalid" }] }] }), { status: 400 }));
    await expect(c.patch("/api/v4/leads/1", {})).rejects.toThrow(/status_id: invalid/);
  });

  it("rejects invalid subdomains", () => {
    expect(() => mk(fetch).constructor).not.toThrow();
    expect(() => new KommoClient({ subdomain: "evil.com/x", token: "t", accountLimiter: new RateLimiter(1), globalLimiter: new RateLimiter(1), timeoutMs: 1, maxRetryWaitMs: 1, blockCooldownMs: 1 })).toThrow();
  });
});

import { periodRange } from "../src/services/reports.js";
describe("periodRange", () => {
  it("this_week starts on Monday and lasts 7 days", () => {
    const r = periodRange("this_week", "America/Mexico_City");
    expect(r.to - r.from).toBe(7 * 86400);
    const monday = new Date((r.from - 6 * 3600) * 1000); // CDMX = UTC-6
    expect(monday.getUTCDay()).toBe(1);
    expect(monday.getUTCHours()).toBe(0);
  });
  it("custom is inclusive and validated", () => {
    const r = periodRange("custom", "UTC", "2026-11-01", "2026-11-30");
    expect(r.to - r.from).toBe(30 * 86400);
    expect(() => periodRange("custom", "UTC", "2026-11-30", "2026-11-01")).toThrow();
    expect(() => periodRange("custom", "UTC")).toThrow(/from and to/);
  });
});
