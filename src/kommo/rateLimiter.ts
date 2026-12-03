import { sleep } from "../util/text.js";

/**
 * Spacing limiter: at most `rps` requests per second, evenly spread (no bursts). FIFO order.
 *
 * It can also "pause" until a given time (when Kommo answers 429/403).
 */
export class RateLimiter {
  private nextSlot = 0;
  private pausedUntil = 0;
  private readonly intervalMs: number;
  private waiting = 0;

  constructor(
    rps: number,
    private readonly now: () => number = Date.now,
    private readonly wait: (ms: number) => Promise<void> = sleep,
  ) {
    if (!(rps > 0)) throw new Error("rps must be > 0");
    this.intervalMs = 1000 / rps;
  }

  /** Waits for its turn. */
  async acquire(): Promise<void> {
    const now = this.now();
    const at = Math.max(now, this.nextSlot, this.pausedUntil);
    this.nextSlot = at + this.intervalMs;
    const delay = at - now;
    if (delay > 0) {
      this.waiting++;
      try {
        await this.wait(delay);
      } finally {
        this.waiting--;
      }
    }
  }

  /** Blocks new turns until `untilMs` (epoch ms). */
  pauseUntil(untilMs: number): void {
    this.pausedUntil = Math.max(this.pausedUntil, untilMs);
    this.nextSlot = Math.max(this.nextSlot, this.pausedUntil);
  }

  /** Remaining pause in ms (0 if not paused). */
  pauseRemaining(): number {
    return Math.max(0, this.pausedUntil - this.now());
  }

  get queued(): number {
    return this.waiting;
  }
}
