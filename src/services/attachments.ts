import { createHash } from "node:crypto";
import { lookup } from "node:dns/promises";
import { isIP } from "node:net";
import { ToolError } from "../errors.js";
import { log } from "../logger.js";
import type { KTemplateAttachment } from "../kommo/types.js";
import type { TenantRuntime } from "./runtime.js";

/**
 * An attachment as the caller sends it. The server works out which of the three sources it is:
 *  - a URL (https),
 *  - base64 (plain or as a data: URI),
 *  - binary: a multipart/form-data file part (REST) referenced with `file`, or a Node Buffer JSON.
 * A bare string is also accepted and classified the same way. n8n binary objects
 * (`{ data, mimeType, fileName }`) work as-is thanks to the camelCase aliases.
 */
export interface AttachmentInput {
  url?: string;
  base64?: string;
  /** Any source: a URL, base64, a data: URI or a Buffer JSON. Classified automatically. */
  data?: unknown;
  /** Name of a multipart/form-data file part (REST only). */
  file?: string;
  file_name?: string;
  mime_type?: string;
  fileName?: string;
  mimeType?: string;
  /** n8n binary reference when n8n stores binaries on disk ("filesystem-v2:…"). */
  id?: string;
}
export type AttachmentArg = string | AttachmentInput;

/** A file received as binary (multipart/form-data part). */
export interface BinaryFile {
  bytes: Uint8Array;
  fileName?: string;
  mime?: string;
}

export type AttachmentSource = "url" | "base64" | "binary";

/** Result of classifying the input, before any network call. */
export type ResolvedInput =
  | { kind: "url"; url: string; fileName?: string; mime?: string }
  | { kind: "bytes"; source: "base64" | "binary"; bytes: Uint8Array; fileName?: string; mime?: string };

/** What the attachment turned out to be after inspecting it. */
export type LoadedAttachment =
  | { kind: "file"; source: AttachmentSource; bytes: Uint8Array; fileName: string; mime: string }
  /** The URL is a web page, not a file: nothing is downloaded or uploaded. */
  | { kind: "page"; url: string; mime?: string };

export interface UploadedAttachment {
  id: string;
  name: string;
  mime: string;
  size: number;
  /** true = the same file was already in the Kommo Drive (not uploaded again). */
  reused: boolean;
}

interface DriveFile {
  uuid: string;
  name: string;
  type: string;
  size: number;
}

const MIME_BY_EXT: Record<string, string> = {
  jpg: "image/jpeg", jpeg: "image/jpeg", png: "image/png", gif: "image/gif", webp: "image/webp", heic: "image/heic",
  mp4: "video/mp4", mov: "video/quicktime", "3gp": "video/3gpp", webm: "video/webm",
  pdf: "application/pdf", doc: "application/msword", docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  xls: "application/vnd.ms-excel", xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  ppt: "application/vnd.ms-powerpoint", pptx: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  txt: "text/plain", csv: "text/csv", zip: "application/zip", mp3: "audio/mpeg", ogg: "audio/ogg", m4a: "audio/mp4", wav: "audio/wav",
};
const EXT_BY_MIME: Record<string, string> = Object.fromEntries(Object.entries(MIME_BY_EXT).map(([e, m]) => [m, e]));

const mb = (bytes: number) => `${(bytes / 1048576).toFixed(1)} MB`;

/** Detects the real type from the first bytes (the name and headers are not trusted). */
export function sniffMime(b: Uint8Array): string | undefined {
  const hex = Buffer.from(b.subarray(0, 16)).toString("hex");
  if (hex.startsWith("89504e47")) return "image/png";
  if (hex.startsWith("ffd8ff")) return "image/jpeg";
  if (hex.startsWith("47494638")) return "image/gif";
  if (hex.startsWith("52494646") && hex.slice(16, 24) === "57454250") return "image/webp";
  if (hex.startsWith("52494646") && hex.slice(16, 24) === "57415645") return "audio/wav";
  if (hex.startsWith("25504446")) return "application/pdf";
  if (hex.startsWith("4f676753")) return "audio/ogg";
  if (hex.startsWith("494433") || hex.startsWith("fffb") || hex.startsWith("fff3")) return "audio/mpeg";
  if (hex.startsWith("1a45dfa3")) return "video/webm";
  if (hex.slice(8, 16) === "66747970") {
    const brand = Buffer.from(b.subarray(8, 12)).toString("latin1");
    if (brand === "qt  ") return "video/quicktime";
    if (brand.startsWith("3gp")) return "video/3gpp";
    if (brand === "M4A ") return "audio/mp4";
    if (brand === "heic" || brand === "heix" || brand === "mif1") return "image/heic";
    return "video/mp4";
  }
  return undefined;
}

