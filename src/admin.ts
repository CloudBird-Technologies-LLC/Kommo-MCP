/**
 * Admin page (/admin) and admin API (/admin/api/keys) to create, list and revoke the server access keys.
 * Both are enabled only when ADMIN_TOKEN is set; otherwise every /admin path answers 404.
 *
 *  - Page: log in with ADMIN_TOKEN → a sealed, HttpOnly, SameSite=Strict cookie (12 h) scoped to /admin.
 *    Form posts must come from the server's own host (Origin check), so other sites cannot drive it.
 *  - API: Authorization: Bearer <ADMIN_TOKEN>. JSON in, JSON out.
 *
 * Failed logins count against the same per-IP limiter as failed API authentications.
 */
import { createHash, timingSafeEqual } from "node:crypto";
import express, { type Express, type Request, type Response, type NextFunction } from "express";
import type { AccessKeyRecord, AccessKeyStore } from "./auth/accessKeys.js";
import { Sealer } from "./auth/crypto.js";
import { escapeHtml } from "./auth/oauth.js";
import { log } from "./logger.js";
import type { WindowLimiter } from "./util/windowLimiter.js";

export interface AdminOptions {
  token: string;
  keys: AccessKeyStore;
  authFails: WindowLimiter;
}

const COOKIE = "kmcp_admin";
const SESSION_MS = 12 * 3600_000;

/** The request's Origin is this server's own host (forms of the admin page). */
export function sameHostOrigin(req: Request): boolean {
  const origin = req.header("origin");
  if (!origin) return false;
  let host: string;
  try {
    host = new URL(origin).host.toLowerCase();
  } catch {
    return false;
  }
  const candidates = [req.header("host"), req.header("x-forwarded-host")?.split(",")[0]]
    .map((h) => h?.trim().toLowerCase())
    .filter(Boolean);
  return candidates.includes(host);
}

function sameSecret(a: string, b: string): boolean {
  const ha = createHash("sha256").update(a).digest();
  const hb = createHash("sha256").update(b).digest();
  return timingSafeEqual(ha, hb);
}

function readCookie(req: Request, name: string): string | undefined {
  const raw = req.header("cookie");
  if (!raw) return undefined;
  for (const part of raw.split(";")) {
    const i = part.indexOf("=");
    if (i > 0 && part.slice(0, i).trim() === name) return decodeURIComponent(part.slice(i + 1).trim());
  }
  return undefined;
}

function publicRecord(k: AccessKeyRecord) {
  return { id: k.id, label: k.label, hint: k.hint, created_at: k.created_at || null, source: k.source ?? "server", revocable: !k.source };
}

