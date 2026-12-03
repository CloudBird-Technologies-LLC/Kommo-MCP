import busboy from "busboy";
import type { Request } from "express";
import type { BinaryFile } from "../services/attachments.js";

export class MultipartError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
  }
}

/** Form field values are strings: JSON values ("123", "[...]", "{...}", "true") are parsed. */
function parseField(v: string): unknown {
  const t = v.trim();
  if (/^(-?\d+(\.\d+)?|true|false|null)$/.test(t) || /^[[{"]/.test(t)) {
    try {
      return JSON.parse(t);
    } catch {
      /* plain string */
    }
  }
  return v;
}

/**
 * Reads a multipart/form-data body into memory: text fields + binary files.
 * Total size is capped (the per-account attachment limit is checked later).
 */
export function parseMultipart(req: Request, maxBytes: number): Promise<{ fields: Record<string, unknown>; files: Map<string, BinaryFile> }> {
  return new Promise((resolve, reject) => {
    let bb: busboy.Busboy;
    try {
      bb = busboy({ headers: req.headers, limits: { files: 5, fields: 50, fieldSize: 1048576, fileSize: maxBytes, parts: 60 } });
    } catch (e) {
      reject(new MultipartError(400, `Invalid multipart body: ${(e as Error).message}`));
      return;
    }
    const fields: Record<string, unknown> = {};
    const files = new Map<string, BinaryFile>();
    let total = 0;
    let failed = false;
    const fail = (err: MultipartError) => {
      if (failed) return;
      failed = true;
      req.unpipe(bb);
      req.resume();
      reject(err);
    };

    bb.on("field", (name, value, info) => {
      if (info.valueTruncated) return fail(new MultipartError(413, `Form field "${name}" is too large.`));
      fields[name] = parseField(value);
    });
    bb.on("file", (name, stream, info) => {
      const chunks: Buffer[] = [];
      stream.on("data", (c: Buffer) => {
        total += c.length;
        if (total > maxBytes) {
          stream.resume();
          return fail(new MultipartError(413, `Body too large (max ${Math.round(maxBytes / 1048576)} MB).`));
        }
        chunks.push(c);
      });
      stream.on("limit", () => fail(new MultipartError(413, `File "${name}" is too large (max ${Math.round(maxBytes / 1048576)} MB).`)));
      stream.on("end", () => {
        if (failed) return;
        if (files.has(name)) return fail(new MultipartError(400, `Duplicate file field "${name}".`));
        files.set(name, {
          bytes: Buffer.concat(chunks),
          ...(info.filename ? { fileName: info.filename } : {}),
          ...(info.mimeType && info.mimeType !== "application/octet-stream" ? { mime: info.mimeType.toLowerCase() } : {}),
        });
      });
    });
    bb.on("filesLimit", () => fail(new MultipartError(413, "Too many files (max 5).")));
    bb.on("fieldsLimit", () => fail(new MultipartError(413, "Too many form fields.")));
    bb.on("error", (e) => fail(new MultipartError(400, `Invalid multipart body: ${(e as Error).message}`)));
    bb.on("close", () => {
      if (!failed) resolve({ fields, files });
    });
    req.pipe(bb);
  });
}

/**
 * Turns a multipart form into send_message arguments when the convenient "flat" form is used:
 * `text` (+ optional `buttons`) and a single file → one message with that file attached.
 */
export function shapeSendMessageForm(fields: Record<string, unknown>, files: Map<string, BinaryFile>): Record<string, unknown> {
  if (fields.messages !== undefined || fields.text === undefined) return fields;
  const { text, buttons, attachment, ...rest } = fields;
  const msg: Record<string, unknown> = { text: String(text) };
  if (buttons !== undefined) msg.buttons = buttons;
  if (attachment !== undefined) msg.attachment = attachment;
  else if (files.size === 1) msg.attachment = { file: [...files.keys()][0] };
  return { ...rest, messages: [msg] };
}

/** Names of uploaded files that no message references (sending them silently would be a mistake). */
export function unreferencedFiles(args: Record<string, unknown>, files: Map<string, BinaryFile>): string[] {
  const used = new Set<string>();
  const messages = Array.isArray(args.messages) ? args.messages : [];
  for (const m of messages) {
    const a = (m as { attachment?: unknown })?.attachment;
    if (a && typeof a === "object" && typeof (a as { file?: unknown }).file === "string") used.add((a as { file: string }).file);
  }
  return [...files.keys()].filter((k) => !used.has(k));
}