/** true if the first bytes look like an HTML document. */
export function looksLikeHtml(b: Uint8Array): boolean {
  const head = Buffer.from(b.subarray(0, 512)).toString("utf8").replace(/^﻿/, "").trimStart().toLowerCase();
  return head.startsWith("<!doctype html") || head.startsWith("<html") || head.startsWith("<head") || (head.startsWith("<!--") && head.includes("<html"));
}

/** Kommo template attachment type for a MIME type (Kommo accepts picture, video, file, document). */
export function templateType(mime: string): KTemplateAttachment["type"] {
  if (mime.startsWith("image/")) return "picture";
  if (mime.startsWith("video/")) return "video";
  return "file";
}

/** true if the IP is private, local, reserved or a cloud metadata address (SSRF protection). */
export function isPrivateIp(ip: string): boolean {
  const v = isIP(ip);
  if (v === 4) {
    const [a, b] = ip.split(".").map(Number) as [number, number];
    return a === 0 || a === 10 || a === 127 || a >= 224 || (a === 100 && b >= 64 && b <= 127) ||
      (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 198 && (b === 18 || b === 19));
  }
  if (v === 6) {
    const x = ip.toLowerCase();
    if (x.startsWith("::ffff:")) return isPrivateIp(x.slice(7));
    return x === "::" || x === "::1" || x.startsWith("fc") || x.startsWith("fd") || x.startsWith("fe8") || x.startsWith("fe9") ||
      x.startsWith("fea") || x.startsWith("feb") || x.startsWith("ff");
  }
  return true;
}

const BASE64_RE = /^[A-Za-z0-9+/_-]+={0,2}$/;

function decodeBase64(raw: string): { bytes: Uint8Array; mime?: string } {
  const m = /^data:([^;,]+)?(?:;[^,]*)?;base64,/i.exec(raw);
  const clean = (m ? raw.slice(m[0].length) : raw).replace(/\s/g, "");
  if (!clean || !BASE64_RE.test(clean) || clean.length % 4 === 1) {
    throw new ToolError("VALIDATION", "The attachment is not valid base64.");
  }
  return { bytes: Buffer.from(clean.replace(/-/g, "+").replace(/_/g, "/"), "base64"), mime: m?.[1]?.toLowerCase() };
}

