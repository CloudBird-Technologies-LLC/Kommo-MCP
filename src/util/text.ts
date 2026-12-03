/** Normalizes names for comparison: lowercase, no accents, collapsed spaces. */
export function normalizeName(s: string): string {
  return s
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/\s+/g, " ")
    .trim();
}

/** Levenshtein distance (to suggest names, never to pick one automatically). */
export function levenshtein(a: string, b: string): number {
  if (a === b) return 0;
  const dp = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    let prev = dp[0]!;
    dp[0] = i;
    for (let j = 1; j <= b.length; j++) {
      const tmp = dp[j]!;
      dp[j] = Math.min(dp[j]! + 1, dp[j - 1]! + 1, prev + (a[i - 1] === b[j - 1] ? 0 : 1));
      prev = tmp;
    }
  }
  return dp[b.length]!;
}

/** Returns up to `max` similar candidates, to include in error messages. */
export function suggest(input: string, candidates: string[], max = 5): string[] {
  const n = normalizeName(input);
  return candidates
    .map((c) => {
      const nc = normalizeName(c);
      const score = nc.includes(n) || n.includes(nc) ? 0 : levenshtein(n, nc);
      return { c, score };
    })
    .filter((x) => x.score <= Math.max(3, Math.floor(n.length / 3)))
    .sort((a, b) => a.score - b.score)
    .slice(0, max)
    .map((x) => x.c);
}

export const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
