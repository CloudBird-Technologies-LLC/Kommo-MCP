import { ToolError } from "../errors.js";
import type { KCustomField, KCustomFieldValue, KFieldValue } from "../kommo/types.js";
import { normalizeName } from "../util/text.js";
import { parseStrictDate } from "./dates.js";

export type FieldInput = string | number | boolean | null | Array<string | number>;

export interface BuildOptions {
  timeZone: string;
  /** Current field value in Kommo (to merge phones/emails and detect no-ops). */
  current?: KCustomFieldValue;
  allowClear: boolean;
  /** For multitext (phone/email): "add" appends without deleting existing values; "replace" replaces them all. */
  multitextMode?: "add" | "replace";
}

/** Types the server knows how to validate and write safely. */
export const SUPPORTED_TYPES = new Set([
  "text",
  "textarea",
  "streetaddress",
  "numeric",
  "price",
  "monetary",
  "checkbox",
  "select",
  "radiobutton",
  "category",
  "multiselect",
  "date",
  "date_time",
  "birthday",
  "url",
  "multitext",
]);

const TEXT_MAX = 10_000;
const TRUE_SET = new Set(["true", "si", "sí", "yes", "1", "verdadero"]);
const FALSE_SET = new Set(["false", "no", "0", "falso"]);
const PHONE_RE = /^\+?\d{7,15}$/;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;

function fail(field: KCustomField, msg: string): never {
  throw new ToolError("VALIDATION", `Field "${field.name}" (${field.type}): ${msg}`);
}

function asSingle(field: KCustomField, input: FieldInput): string | number | boolean {
  if (Array.isArray(input)) {
    if (input.length !== 1) fail(field, "accepts a single value, not a list.");
    return input[0]!;
  }
  return input as string | number | boolean;
}

function resolveEnum(field: KCustomField, v: string | number): number {
  const enums = field.enums ?? [];
  if (typeof v === "number" || /^\d+$/.test(String(v).trim())) {
    const id = Number(v);
    const byId = enums.find((e) => e.id === id);
    if (byId) return byId.id;
  }
  const n = normalizeName(String(v));
  const matches = enums.filter((e) => normalizeName(e.value) === n);
  if (matches.length === 1) return matches[0]!.id;
  const options = enums.map((e) => `"${e.value}"`).join(", ");
  if (matches.length > 1) fail(field, `"${v}" matches several options. Options: ${options}.`);
  return fail(field, `"${v}" is not a valid option. Allowed options: ${options}.`);
}

function normalizePhone(field: KCustomField, raw: string): string {
  const cleaned = raw.replace(/[\s\-().]/g, "");
  if (!PHONE_RE.test(cleaned)) fail(field, `"${raw}" is not a valid phone number (7-15 digits, optional leading +).`);
  return cleaned;
}

/**
 * Converts a "human" value to Kommo's `values` format, validating strictly by type.
 * Returns `null` to clear the field (only if the policy allows it).
 */