export function mountAdmin(app: Express, opts: AdminOptions): void {
  const sealer = new Sealer(`admin|${opts.token}`);
  const form = express.urlencoded({ extended: false, limit: "4kb" });
  const json = express.json({ limit: "4kb" });

  const loggedIn = (req: Request) => {
    const c = readCookie(req, COOKIE);
    const s = c ? sealer.open<{ exp: number }>(c) : undefined;
    return !!s && typeof s.exp === "number" && s.exp > Date.now();
  };

  /** Page actions: valid session + a same-host Origin (CSRF). */
  const pageAuth = (req: Request, res: Response, next: NextFunction) => {
    if (!sameHostOrigin(req)) {
      res.status(403).type("text/plain").send("Forbidden: the request did not come from this server's admin page.");
      return;
    }
    if (!loggedIn(req)) {
      res.redirect(303, "/admin");
      return;
    }
    next();
  };

  const apiAuth = (req: Request, res: Response, next: NextFunction) => {
    const ip = req.ip ?? "?";
    const wait = opts.authFails.peek(ip);
    if (wait) {
      res.set("Retry-After", String(Math.ceil(wait / 1000))).status(429).json({ error: "Too many failed attempts; wait and try again" });
      return;
    }
    const h = req.header("authorization");
    const given = h?.toLowerCase().startsWith("bearer ") ? h.slice(7).trim() : "";
    if (!given || !sameSecret(given, opts.token)) {
      opts.authFails.hit(ip);
      log.warn("admin API authentication failed", { ip });
      res.status(401).json({ error: "Invalid admin token (send Authorization: Bearer <ADMIN_TOKEN>)" });
      return;
    }
    next();
  };

  // ───────────── JSON API ─────────────
  app.get("/admin/api/keys", apiAuth, (_req, res) => {
    res.json({ required: opts.keys.required, keys: opts.keys.list().map(publicRecord) });
  });

  app.post("/admin/api/keys", apiAuth, json, (req, res) => {
    const label = typeof req.body?.label === "string" ? req.body.label : "";
    try {
      const { key, record } = opts.keys.create(label);
      res.status(201).json({ key, ...publicRecord(record), note: "Store the key now: it is not shown again." });
    } catch (e) {
      res.status(400).json({ error: (e as Error).message });
    }
  });

  app.delete("/admin/api/keys/:id", apiAuth, (req, res) => {
    const id = String(req.params.id);
    if (!opts.keys.revoke(id)) {
      res.status(404).json({ error: `No revocable key with id "${id}"` });
      return;
    }
    res.json({ revoked: id, required: opts.keys.required });
  });

  // ───────────── page ─────────────
  app.get("/admin", (req, res) => {
    if (!loggedIn(req)) return sendPage(res, loginBody());
    const notice = req.query.revoked ? `Key ${String(req.query.revoked)} revoked.` : undefined;
    sendPage(res, dashboardBody(opts.keys, { notice }));
  });

  app.post("/admin/login", form, (req, res) => {
    const ip = req.ip ?? "?";
    if (!sameHostOrigin(req)) {
      res.status(403).type("text/plain").send("Forbidden: the request did not come from this server's admin page.");
      return;
    }
    const wait = opts.authFails.peek(ip);
    if (wait) return sendPage(res, loginBody("Too many failed attempts. Wait a minute and try again."), 429);
    const given = typeof req.body?.token === "string" ? req.body.token : "";
    if (!given || !sameSecret(given, opts.token)) {
      opts.authFails.hit(ip);
      log.warn("admin login failed", { ip });
      return sendPage(res, loginBody("Wrong admin token."), 401);
    }
    const cookie = sealer.seal({ exp: Date.now() + SESSION_MS });
    res.set(
      "Set-Cookie",
      `${COOKIE}=${cookie}; Path=/admin; HttpOnly; SameSite=Strict; Max-Age=${SESSION_MS / 1000}${req.secure ? "; Secure" : ""}`,
    );
    log.info("admin logged in", { ip });
    res.redirect(303, "/admin");
  });

  app.post("/admin/logout", form, (req, res) => {
    res.set("Set-Cookie", `${COOKIE}=; Path=/admin; HttpOnly; SameSite=Strict; Max-Age=0${req.secure ? "; Secure" : ""}`);
    res.redirect(303, "/admin");
  });

  app.post("/admin/keys", form, pageAuth, (req, res) => {
    const label = typeof req.body?.label === "string" ? req.body.label : "";
    try {
      const created = opts.keys.create(label);
      sendPage(res, dashboardBody(opts.keys, { created }));
    } catch (e) {
      sendPage(res, dashboardBody(opts.keys, { error: (e as Error).message, label }), 400);
    }
  });

  app.post("/admin/keys/:id/revoke", form, pageAuth, (req, res) => {
    const id = String(req.params.id);
    if (!opts.keys.revoke(id)) {
      sendPage(res, dashboardBody(opts.keys, { error: `No revocable key with id "${id}".` }), 404);
      return;
    }
    res.redirect(303, `/admin?revoked=${encodeURIComponent(id)}`);
  });
}

// ───────────── HTML ─────────────

function sendPage(res: Response, body: string, status = 200) {
  res
    .status(status)
    .set({
      "Content-Type": "text/html; charset=utf-8",
      // Same-origin referrer so the browser sends a real Origin on form posts (no-referrer would send "null")
      "Referrer-Policy": "same-origin",
      "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'",
    })
    .send(`<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex"><title>Kommo MCP · Access keys</title>
<style>
body{font-family:system-ui,-apple-system,Segoe UI,Roboto,sans-serif;background:#f5f3ff;margin:0;color:#1f1147}
main{background:#fff;max-width:760px;margin:32px auto;padding:28px;border-radius:14px;box-shadow:0 8px 30px rgba(76,29,149,.12)}
h1{font-size:20px;margin:0 0 6px}h2{font-size:16px;margin:24px 0 8px}p{line-height:1.5;margin:8px 0;color:#4b3f72;font-size:14px}
label{display:block;font-weight:600;margin:14px 0 6px;font-size:14px}
input[type=text],input[type=password]{width:100%;box-sizing:border-box;padding:10px 12px;border:1px solid #c4b5fd;border-radius:8px;font:inherit}
button{padding:9px 14px;border-radius:8px;font:inherit;font-weight:600;cursor:pointer;border:1px solid #7c3aed;background:#7c3aed;color:#fff}
button.ghost{background:#fff;color:#7c3aed}button.danger{background:#fff;color:#b91c1c;border-color:#fca5a5}
table{width:100%;border-collapse:collapse;font-size:14px}th,td{text-align:left;padding:8px 6px;border-bottom:1px solid #ede9fe}
th{color:#6b5b95;font-weight:600}td form{margin:0}
.row{display:flex;gap:10px;align-items:flex-end}.row>div{flex:1}
.err{background:#fef2f2;color:#b91c1c;padding:8px 10px;border-radius:8px;font-size:14px}
.ok{background:#ecfdf5;color:#065f46;padding:8px 10px;border-radius:8px;font-size:14px}
.key{background:#fffbeb;border:1px solid #fcd34d;padding:14px;border-radius:10px;margin:12px 0}
.key input{font-family:ui-monospace,Consolas,monospace;font-size:13px;width:100%;box-sizing:border-box;padding:10px;border:1px solid #fcd34d;border-radius:8px}
code{background:#f5f3ff;padding:1px 5px;border-radius:4px}.muted{color:#8b7fb0}
.top{display:flex;justify-content:space-between;align-items:center}
</style></head><body><main>${body}</main></body></html>`);
}

