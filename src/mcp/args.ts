/**
 * Tolerance for how AI clients fill tool arguments. Some agents (n8n's AI Agent among them) send optional
 * parameters they do not use as {} , null or "" instead of leaving them out, which strict validation would
 * reject ("expected string, received object"). An empty value means "not given", so it is dropped.
 * Only top-level arguments are touched: values inside objects (e.g. a field set to "") keep their meaning.
 */
import type { Request } from "express";

function isEmpty(v: unknown): boolean {
  if (v === null || v === undefined) return true;
  if (typeof v === "string") return v.trim() === "";
  if (typeof v === "object" && !Array.isArray(v)) return Object.keys(v as object).length === 0;
  return false;
}

/** Returns the arguments without empty values, and the names that were dropped. */
export function dropEmptyArgs(args: unknown): { args: Record<string, unknown>; dropped: string[] } {
  if (!args || typeof args !== "object" || Array.isArray(args)) return { args: {}, dropped: [] };
  const out: Record<string, unknown> = {};
  const dropped: string[] = [];
  for (const [k, v] of Object.entries(args as Record<string, unknown>)) {
    if (isEmpty(v)) dropped.push(k);
    else out[k] = v;
  }
  return { args: out, dropped };
}

/** Cleans the arguments of every tools/call in a JSON-RPC body (single message or batch), in place. */
export function cleanToolCallBody(body: Request["body"]): void {
  const messages = Array.isArray(body) ? body : [body];
  for (const m of messages) {
    if (m && typeof m === "object" && m.method === "tools/call" && m.params && typeof m.params === "object") {
      const a = m.params.arguments;
      if (a && typeof a === "object" && !Array.isArray(a)) m.params.arguments = dropEmptyArgs(a).args;
    }
  }
}
