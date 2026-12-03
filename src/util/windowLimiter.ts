/**
 * Sliding-window limiter per key (inbound requests).
 * hit() returns 0 if allowed, or the ms to wait if the limit was exceeded.
 */
export class WindowLimiter {
  private hits = new Map<string, number[]>();

  constructor(
    private readonly max: number,
    private readonly windowMs: number,
    private readonly now: () => number = Date.now,
  ) {}

  hit(key: string): number {
    if (this.max <= 0) return 0; // disabled
    const t = this.now();
    const arr = (this.hits.get(key) ?? []).filter((x) => t - x < this.windowMs);
    if (arr.length >= this.max) {
      this.hits.set(key, arr);
      return this.windowMs - (t - arr[0]!);
    }
    arr.push(t);
    this.hits.set(key, arr);
    if (this.hits.size > 10_000) this.prune(t);
    return 0;
  }

  /** Like hit() but without counting: the ms to wait if the key is already over the limit, else 0. */
  peek(key: string): number {
    if (this.max <= 0) return 0;
    const t = this.now();
    const arr = (this.hits.get(key) ?? []).filter((x) => t - x < this.windowMs);
    return arr.length >= this.max ? this.windowMs - (t - arr[0]!) : 0;
  }

  private prune(t: number): void {
    for (const [k, arr] of this.hits) {
      if (!arr.some((x) => t - x < this.windowMs)) this.hits.delete(k);
    }
  }
}
