import { ToolError } from "../errors.js";
import type { KLead, KPipeline } from "../kommo/types.js";
import { STATUS_LOST, STATUS_WON } from "../kommo/types.js";
import { parseStrictDate, zonedToUnix } from "../validation/dates.js";
import type { TenantRuntime } from "./runtime.js";

export const PERIODS = [
  "today",
  "yesterday",
  "this_week",
  "last_week",
  "this_month",
  "last_month",
  "last_7_days",
  "last_30_days",
  "custom",
] as const;
export type Period = (typeof PERIODS)[number];

const MAX_PAGES = 20; // 20 × 250 = 5000 leads per query (avoids unbounded scans)

/** Current "wall clock" date in the account's time zone. */
function todayIn(tz: string): { y: number; m: number; d: number } {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat("en-US", { timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit" })
      .formatToParts(new Date())
      .map((p) => [p.type, p.value]),
  );
  return { y: Number(parts.year), m: Number(parts.month), d: Number(parts.day) };
}

function shift(y: number, m: number, d: number, days: number) {
  const dt = new Date(Date.UTC(y, m - 1, d + days));
  return { y: dt.getUTCFullYear(), m: dt.getUTCMonth() + 1, d: dt.getUTCDate() };
}

/** [from, to) range in unix seconds for the period, in the account's time zone. Weeks run Monday to Sunday. */
export function periodRange(period: Period, tz: string, from?: string, to?: string): { from: number; to: number; label: string } {
  const start = (x: { y: number; m: number; d: number }) => zonedToUnix(x.y, x.m, x.d, 0, 0, 0, tz);
  const t = todayIn(tz);
  const weekday = (new Date(Date.UTC(t.y, t.m - 1, t.d)).getUTCDay() + 6) % 7; // 0 = Monday
  switch (period) {
    case "today":
      return { from: start(t), to: start(shift(t.y, t.m, t.d, 1)), label: "today" };
    case "yesterday":
      return { from: start(shift(t.y, t.m, t.d, -1)), to: start(t), label: "yesterday" };
    case "this_week": {
      const mon = shift(t.y, t.m, t.d, -weekday);
      return { from: start(mon), to: start(shift(mon.y, mon.m, mon.d, 7)), label: "this week" };
    }
    case "last_week": {
      const mon = shift(t.y, t.m, t.d, -weekday - 7);
      return { from: start(mon), to: start(shift(mon.y, mon.m, mon.d, 7)), label: "last week" };
    }
    case "this_month": {
      const next = t.m === 12 ? { y: t.y + 1, m: 1, d: 1 } : { y: t.y, m: t.m + 1, d: 1 };
      return { from: start({ y: t.y, m: t.m, d: 1 }), to: start(next), label: "this month" };
    }
    case "last_month": {
      const prev = t.m === 1 ? { y: t.y - 1, m: 12, d: 1 } : { y: t.y, m: t.m - 1, d: 1 };
      return { from: start(prev), to: start({ y: t.y, m: t.m, d: 1 }), label: "last month" };
    }
    case "last_7_days":
      return { from: start(shift(t.y, t.m, t.d, -6)), to: start(shift(t.y, t.m, t.d, 1)), label: "last 7 days" };
    case "last_30_days":
      return { from: start(shift(t.y, t.m, t.d, -29)), to: start(shift(t.y, t.m, t.d, 1)), label: "last 30 days" };
    case "custom": {
      if (!from || !to) throw new ToolError("VALIDATION", "With period=custom, give from and to (YYYY-MM-DD).");
      const f = parseStrictDate(from, tz, true);
      const tt = parseStrictDate(to, tz, true) + 86400; // "to" inclusivo
      if (tt <= f) throw new ToolError("VALIDATION", "The 'to' date must be equal to or after 'from'.");
      if (tt - f > 366 * 86400) throw new ToolError("VALIDATION", "The maximum range is 1 year.");
      return { from: f, to: tt, label: `${from} to ${to}` };
    }
  }
}

interface Bucket {
  count: number;
  revenue: number;
}

export class ReportService {
  constructor(private readonly rt: TenantRuntime) {}

  private async leads(query: Record<string, string | number>): Promise<{ leads: KLead[]; truncated: boolean }> {
    const leads = await this.rt.kommo.getAll<KLead>("/api/v4/leads", "leads", query, MAX_PAGES);
    return { leads, truncated: leads.length >= MAX_PAGES * 250 };
  }

  private async pipelines(ref?: string | number): Promise<KPipeline[]> {
    if (ref !== undefined) return [await this.rt.schema.pipeline(ref)];
    return (await this.rt.schema.get()).pipelines.filter((p) => !p.is_archive);
  }

  private async closedIn(pipelines: KPipeline[], statusId: number, from: number, to: number, withLoss = false) {
    const all: KLead[] = [];
    let truncated = false;
    // Kommo only filters one stage of one pipeline per request
    for (const p of pipelines) {
      const r = await this.leads({
        "filter[statuses][0][pipeline_id]": p.id,
        "filter[statuses][0][status_id]": statusId,
        "filter[closed_at][from]": from,
        "filter[closed_at][to]": to - 1,
        ...(withLoss ? { with: "loss_reason" } : {}),
      });
      all.push(...r.leads);
      truncated ||= r.truncated;
    }
    return { leads: all, truncated };
  }

  async salesReport(args: { period: Period; from?: string; to?: string; pipeline?: string | number; top?: number }) {
    const tz = this.rt.tenant.timezone;
    const range = periodRange(args.period, tz, args.from, args.to);
    const pipelines = await this.pipelines(args.pipeline);
    const won = await this.closedIn(pipelines, STATUS_WON, range.from, range.to);
    const lost = await this.closedIn(pipelines, STATUS_LOST, range.from, range.to, true);
    const createdQ: Record<string, string | number> = {
      "filter[created_at][from]": range.from,
      "filter[created_at][to]": range.to - 1,
    };
    if (args.pipeline !== undefined) createdQ["filter[pipeline_id][]"] = pipelines[0]!.id;
    const created = await this.leads(createdQ);

    const byUser = new Map<number, Bucket>();
    const byPipeline = new Map<number, Bucket>();
    let revenue = 0;
    for (const l of won.leads) {
      const price = l.price ?? 0;
      revenue += price;
      const u = byUser.get(l.responsible_user_id) ?? { count: 0, revenue: 0 };
      u.count++;
      u.revenue += price;
      byUser.set(l.responsible_user_id, u);
      const p = byPipeline.get(l.pipeline_id) ?? { count: 0, revenue: 0 };
      p.count++;
      p.revenue += price;
      byPipeline.set(l.pipeline_id, p);
    }
    const lossReasons = new Map<string, number>();
    for (const l of lost.leads) {
      const reason =
        (l as unknown as { _embedded?: { loss_reason?: Array<{ name?: string }> } })._embedded?.loss_reason?.[0]?.name ?? "No reason";
      lossReasons.set(reason, (lossReasons.get(reason) ?? 0) + 1);
    }
    const closed = won.leads.length + lost.leads.length;
    const userName = async (id: number) => (await this.rt.schema.userName(id)) ?? `#${id}`;

    return {
      account: this.rt.tenant.id,
      period: {
        label: range.label,
        from: new Date(range.from * 1000).toISOString(),
        to: new Date(range.to * 1000).toISOString(),
        timezone: tz,
      },
      pipelines: pipelines.map((p) => p.name),
      created: { count: created.leads.length },
      won: {
        count: won.leads.length,
        revenue,
        avg_ticket: won.leads.length ? Math.round(revenue / won.leads.length) : 0,
        by_responsible: await Promise.all(
          [...byUser.entries()].sort((a, b) => b[1].revenue - a[1].revenue).map(async ([id, b]) => ({ responsible: await userName(id), ...b })),
        ),
        by_pipeline: [...byPipeline.entries()].map(([id, b]) => ({
          pipeline: pipelines.find((p) => p.id === id)?.name ?? id,
          ...b,
        })),
        top_deals: await Promise.all(
          [...won.leads]
            .sort((a, b) => (b.price ?? 0) - (a.price ?? 0))
            .slice(0, args.top ?? 5)
            .map(async (l) => ({ id: l.id, name: l.name, price: l.price ?? 0, responsible: await userName(l.responsible_user_id) })),
        ),
      },
      lost: {
        count: lost.leads.length,
        by_reason: [...lossReasons.entries()].sort((a, b) => b[1] - a[1]).map(([reason, count]) => ({ reason, count })),
      },
      win_rate: closed ? Math.round((won.leads.length / closed) * 1000) / 10 : null,
      truncated: won.truncated || lost.truncated || created.truncated || undefined,
    };
  }

  /** Current pipeline snapshot: open leads per stage, with their value. */
  async pipelineSummary(args: { pipeline?: string | number }) {
    const pipelines = await this.pipelines(args.pipeline);
    const out = [];
    let truncated = false;
    for (const p of pipelines) {
      const r = await this.leads({ "filter[pipeline_id][]": p.id });
      truncated ||= r.truncated;
      const stages = (p._embedded?.statuses ?? []).filter((s) => s.id !== STATUS_WON && s.id !== STATUS_LOST);
      out.push({
        pipeline: p.name,
        stages: stages.map((s) => {
          const ls = r.leads.filter((l) => l.status_id === s.id);
          return { stage: s.name, open_leads: ls.length, value: ls.reduce((acc, l) => acc + (l.price ?? 0), 0) };
        }),
        open_total: r.leads.filter((l) => l.status_id !== STATUS_WON && l.status_id !== STATUS_LOST).length,
      });
    }
    return { account: this.rt.tenant.id, generated_at: new Date().toISOString(), pipelines: out, truncated: truncated || undefined };
  }
}
