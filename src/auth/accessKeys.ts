/**
 * Server access keys: who may use this server (on top of the Kommo credentials each agent sends).
 * Created on the server (admin page, admin API or the container console), stored as sha256 hashes only.
 * The plain key is shown once, at creation.
 *
 * The file is re-read when it changes, so keys created or revoked from the console apply to the running
 * server without a restart.
 */
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { log } from "../logger.js";
import { sha256 } from "../tenants/store.js";

export interface AccessKeyRecord {
  /** Short public id (used to revoke). */
  id: string;
  label: string;
  sha256: string;
  /** First characters of the key, to recognize it. */
  hint: string;
  created_at: string;
  /** Keys from the ACCESS_KEYS variable cannot be revoked from the server. */
  source?: "env";
}

interface FileShape {
  keys: AccessKeyRecord[];
}

const RELOAD_CHECK_MS = 2000;
const LABEL_RE = /^[\p{L}\p{N} ._@-]{1,60}$/u;

export class AccessKeyStore {
  private fileKeys: AccessKeyRecord[] = [];
  private readonly envKeys: AccessKeyRecord[];
  private hashes = new Set<string>();
  private mtimeMs = -1;
  private lastCheck = 0;

  /** file = where keys are kept (undefined = memory only, e.g. tests); envHashes = ACCESS_KEYS. */
  constructor(
    private readonly file: string | undefined,
    envHashes: string[] = [],
  ) {
    this.envKeys = envHashes.map((h, i) => ({
      id: `env${i + 1}`,
      label: "ACCESS_KEYS variable",
      sha256: h.toLowerCase(),
      hint: "(set in the environment)",
      created_at: "",
      source: "env" as const,
    }));
    this.reload(true);
  }

  private reload(force = false) {
    if (!this.file) {
      this.rebuild();
      return;
    }
    const now = Date.now();
    if (!force && now - this.lastCheck < RELOAD_CHECK_MS) return;
    this.lastCheck = now;
    let mtime = 0;
    try {
      mtime = existsSync(this.file) ? statSync(this.file).mtimeMs : 0;
    } catch {
      mtime = 0;
    }
    if (!force && mtime === this.mtimeMs) return;
    this.mtimeMs = mtime;
    if (mtime === 0) {
      this.fileKeys = [];
    } else {
      try {
        const data = JSON.parse(readFileSync(this.file, "utf8")) as Partial<FileShape>;
        this.fileKeys = (data.keys ?? []).filter((k) => /^[a-f0-9]{64}$/.test(k.sha256 ?? ""));
      } catch (e) {
        // Keep the previous keys rather than opening the server because of a broken file
        log.error("could not read the access keys file; keeping the previous keys", { file: this.file, error: String(e) });
      }
    }
    this.rebuild();
  }

  private rebuild() {
    this.hashes = new Set([...this.fileKeys, ...this.envKeys].map((k) => k.sha256));
  }

  private save() {
    if (!this.file) {
      this.rebuild();
      return;
    }
    mkdirSync(dirname(this.file), { recursive: true });
    const tmp = `${this.file}.tmp`;
    writeFileSync(tmp, JSON.stringify({ keys: this.fileKeys } satisfies FileShape, null, 2), { mode: 0o600 });
    renameSync(tmp, this.file);
    this.mtimeMs = statSync(this.file).mtimeMs;
    this.rebuild();
  }

  /** At least one key exists: every request with Kommo credentials must send one. */
  get required(): boolean {
    this.reload();
    return this.hashes.size > 0;
  }

  list(): AccessKeyRecord[] {
    this.reload();
    return [...this.fileKeys, ...this.envKeys];
  }

  /** Creates a key. The plain key is returned once and never stored. */
  create(label: string): { key: string; record: AccessKeyRecord } {
    this.reload(true);
    const clean = label.trim();
    if (!LABEL_RE.test(clean)) throw new Error("The label must have 1-60 letters, digits, spaces or . _ @ -");
    const key = "kmcp_" + randomBytes(32).toString("base64url");
    const hash = sha256(key);
    const record: AccessKeyRecord = {
      id: hash.slice(0, 10),
      label: clean,
      sha256: hash,
      hint: `${key.slice(0, 9)}…`,
      created_at: new Date().toISOString(),
    };
    this.fileKeys.push(record);
    this.save();
    log.info("access key created", { id: record.id, label: record.label });
    return { key, record };
  }

  /** Revokes a key by id. Returns false if it does not exist (or comes from the environment). */
  revoke(id: string): boolean {
    this.reload(true);
    const before = this.fileKeys.length;
    this.fileKeys = this.fileKeys.filter((k) => k.id !== id);
    if (this.fileKeys.length === before) return false;
    this.save();
    log.info("access key revoked", { id });
    return true;
  }

  /** Returns the key's hash if it is valid. */
  check(key: string | undefined): string | undefined {
    if (!key || key.length < 16) return undefined;
    this.reload();
    const h = sha256(key);
    return this.hashes.has(h) ? h : undefined;
  }

  hashValid(hash: string): boolean {
    this.reload();
    return this.hashes.has(hash.toLowerCase());
  }
}