function loginBody(error?: string): string {
  return `<h1>Kommo MCP · Admin</h1>
<p>Log in with the server's <code>ADMIN_TOKEN</code> to manage the access keys.</p>
${error ? `<p class="err">${escapeHtml(error)}</p>` : ""}
<form method="post" action="/admin/login" autocomplete="off">
<label for="token">Admin token</label>
<input id="token" name="token" type="password" autocomplete="current-password" spellcheck="false" autofocus>
<p><button type="submit">Log in</button></p>
</form>`;
}

function dashboardBody(
  keys: AccessKeyStore,
  o: { created?: { key: string; record: AccessKeyRecord }; error?: string; notice?: string; label?: string } = {},
): string {
  const list = keys.list();
  const rows = list.length
    ? list
        .map(
          (k) => `<tr><td>${escapeHtml(k.label)}</td><td><code>${escapeHtml(k.hint)}</code></td><td><code>${escapeHtml(k.id)}</code></td>
<td>${k.created_at ? escapeHtml(k.created_at.slice(0, 16).replace("T", " ")) + " UTC" : '<span class="muted">—</span>'}</td>
<td>${
            k.source
              ? '<span class="muted">environment</span>'
              : `<form method="post" action="/admin/keys/${encodeURIComponent(k.id)}/revoke"><button class="danger" type="submit">Revoke</button></form>`
          }</td></tr>`,
        )
        .join("\n")
    : `<tr><td colspan="5" class="muted">No keys yet.</td></tr>`;
  const status = keys.required
    ? `<p class="ok">Locked: requests with Kommo credentials must send one of these keys as <code>x-api-key</code>.</p>`
    : `<p class="err">Open: there are no access keys, so <strong>any valid Kommo token</strong> can use this server. Create a key to lock it.</p>`;
  const created = o.created
    ? `<div class="key"><strong>New key for “${escapeHtml(o.created.record.label)}”.</strong> Copy it now: it is not stored and will not be shown again.
<p><input type="text" readonly value="${escapeHtml(o.created.key)}" aria-label="New access key"></p>
<p>Agents send it as the <code>x-api-key</code> header (or enter it on the OAuth connection page).</p></div>`
    : "";
  return `<div class="top"><h1>Access keys</h1>
<form method="post" action="/admin/logout"><button class="ghost" type="submit">Log out</button></form></div>
${status}
${o.error ? `<p class="err">${escapeHtml(o.error)}</p>` : ""}
${o.notice ? `<p class="ok">${escapeHtml(o.notice)} Agents using it are rejected from now on.</p>` : ""}
${created}
<h2>Create a key</h2>
<form method="post" action="/admin/keys" autocomplete="off" class="row">
<div><label for="label">Name (who or what will use it)</label>
<input id="label" name="label" type="text" maxlength="60" placeholder="n8n production" value="${escapeHtml(o.label ?? "")}" required></div>
<div style="flex:0"><button type="submit">Create</button></div>
</form>
<h2>Existing keys</h2>
<table><thead><tr><th>Name</th><th>Starts with</th><th>Id</th><th>Created</th><th></th></tr></thead>
<tbody>
${rows}
</tbody></table>
<p class="muted">Only a hash of each key is kept. Revoking a key also disconnects the OAuth connections made with it.</p>`;
}
