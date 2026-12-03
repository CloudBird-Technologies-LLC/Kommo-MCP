import { describe, expect, it } from "vitest";
import {
  AttachmentService,
  directDownloadUrl,
  isPrivateIp,
  looksLikeHtml,
  resolveInput,
  sniffMime,
  templateType,
} from "../src/services/attachments.js";
import { setup } from "./helpers.js";

// Minimal 10-byte PNG (real signature) and a fake MP4 header for tests
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x01]);
const MP4 = Buffer.concat([Buffer.from([0, 0, 0, 0x20]), Buffer.from("ftypisom"), Buffer.alloc(8)]);
const auto = { slots: [{ templateId: 502, botId: 902, kind: "any" }], confirm: { mode: "auto", minHoldMs: 10, timeoutMs: 2000, pollIntervalMs: 20 } };

/** Fetch stub that records whether the body was actually read. */
function stubFetch(body: Uint8Array | string, headers: Record<string, string>) {
  const state = { pulled: 0 };
  const bytes = typeof body === "string" ? Buffer.from(body) : body;
  const fetchImpl = (async () =>
    new Response(
      new ReadableStream({
        pull(c) {
          state.pulled++;
          if (state.pulled === 1) c.enqueue(bytes.subarray(0, 64));
          else if (state.pulled === 2 && bytes.length > 64) c.enqueue(bytes.subarray(64));
          else c.close();
        },
      }, { highWaterMark: 0 }),
      { headers },
    )) as unknown as typeof fetch;
  return { fetchImpl, state };
}

describe("attachments: utilities", () => {
  it("detects the real type from the bytes and maps it to the template type", () => {
    expect(sniffMime(PNG)).toBe("image/png");
    expect(sniffMime(MP4)).toBe("video/mp4");
    expect(sniffMime(Buffer.from("%PDF-1.7"))).toBe("application/pdf");
    expect(templateType("image/png")).toBe("picture");
    expect(templateType("video/mp4")).toBe("video");
    expect(templateType("application/pdf")).toBe("file");
    expect(looksLikeHtml(Buffer.from("  <!DOCTYPE html><html>"))).toBe(true);
    expect(looksLikeHtml(PNG)).toBe(false);
  });
  it("blocks private, local and metadata IPs (SSRF)", () => {
    for (const ip of ["127.0.0.1", "10.0.0.5", "192.168.1.1", "172.20.0.1", "169.254.169.254", "100.64.0.1", "::1", "fd00::1", "::ffff:127.0.0.1"]) {
      expect(isPrivateIp(ip), ip).toBe(true);
    }
    expect(isPrivateIp("8.8.8.8")).toBe(false);
  });
  it("rewrites share links to direct downloads", () => {
    expect(directDownloadUrl("https://drive.google.com/file/d/AbC_1-2/view?usp=sharing")).toBe("https://drive.google.com/uc?export=download&id=AbC_1-2");
    expect(directDownloadUrl("https://www.dropbox.com/s/x/a.pdf?dl=0")).toBe("https://www.dropbox.com/s/x/a.pdf?dl=1");
    expect(directDownloadUrl("https://example.com/a.png")).toBe("https://example.com/a.png");
  });
});