/** Classifies a string: URL, data: URI or base64. */
function classifyString(s: string, hints: { fileName?: string; mime?: string }): ResolvedInput {
  const v = s.trim();
  if (/^https?:\/\//i.test(v)) return { kind: "url", url: v, ...hints };
  if (/^filesystem(-v2)?:/i.test(v)) {
    throw new ToolError(
      "VALIDATION",
      "This is an n8n reference to a binary stored on disk, not the file itself. Send the binary as multipart/form-data (HTTP Request → Body: Form-Data → n8n Binary File), or convert it with 'Extract from File → Move File to Base64 String'.",
    );
  }
  if (/^data:/i.test(v) || BASE64_RE.test(v.replace(/\s/g, ""))) {
    const d = decodeBase64(v);
    return { kind: "bytes", source: "base64", bytes: d.bytes, fileName: hints.fileName, mime: hints.mime ?? d.mime };
  }
  throw new ToolError("VALIDATION", "The attachment is not a URL (https://…), base64 or a file reference.");
}

const isByteArray = (x: unknown): x is number[] =>
  Array.isArray(x) && x.length > 0 && x.every((n) => Number.isInteger(n) && n >= 0 && n <= 255);

/**
 * Works out which source the attachment is (URL, base64 or binary) without touching the network.
 * Misplaced values are routed to the right path (e.g. a URL inside `base64`).
 */
export function resolveInput(arg: AttachmentArg, files?: ReadonlyMap<string, BinaryFile>): ResolvedInput {
  if (typeof arg === "string") return classifyString(arg, {});
  if (!arg || typeof arg !== "object") throw new ToolError("VALIDATION", "Invalid attachment.");
  const hints = { fileName: arg.file_name ?? arg.fileName, mime: (arg.mime_type ?? arg.mimeType)?.toLowerCase() };
  const given = (["url", "base64", "data", "file"] as const).filter((k) => arg[k] !== undefined && arg[k] !== null && arg[k] !== "");
  if (given.length === 0) {
    if (typeof arg.id === "string") return classifyString(arg.id, hints); // n8n filesystem reference → explained error
    throw new ToolError("VALIDATION", "The attachment needs a source: url, base64, data or file.");
  }
  if (given.length > 1) throw new ToolError("VALIDATION", `The attachment has several sources (${given.join(", ")}); send only one.`);
  const key = given[0]!;
  if (key === "file") {
    const name = String(arg.file);
    const f = files?.get(name);
    if (!f) {
      throw new ToolError(
        "VALIDATION",
        files?.size
          ? `There is no uploaded file named "${name}". Uploaded: ${[...files.keys()].join(", ")}.`
          : `"file": "${name}" refers to a multipart/form-data file part, but this request has no files. Use url or base64 instead.`,
      );
    }
    return { kind: "bytes", source: "binary", bytes: f.bytes, fileName: hints.fileName ?? f.fileName, mime: hints.mime ?? f.mime };
  }
  const value = arg[key];
  if (key === "data" && value && typeof value === "object") {
    const buf = value as { type?: unknown; data?: unknown };
    const arr = Array.isArray(value) ? value : buf.type === "Buffer" ? buf.data : undefined;
    if (isByteArray(arr)) return { kind: "bytes", source: "binary", bytes: Uint8Array.from(arr), ...hints };
    throw new ToolError("VALIDATION", "attachment.data must be a URL, base64 or a Buffer JSON ({ type: 'Buffer', data: [...] }).");
  }
  if (typeof value !== "string") throw new ToolError("VALIDATION", `attachment.${key} must be a string.`);
  const r = classifyString(value, hints);
  if (key === "url" && r.kind !== "url") return r; // a data: URI in `url` → base64
  return r;
}

/** Rewrites common "share" links to their direct-download form (otherwise they return an HTML page). */
export function directDownloadUrl(raw: string): string {
  try {
    const u = new URL(raw);
    const host = u.hostname.toLowerCase();
    if (host === "drive.google.com") {
      const id = /\/file\/d\/([\w-]+)/.exec(u.pathname)?.[1] ?? (u.pathname === "/open" ? u.searchParams.get("id") : null);
      if (id) return `https://drive.google.com/uc?export=download&id=${id}`;
    }
    if ((host === "www.dropbox.com" || host === "dropbox.com") && u.searchParams.get("dl") === "0") {
      u.searchParams.set("dl", "1");
      return u.toString();
    }
  } catch {
    /* validated later */
  }
  return raw;
}

function fileNameFromDisposition(cd: string | null): string | undefined {
  if (!cd) return undefined;
  const star = /filename\*\s*=\s*(?:UTF-8|utf-8)?''([^;]+)/.exec(cd)?.[1];
  if (star) {
    try {
      return decodeURIComponent(star.trim().replace(/^"|"$/g, ""));
    } catch {
      /* ignore */
    }
  }
  return /filename\s*=\s*"?([^";]+)"?/i.exec(cd)?.[1]?.trim();
}

const PAGE_TYPES = new Set(["text/html", "application/xhtml+xml"]);
const AMBIGUOUS_TYPES = new Set(["", "text/plain", "application/octet-stream", "binary/octet-stream"]);

export type HostResolver = (host: string) => Promise<string[]>;
const dnsResolver: HostResolver = async (host) => (await lookup(host, { all: true })).map((a) => a.address);

interface CachedUpload {
  file: Omit<UploadedAttachment, "reused">;
  expires: number;
}

/**
 * Uploads files to the Kommo Drive (session → parts → uuid) so they can be attached to the template.
 * Replaces the n8n "Upload media to Kommo" sub-workflow, with:
 *  - input auto-detection: URL, base64 or binary (multipart);
 *  - URL inspection: a web page is NOT downloaded or uploaded (only the response headers are read);
 *  - safe downloads: https only, no private IPs (also after redirects), size and time limits;
 *  - the Kommo token is NEVER sent to the signed upload URLs or to the source URL;
 *  - content cache: the same file is not uploaded twice.
 */
export class AttachmentService {
  private driveUrl?: string;
  private cache = new Map<string, CachedUpload>();

  constructor(
    private readonly rt: TenantRuntime,
    private readonly opts: { maxBytes: number; allowUrls: boolean; fetchImpl?: typeof fetch; resolver?: HostResolver },
  ) {}

  get maxBytes(): number {
    return this.opts.maxBytes;
  }

