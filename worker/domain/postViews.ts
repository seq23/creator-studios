// Reading Buffer's numbers honestly (letter F, 21 Dec 2026). Pure: no I/O.
// Buffer docs (developers.buffer.com/guides/post-metrics): a metric the network DID NOT report comes back
// as 0, exactly like a real zero (TikTok sometimes omits reach and Buffer says 0 with views in the
// hundreds). So a 0 from Buffer is never stored as a number: it is "unknown". A positive number is real.
// `metrics` null = Buffer has none for the post yet (the first numbers appear up to a day after sending).
import type { BufferMetric } from "../services/buffer";

export type ViewState = "numbers" | "no_numbers_yet" | "not_found";
export interface ViewNumbers {
  state: "numbers" | "no_numbers_yet";
  views: number | null;
  views_basis: "views" | "impressions" | null;
  likes: number | null;
  comments: number | null;
  shares: number | null;
  saves: number | null;
  avg_watch_s: number | null;
}

const NONE: ViewNumbers = { state: "no_numbers_yet", views: null, views_basis: null, likes: null, comments: null, shares: null, saves: null, avg_watch_s: null };

/** A positive count, or null (zero is "not reported", see the top of this file). */
function pos(metrics: BufferMetric[], ...types: string[]): number | null {
  for (const t of types) {
    const m = metrics.find((x) => x.type === t && x.unit !== "percentage");
    if (m && m.value > 0) return Math.round(m.value);
  }
  return null;
}

export function interpretMetrics(metrics: BufferMetric[] | null): ViewNumbers {
  if (!metrics || !metrics.length) return { ...NONE };
  const views = pos(metrics, "views");
  const impressions = views === null ? pos(metrics, "impressions") : null;
  const watch = metrics.find((m) => m.type === "averageTimeWatched");
  const out: ViewNumbers = {
    state: "no_numbers_yet",
    views: views ?? impressions,
    views_basis: views !== null ? "views" : impressions !== null ? "impressions" : null,
    likes: pos(metrics, "reactions", "likes"),
    comments: pos(metrics, "comments"),
    shares: pos(metrics, "shares"),
    saves: pos(metrics, "saves"),
    avg_watch_s: watch && watch.value > 0 ? Math.round(watch.value * 10) / 10 : null,
  };
  if (out.views !== null || out.likes !== null || out.comments !== null || out.shares !== null || out.saves !== null) out.state = "numbers";
  return out;
}

/** Buffer stops refreshing a post's numbers 30 days after it is sent (20 for X, 90 for YouTube). */
export const REFRESH_DAYS = { default: 30, youtube: 90 } as const;
/** A post we have never read is still tried for this long, so a studio connected late gets its history once. */
export const NEVER_READ_DAYS = 180;
const DAY = 86_400_000;

/**
 * Does this post still need a read today? Never before it had time to go out (1 h after its slot),
 * and not once Buffer has stopped refreshing it (a small grace day), unless we have never read it.
 */
export function needsRead(p: { platform: string; sentAt: string; everRead: boolean }, now: Date): boolean {
  const age = now.getTime() - Date.parse(p.sentAt);
  if (!Number.isFinite(age) || age < 3_600_000) return false;
  const window = (p.platform === "youtube" ? REFRESH_DAYS.youtube : REFRESH_DAYS.default) + 2;
  if (age <= window * DAY) return true;
  return !p.everRead && age <= NEVER_READ_DAYS * DAY;
}

/** The daily read steps aside when Buffer says the posting budget is getting thin (posting comes first). */
export const BUDGET_FLOOR = { r24h: 60, r30d: 150 } as const;
export function budgetLow(limits: { r24h: number | null; r30d: number | null } | null | undefined): boolean {
  if (!limits) return false;
  return (limits.r24h !== null && limits.r24h < BUDGET_FLOOR.r24h) || (limits.r30d !== null && limits.r30d < BUDGET_FLOOR.r30d);
}
