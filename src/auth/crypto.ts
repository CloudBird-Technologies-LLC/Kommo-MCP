import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";

/**
 * Seals small JSON payloads with AES-256-GCM (confidential + tamper-proof). Used so OAuth tokens and client
 * registrations carry their own data and the server keeps no state.
 */
export class Sealer {
  private readonly key: Buffer;

  /** Without a secret a random key is used: everything sealed becomes invalid when the process restarts. */
  constructor(secret?: string) {
    this.key = secret ? createHash("sha256").update(`kommo-mcp|${secret}`).digest() : randomBytes(32);
  }

  seal(payload: unknown): string {
    const iv = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", this.key, iv);
    const ct = Buffer.concat([cipher.update(JSON.stringify(payload), "utf8"), cipher.final()]);
    return Buffer.concat([iv, cipher.getAuthTag(), ct]).toString("base64url");
  }

  open<T>(sealed: string): T | undefined {
    try {
      const raw = Buffer.from(sealed, "base64url");
      if (raw.length < 29) return undefined;
      const decipher = createDecipheriv("aes-256-gcm", this.key, raw.subarray(0, 12));
      decipher.setAuthTag(raw.subarray(12, 28));
      const pt = Buffer.concat([decipher.update(raw.subarray(28)), decipher.final()]);
      return JSON.parse(pt.toString("utf8")) as T;
    } catch {
      return undefined;
    }
  }
}