describe("attachments: input auto-detection (URL, base64, binary)", () => {
  const b64 = PNG.toString("base64");
  it("classifies strings", () => {
    expect(resolveInput("https://cdn.example.com/a.png")).toMatchObject({ kind: "url" });
    expect(resolveInput(b64)).toMatchObject({ kind: "bytes", source: "base64" });
    expect(resolveInput(`data:image/png;base64,${b64}`)).toMatchObject({ kind: "bytes", source: "base64", mime: "image/png" });
    expect(() => resolveInput("just some words!")).toThrow(/not a URL/);
  });
  it("routes misplaced values to the right path", () => {
    expect(resolveInput({ base64: "https://cdn.example.com/a.png" })).toMatchObject({ kind: "url" });
    expect(resolveInput({ url: `data:image/png;base64,${b64}` })).toMatchObject({ kind: "bytes", source: "base64" });
    expect(resolveInput({ data: "https://cdn.example.com/a.png" })).toMatchObject({ kind: "url" });
  });
  it("accepts binary: multipart parts, Buffer JSON and n8n binary objects", () => {
    const files = new Map([["photo", { bytes: PNG, fileName: "Miniatura.png", mime: "image/png" }]]);
    expect(resolveInput({ file: "photo" }, files)).toMatchObject({ kind: "bytes", source: "binary", fileName: "Miniatura.png" });
    expect(resolveInput({ data: { type: "Buffer", data: [...PNG] } })).toMatchObject({ kind: "bytes", source: "binary" });
    expect(resolveInput({ data: b64, mimeType: "image/png", fileName: "x.png" })).toMatchObject({ source: "base64", fileName: "x.png", mime: "image/png" });
  });
  it("explains what is wrong", () => {
    expect(() => resolveInput({ url: "https://a.com/x.png", base64: b64 })).toThrow(/several sources/);
    expect(() => resolveInput({ file: "photo" })).toThrow(/multipart/);
    expect(() => resolveInput({ file: "nope" }, new Map([["photo", { bytes: PNG }]]))).toThrow(/Uploaded: photo/);
    expect(() => resolveInput({ id: "filesystem-v2:workflows/1/abc", mimeType: "image/png" })).toThrow(/Extract from File/);
    expect(() => resolveInput({})).toThrow(/needs a source/);
  });
});

describe("attachments: loading and uploading", () => {
  it("uploads in parts following next_url, never sending the token to the signed URLs", async () => {
    const { ctx, fake } = setup({ messaging: auto });
    const a = ctx.runtime.attachments!;
    const loaded = await a.load({ base64: PNG.toString("base64"), file_name: "raffle" });
    if (loaded.kind !== "file") throw new Error("expected a file");
    const r = await a.upload(loaded);
    expect(r).toMatchObject({ id: "uuid-1", name: "raffle.png", mime: "image/png", reused: false, size: 10 });
    expect(fake.drive.partAuth).toEqual([false, false, false]); // 10 bytes / 4-byte parts = 3 parts
    const again = await a.upload(loaded);
    expect(again.reused).toBe(true);
    expect(fake.drive.files).toHaveLength(1);
  });

  it("keeps the real format: PNG bytes named .jpg are sent as .png", async () => {
    const { ctx } = setup({ messaging: auto });
    const r = await ctx.runtime.attachments!.load({ base64: PNG.toString("base64"), file_name: "photo.jpg" });
    expect(r).toMatchObject({ kind: "file", fileName: "photo.png", mime: "image/png" });
    const same = await ctx.runtime.attachments!.load({ base64: PNG.toString("base64"), file_name: "Miniatura.png" });
    expect(same).toMatchObject({ fileName: "Miniatura.png" });
  });

  it("URL safety: rejects http, private networks, oversize files and redirects to metadata", async () => {
    const { ctx } = setup({ messaging: auto });
    const mk = (fetchImpl: typeof fetch, ips: string[], maxBytes = 1000) =>
      new AttachmentService(ctx.runtime, { maxBytes, allowUrls: true, fetchImpl, resolver: async () => ips });
    const ok = async () => new Response(PNG, { headers: { "content-type": "image/png" } });
    await expect(mk(ok, ["8.8.8.8"]).load({ url: "http://example.com/a.png" })).rejects.toThrow(/https/);
    await expect(mk(ok, ["10.0.0.7"]).load({ url: "https://internal.example.com/a.png" })).rejects.toMatchObject({ code: "POLICY" });
    await expect(mk(ok, ["8.8.8.8"], 5).load({ url: "https://example.com/a.png" })).rejects.toThrow(/maximum/);
    const redirect = async (u: string | URL | Request) =>
      String(u).includes("public") ? new Response(null, { status: 302, headers: { location: "https://169.254.169.254/latest" } }) : ok();
    const svc = new AttachmentService(ctx.runtime, { maxBytes: 1000, allowUrls: true, fetchImpl: redirect as typeof fetch, resolver: async (h) => (h === "169.254.169.254" ? ["169.254.169.254"] : ["8.8.8.8"]) });
    await expect(svc.load({ url: "https://public.example.com/a.png" })).rejects.toMatchObject({ code: "POLICY" });
    const good = await mk(ok, ["8.8.8.8"]).load({ url: "https://cdn.example.com/photos/raffle.png" });
    expect(good).toMatchObject({ kind: "file", source: "url", fileName: "raffle.png", mime: "image/png" });
  });

  it("a web page URL is NOT downloaded: only the headers are read", async () => {
    const { ctx } = setup({ messaging: auto });
    const html = "<!doctype html><html><head><title>Shop</title></head><body>" + "x".repeat(500) + "</body></html>";
    const page = stubFetch(html, { "content-type": "text/html; charset=utf-8" });
    const svc = new AttachmentService(ctx.runtime, { maxBytes: 1e6, allowUrls: true, fetchImpl: page.fetchImpl, resolver: async () => ["8.8.8.8"] });
    expect(await svc.load("https://shop.example.com/")).toEqual({ kind: "page", url: "https://shop.example.com/", mime: "text/html" });
    expect(page.state.pulled).toBe(0);

    // HTML served without a proper type: detected from the first chunk, the rest is never read
    const sneaky = stubFetch(html, { "content-type": "application/octet-stream" });
    const svc2 = new AttachmentService(ctx.runtime, { maxBytes: 1e6, allowUrls: true, fetchImpl: sneaky.fetchImpl, resolver: async () => ["8.8.8.8"] });
    expect(await svc2.load({ url: "https://shop.example.com/x" })).toMatchObject({ kind: "page" });
    expect(sneaky.state.pulled).toBe(1);

    // A forced download (Content-Disposition: attachment) is a file even if it is HTML
    const download = stubFetch(PNG, { "content-type": "text/html", "content-disposition": 'attachment; filename="pic.png"' });
    const svc3 = new AttachmentService(ctx.runtime, { maxBytes: 1e6, allowUrls: true, fetchImpl: download.fetchImpl, resolver: async () => ["8.8.8.8"] });
    expect(await svc3.load({ url: "https://files.example.com/get?id=1" })).toMatchObject({ kind: "file", fileName: "pic.png", mime: "image/png" });
  });
});