export function buildFieldValues(field: KCustomField, input: FieldInput, opts: BuildOptions): KFieldValue[] | null {
  if (!SUPPORTED_TYPES.has(field.type)) {
    fail(field, `this field type cannot be changed from the MCP, for safety.`);
  }
  if (input === null || (typeof input === "string" && input.trim() === "") || (Array.isArray(input) && input.length === 0)) {
    if (!opts.allowClear) fail(field, "clearing fields is not allowed (account policy). Send a value.");
    return null;
  }

  switch (field.type) {
    case "text":
    case "textarea":
    case "streetaddress": {
      const v = asSingle(field, input);
      if (typeof v === "boolean") fail(field, "expects text, not true/false.");
      const s = String(v).trim();
      if (s.length > TEXT_MAX) fail(field, `text too long (${s.length} > ${TEXT_MAX}).`);
      if (field.type === "text" && /[\r\n]/.test(s)) fail(field, "a short text field does not accept line breaks.");
      return [{ value: s }];
    }
    case "numeric":
    case "price":
    case "monetary": {
      const v = asSingle(field, input);
      if (typeof v === "boolean") fail(field, "expects a number.");
      const s = String(v).trim();
      if (!/^-?\d+(\.\d+)?$/.test(s)) {
        fail(field, `"${s}" is not a valid number. Use a decimal point and no thousands separators (e.g. 1500.50).`);
      }
      return [{ value: s }];
    }
    case "checkbox": {
      const v = asSingle(field, input);
      if (typeof v === "boolean") return [{ value: v }];
      const n = normalizeName(String(v));
      if (TRUE_SET.has(n)) return [{ value: true }];
      if (FALSE_SET.has(n)) return [{ value: false }];
      return fail(field, `"${v}" is not true/false.`);
    }
    case "select":
    case "radiobutton":
    case "category": {
      const v = asSingle(field, input);
      if (typeof v === "boolean") fail(field, "expects one of the options in the list.");
      return [{ enum_id: resolveEnum(field, v) }];
    }
    case "multiselect": {
      const list = Array.isArray(input) ? input : [input as string | number];
      const ids = [...new Set(list.map((v) => resolveEnum(field, v as string | number)))];
      return ids.map((id) => ({ enum_id: id }));
    }
    case "date":
    case "birthday":
    case "date_time": {
      const v = asSingle(field, input);
      if (typeof v === "boolean") fail(field, "expects a date.");
      return [{ value: parseStrictDate(v, opts.timeZone, field.type !== "date_time") }];
    }
    case "url": {
      const v = String(asSingle(field, input)).trim();
      let u: URL;
      try {
        u = new URL(v);
      } catch {
        return fail(field, `"${v}" is not a valid URL (it must start with http:// or https://).`);
      }
      if (u.protocol !== "http:" && u.protocol !== "https:") fail(field, "only http/https URLs are accepted.");
      return [{ value: u.toString() }];
    }
    case "multitext": {
      const list = (Array.isArray(input) ? input : [input]).map((x) => String(x).trim());
      const isPhone = field.code === "PHONE";
      const isEmail = field.code === "EMAIL";
      const fresh: KFieldValue[] = list.map((raw) => {
        if (isPhone) return { value: normalizePhone(field, raw), enum_code: "WORK" };
        if (isEmail) {
          const e = raw.toLowerCase();
          if (!EMAIL_RE.test(e)) fail(field, `"${raw}" is not a valid email.`);
          return { value: e, enum_code: "WORK" };
        }
        return { value: raw };
      });
      if ((opts.multitextMode ?? "add") === "replace") return dedupeMultitext(fresh, isPhone);
      // "add": keep the existing ones (avoids deleting other phones/emails by mistake)
      const existing: KFieldValue[] = (opts.current?.values ?? []).map((v) => ({
        value: v.value,
        ...(v.enum_id ? { enum_id: v.enum_id } : v.enum_code ? { enum_code: v.enum_code } : {}),
      }));
      return dedupeMultitext([...existing, ...fresh], isPhone);
    }
  }
  return fail(field, "unsupported type.");
}

function digits(s: unknown): string {
  return String(s ?? "").replace(/\D/g, "");
}

function dedupeMultitext(values: KFieldValue[], isPhone: boolean): KFieldValue[] {
  const seen = new Set<string>();
  return values.filter((v) => {
    const key = isPhone ? digits(v.value).slice(-10) : String(v.value).toLowerCase();
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

/** Comparable representation to detect whether the new value equals the current one. */
export function fingerprint(values: KFieldValue[] | null | undefined): string {
  if (!values || values.length === 0) return "∅";
  return values
    .map((v) => (v.enum_id !== undefined && v.value === undefined ? `#${v.enum_id}` : String(v.value)))
    .sort()
    .join("|");
}

/** Kommo's current select values carry value and enum_id: compare by enum_id. */
export function fingerprintCurrent(field: KCustomField, current?: KCustomFieldValue): string {
  const vals = current?.values;
  if (!vals || vals.length === 0) return "∅";
  if (["select", "radiobutton", "category", "multiselect"].includes(field.type)) {
    return vals.map((v) => `#${v.enum_id}`).sort().join("|");
  }
  if (field.type === "checkbox") return vals.map((v) => String(Boolean(v.value))).join("|");
  return vals.map((v) => String(v.value)).sort().join("|");
}

/** Readable text of the current value (for context and auditing). */
export function displayValue(cfv?: KCustomFieldValue): unknown {
  const vals = cfv?.values;
  if (!vals || vals.length === 0) return null;
  const mapped = vals.map((v) => v.value ?? v.enum_code ?? v.enum_id);
  return mapped.length === 1 ? mapped[0] : mapped;
}