  /** Classifies, fetches (if needed) and validates an attachment. Nothing is uploaded here. */
  async load(arg: AttachmentArg, files?: ReadonlyMap<string, BinaryFile>): Promise<LoadedAttachment> {
    const input = resolveInput(arg, files);
    if (input.kind === "url") {
      if (!this.opts.allowUrls) throw new ToolError("POLICY", "This account does not accept attachment URLs; send the file as base64 or binary.");
      const r = await this.fetchUrl(input.url);
      if (r.kind === "page") return { kind: "page", url: input.url, mime: r.mime };
      return this.finish("url", r.bytes, input.fileName ?? r.name, input.mime, r.mime);
    }
    return this.finish(input.source, input.bytes, input.fileName, input.mime, undefined);
  }

  private finish(source: AttachmentSource, bytes: Uint8Array, name: string | undefined, declaredMime: string | undefined, headerMime: string | undefined): LoadedAttachment {
    if (bytes.length === 0) throw new ToolError("VALIDATION", "The attachment is empty.");
    if (bytes.length > this.opts.maxBytes) {
      throw new ToolError("VALIDATION", `The file is ${mb(bytes.length)}; the maximum is ${mb(this.opts.maxBytes)}.`);
    }
    if (source !== "url" && looksLikeHtml(bytes)) {
      throw new ToolError("VALIDATION", "The attachment is an HTML page, not a file. Send the link in the message text instead.");
    }
    const rawName = (name ?? "file").trim().replace(/[\\/:*?"<>|\u0000-\u001f]/g, "_").slice(0, 120) || "file";
    const ext = /\.([a-z0-9]{1,5})$/i.exec(rawName)?.[1]?.toLowerCase() ?? "";
    const sniffed = sniffMime(bytes);
    const mime = sniffed ?? declaredMime ?? (ext ? MIME_BY_EXT[ext] : undefined) ?? headerMime ?? "application/octet-stream";
    // The real format wins: a PNG named "photo.jpg" is sent as "photo.png".
    const realExt = EXT_BY_MIME[mime];
    const base = ext ? rawName.slice(0, -(ext.length + 1)) : rawName;
    const keepExt = !realExt || !sniffed || MIME_BY_EXT[ext] === mime;
    const fileName = keepExt && ext ? rawName : `${base}.${realExt ?? (ext || "bin")}`;
    return { kind: "file", source, bytes, fileName, mime };
  }

  /** Uploads (or reuses) the file in the Kommo Drive. */
  async upload(file: { bytes: Uint8Array; fileName: string; mime: string }): Promise<UploadedAttachment> {
    const key = createHash("sha256").update(file.bytes).update(`|${file.fileName}|${file.mime}`).digest("hex");
    const hit = this.cache.get(key);
    if (hit && hit.expires > Date.now()) return { ...hit.file, reused: true };

    const kommo = this.rt.kommo;
    this.driveUrl ??= (await kommo.get<{ drive_url?: string }>("/api/v4/account", { with: "drive_url" }))?.drive_url;
    if (!this.driveUrl) throw new ToolError("KOMMO_ERROR", "Kommo did not return the account's Drive URL.");

    const session = await kommo.request<{ session_id: number; upload_url: string; max_part_size: number; max_file_size: number }>(
      "POST",
      `${this.driveUrl}/v1.0/sessions`,
      { body: { file_name: file.fileName, file_size: file.bytes.length, content_type: file.mime } },
    );
    if (!session?.upload_url || !session.max_part_size) throw new ToolError("KOMMO_ERROR", "Kommo did not open the upload session.");
    if (file.bytes.length > session.max_file_size) {
      throw new ToolError("VALIDATION", `Kommo accepts files up to ${mb(session.max_file_size)}.`);
    }

    let url = session.upload_url;
    let result: (DriveFile & { next_url?: string }) | null = null;
    for (let off = 0; off < file.bytes.length; off += session.max_part_size) {
      const part = file.bytes.subarray(off, off + session.max_part_size);
      result = await kommo.request<DriveFile & { next_url?: string }>("POST", url, {
        rawBody: new Uint8Array(part),
        auth: false, // signed URL: the token is not sent
        retry: false,
      });
      const isLast = off + session.max_part_size >= file.bytes.length;
      if (!isLast) {
        if (!result?.next_url) throw new ToolError("KOMMO_ERROR", "Kommo did not return the URL to continue the upload.");
        url = result.next_url;
      }
    }
    if (!result?.uuid) throw new ToolError("KOMMO_ERROR", "The upload finished without a file id (uuid).");

    const uploaded = { id: result.uuid, name: file.fileName, mime: file.mime, size: file.bytes.length };
    this.cache.set(key, { file: uploaded, expires: Date.now() + 12 * 3600_000 });
    if (this.cache.size > 300) this.cache.delete(this.cache.keys().next().value!);
    log.info("file uploaded to the Kommo Drive", { tenant: this.rt.tenant.id, size: file.bytes.length, mime: file.mime });
    return { ...uploaded, reused: false };
  }

  /**
   * Inspects a URL and downloads it only if it is a file: https only, no private IPs (also after
   * redirects), size and time limits. For a web page only the headers (or first bytes) are read.
   */
  private async fetchUrl(raw: string): Promise<{ kind: "file"; bytes: Uint8Array; mime?: string; name?: string } | { kind: "page"; mime?: string }> {
    const fetchImpl = this.opts.fetchImpl ?? fetch;
    const resolver = this.opts.resolver ?? dnsResolver;
    let current = directDownloadUrl(raw);
    for (let hop = 0; hop < 5; hop++) {
      let u: URL;
      try {
        u = new URL(current);
      } catch {
        throw new ToolError("VALIDATION", `Invalid attachment URL: "${current}".`);
      }
      if (u.protocol !== "https:") throw new ToolError("VALIDATION", "Attachment URLs must use https.");
      if (u.username || u.password) throw new ToolError("VALIDATION", "Attachment URLs cannot contain a user or password.");
      const host = u.hostname.replace(/^\[|\]$/g, "");
      const ips = isIP(host) ? [host] : await resolver(host).catch(() => []);
      if (!ips.length) throw new ToolError("VALIDATION", `Could not resolve the attachment host (${host}).`);
      if (ips.some(isPrivateIp)) throw new ToolError("POLICY", `The attachment URL points to a private or local network (${host}); it is not fetched.`);

      let res: Response;
      try {
        res = await fetchImpl(u, { redirect: "manual", signal: AbortSignal.timeout(30_000), headers: { "user-agent": "kommo-mcp/attachments" } });
      } catch (e) {
        throw new ToolError("VALIDATION", `Could not fetch the attachment URL: ${(e as Error).message}`);
      }
      if (res.status >= 300 && res.status < 400) {
        const loc = res.headers.get("location");
        await res.body?.cancel();
        if (!loc) throw new ToolError("VALIDATION", "Redirect without a destination while fetching the attachment.");
        current = new URL(loc, u).toString();
        continue;
      }
      if (!res.ok) {
        await res.body?.cancel();
        throw new ToolError("VALIDATION", `Could not fetch the attachment (HTTP ${res.status}).`);
      }

      const type = res.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase() ?? "";
      const disposition = res.headers.get("content-disposition");
      const isDownload = /attachment/i.test(disposition ?? "");
      if (!isDownload && PAGE_TYPES.has(type)) {
        await res.body?.cancel(); // a web page: nothing else is downloaded
        return { kind: "page", mime: type };
      }
      const declared = Number(res.headers.get("content-length") ?? 0);
      if (declared > this.opts.maxBytes) {
        await res.body?.cancel();
        throw new ToolError("VALIDATION", `The file is ${mb(declared)}; the maximum is ${mb(this.opts.maxBytes)}.`);
      }

      const chunks: Uint8Array[] = [];
      let total = 0;
      const reader = res.body?.getReader();
      while (reader) {
        const { done, value } = await reader.read();
        if (done) break;
        if (chunks.length === 0 && !isDownload && AMBIGUOUS_TYPES.has(type) && looksLikeHtml(value)) {
          await reader.cancel(); // served without a proper type, but it is HTML
          return { kind: "page", mime: "text/html" };
        }
        total += value.length;
        if (total > this.opts.maxBytes) {
          await reader.cancel();
          throw new ToolError("VALIDATION", `The file exceeds the maximum of ${mb(this.opts.maxBytes)}.`);
        }
        chunks.push(value);
      }
      const pathName = (() => {
        try {
          return decodeURIComponent(u.pathname.split("/").pop() ?? "");
        } catch {
          return "";
        }
      })();
      const name = fileNameFromDisposition(disposition) ?? (/\.[a-z0-9]{1,5}$/i.test(pathName) ? pathName : undefined);
      return { kind: "file", bytes: Buffer.concat(chunks), mime: type || undefined, name };
    }
    throw new ToolError("VALIDATION", "Too many redirects while fetching the attachment.");
  }
}