describe("send_message with attachments", () => {
  it("sets the attachment on the template and CLEARS it (null) on the next message without one", async () => {
    const { ctx, fake } = setup({ messaging: auto });
    const r = await ctx.runtime.messaging!.send(100, [
      { text: "Here is the raffle photo 🎉", attachment: { base64: PNG.toString("base64"), file_name: "raffle.png" } },
      { text: "Which package do you like?" },
    ], { actor: "t" });
    expect(r.map((x) => x.status)).toEqual(["sent", "sent"]);
    expect(r[0]!.attachment).toMatchObject({ source: "base64", name: "raffle.png", type: "picture", reused: false });
    expect(fake.delivered.map((d) => [d.text, d.attachment ?? null])).toEqual([
      ["Here is the raffle photo 🎉", "raffle.png"],
      ["Which package do you like?", null],
    ]);
    const patches = fake.calls.filter((c) => c.method === "PATCH" && c.path === "/api/v4/chats/templates").map((c) => (c.body as any)[0].attachment);
    expect(patches[0]).toMatchObject({ id: "uuid-1", type: "picture" });
    expect(patches[1]).toBeNull();
  });

  it("binary files (multipart) are sent with their original name and format", async () => {
    const { ctx, fake } = setup({ messaging: auto });
    const files = new Map([["thumb", { bytes: PNG, fileName: "Miniatura.png", mime: "image/png" }]]);
    const r = await ctx.runtime.messaging!.send(100, [{ text: "Thumbnail", attachment: { file: "thumb" } }], { actor: "t", files });
    expect(r[0]!.attachment).toMatchObject({ source: "binary", name: "Miniatura.png", type: "picture", mime: "image/png" });
    expect(fake.delivered[0]!.attachment).toBe("Miniatura.png");
  });

  it("a web page URL goes as a link in the text: nothing is uploaded", async () => {
    const { ctx, fake } = setup({ messaging: auto });
    const page = stubFetch("<html><body>hi</body></html>", { "content-type": "text/html" });
    (ctx.runtime as any).attachments = new AttachmentService(ctx.runtime, { maxBytes: 1e6, allowUrls: true, fetchImpl: page.fetchImpl, resolver: async () => ["8.8.8.8"] });
    const r = await ctx.runtime.messaging!.send(100, [{ text: "Check our catalog", attachment: "https://shop.example.com/catalog" }], { actor: "t" });
    expect(r[0]!.attachment).toEqual({ link: "https://shop.example.com/catalog", reason: "web_page" });
    expect(fake.delivered[0]).toMatchObject({ text: "Check our catalog\n\nhttps://shop.example.com/catalog" });
    expect(fake.delivered[0]!.attachment).toBeUndefined();
    expect(fake.drive.files).toHaveLength(0);
  });

  it("webPageUrls: error rejects a web page URL before sending anything", async () => {
    const { ctx, fake } = setup({ messaging: { ...auto, webPageUrls: "error" } });
    const page = stubFetch("<html></html>", { "content-type": "text/html" });
    (ctx.runtime as any).attachments = new AttachmentService(ctx.runtime, { maxBytes: 1e6, allowUrls: true, fetchImpl: page.fetchImpl, resolver: async () => ["8.8.8.8"] });
    await expect(ctx.runtime.messaging!.send(100, [{ text: "Hi" }, { text: "Catalog", attachment: "https://shop.example.com/" }], { actor: "t" }))
      .rejects.toThrow(/Message 2: .*web page/);
    expect(fake.delivered).toHaveLength(0);
  });

  it("a video above the channel limit is sent and flagged: the client will get a kommo.cc link", async () => {
    const limits = [{ origins: ["waba"], pictureMB: 5, videoMB: 0.00001, fileMB: 100 }];
    const { ctx, fake } = setup({ messaging: { ...auto, channelMediaLimits: limits } });
    const r = await ctx.runtime.messaging!.send(100, [{ text: "The video 🎬", attachment: { base64: MP4.toString("base64"), file_name: "promo.mp4" } }], { actor: "t" });
    expect(r[0]!.attachment).toMatchObject({ name: "promo.mp4", type: "video", mime: "video/mp4", channel_link: true });
    expect(fake.delivered).toHaveLength(1);
    // Within the limit: no flag
    const ok = setup({ messaging: auto });
    const r2 = await ok.ctx.runtime.messaging!.send(100, [{ text: "v", attachment: MP4.toString("base64") }], { actor: "t" });
    expect(r2[0]!.attachment).not.toHaveProperty("channel_link");
  });

  it("oversizeMedia: error rejects an oversize file before sending anything", async () => {
    const limits = [{ origins: ["waba"], pictureMB: 5, videoMB: 0.00001, fileMB: 100 }];
    const strict = setup({ messaging: { ...auto, channelMediaLimits: limits, oversizeMedia: "error" } });
    await expect(strict.ctx.runtime.messaging!.send(100, [{ text: "hi" }, { text: "v", attachment: MP4.toString("base64") }], { actor: "t" }))
      .rejects.toThrow(/Message 2: the video .* delivers videos up to/);
    expect(strict.fake.delivered).toHaveLength(0);
  });

  it("validates every attachment before sending the first message", async () => {
    const { ctx, fake } = setup({ messaging: auto });
    await expect(ctx.runtime.messaging!.send(100, [
      { text: "Hello" },
      { text: "File", attachment: { base64: "this is not base64!!" } },
    ], { actor: "t" })).rejects.toMatchObject({ code: "VALIDATION" });
    expect(fake.delivered).toHaveLength(0);
  });

  it("dry_run validates the attachment without uploading it", async () => {
    const { ctx, fake } = setup({ messaging: auto });
    const r = await ctx.runtime.messaging!.send(100, [{ text: "Photo", attachment: { base64: PNG.toString("base64"), file_name: "x.png" } }], { actor: "t", dryRun: true });
    expect(r[0]).toMatchObject({ status: "dry_run", attachment: { name: "x.png", type: "picture" } });
    expect(fake.drive.files).toHaveLength(0);
  });
});
