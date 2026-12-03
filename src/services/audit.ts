import { appendFile, mkdir } from "node:fs/promises";
import { dirname } from "node:path";
import { log } from "../logger.js";

export interface AuditEntry {
  tenant: string;
  actor: string;
  action: string;
  entity: string;
  entityId: number;
  dryRun?: boolean;
  before?: unknown;
  after?: unknown;
  result: "ok" | "noop" | "error" | "unconfirmed";
  detail?: unknown;
}

/** Audit log (JSONL) of every write made to Kommo. AUDIT_LOG_FILE="off" (or empty) disables it. */
export class AuditLog {
  private ready?: Promise<void>;
  private readonly enabled: boolean;
  constructor(private readonly file: string) {
    this.enabled = !!file.trim() && file.trim().toLowerCase() !== "off";
  }

  async write(entry: AuditEntry): Promise<void> {
    if (!this.enabled) return;
    try {
      this.ready ??= mkdir(dirname(this.file), { recursive: true }).then(() => undefined);
      await this.ready;
      await appendFile(this.file, JSON.stringify({ ts: new Date().toISOString(), ...entry }) + "\n", "utf8");
    } catch (e) {
      log.error("could not write the audit log", { error: String(e) });
    }
  }
}
