import { ToolError } from "../errors.js";
import type { KCustomField } from "../kommo/types.js";
import { normalizeName } from "../util/text.js";

/** Does the list allow this item? Accepts "*", IDs and (normalized) names. */
export function listAllows(list: Array<string | number>, id: number, name: string, code?: string | null): boolean {
  if (list.includes("*")) return true;
  const n = normalizeName(name);
  return list.some((x) => {
    if (typeof x === "number") return x === id;
    const t = x.trim();
    if (/^\d+$/.test(t)) return Number(t) === id;
    if (code && t.toUpperCase() === code.toUpperCase()) return true;
    return normalizeName(t) === n;
  });
}

export function assertFieldWritable(list: Array<string | number>, field: KCustomField, entityLabel: string): void {
  if (!listAllows(list, field.id, field.name, field.code)) {
    throw new ToolError(
      "POLICY",
      `The ${entityLabel} field "${field.name}" is not in this account's list of writable fields.`,
    );
  }
}
