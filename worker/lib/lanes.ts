// Lanes at run time (Creator Studio rebuild, phase 2; per-studio switch "lanes", shared/lanes.ts):
// the owner's rules per lane (Settings key lane_rules, written only by the owner on the Lanes
// screen), and the summary the Lanes screen shows (queue, next post, this week's use, stats).
import type { Env } from "../env";
import { getSetting } from "./db";
import { upgradesFor } from "./upgrades";
import { cleanAllLaneRules, LANES, laneOfClipPost, laneOfPhotoPost, type AllLaneRules, type LaneKey, type LaneRules } from "@shared/lanes";

export const LANE_RULES_KEY = "lane_rules";

/** Every lane's rules (defaults for any lane she has not changed). */
export async function readLaneRules(env: Env): Promise<AllLaneRules> {
  return cleanAllLaneRules(await getSetting<unknown>(env.DB, LANE_RULES_KEY, {}));
}

/** The rules to apply now, or null when this studio does not have lanes. */
export async function activeLaneRules(env: Env): Promise<AllLaneRules | null> {
  return upgradesFor(env).lanes ? readLaneRules(env) : null;
}

export interface LaneSummary {
  key: LaneKey;
  label: string;
  holds: string;
  rules: LaneRules;
  /** Posts waiting to go out (planned or lined up). */
  queued: number;
  /** Posts held off the calendar (by the check, a lane rule or her). */
  held: number;
  /** Posts that went out in the last 30 days, and their views when the platform reported them. */
  posted_30d: number;
  views_30d: number | null;
  /** When the lane's next post goes out; null = nothing queued. */
  next_at: string | null;
  /** Approved clips that could still go in this lane (for clip lanes). */
  ready_clips: number | null;
}

interface Row {
  platform: string;
  full_video: number;
  campaign_id: string | null;
  status: string;
  scheduled_at: string;
  posted_at: string | null;
  views: number | null;
}

/** What the Lanes screen shows for every lane. */
export async function laneSummaries(env: Env, now = new Date()): Promise<LaneSummary[]> {
  const rules = await readLaneRules(env);
  const since = new Date(now.getTime() - 30 * 86400_000).toISOString();
  const nowIso = now.toISOString();
  const { results: clipRows } = await env.DB.prepare(
    `SELECT p.platform, c.full_video, c.campaign_id, p.status, p.scheduled_at, p.posted_at,
       (SELECT m.views FROM metrics m WHERE m.post_id = p.id ORDER BY m.captured_at DESC LIMIT 1) AS views
     FROM posts p JOIN clips c ON c.id = p.clip_id
     WHERE p.status IN ('planned', 'in_buffer', 'unscheduled', 'failed') OR (p.status = 'posted' AND COALESCE(p.posted_at, p.scheduled_at) >= ?)`,
  )
    .bind(since)
    .all<Row>();
  const { results: photoRows } = await env.DB.prepare(
    `SELECT platform, item_kind, status, scheduled_at, posted_at FROM social_posts
     WHERE deleted_at IS NULL AND NOT (status = 'waiting' AND error = 'review') AND (status IN ('scheduled', 'waiting', 'held', 'sending') OR (status = 'posted' AND COALESCE(posted_at, scheduled_at) >= ?))`,
  )
    .bind(since)
    .all<{ platform: string; item_kind: string; status: string; scheduled_at: string; posted_at: string | null }>();
  const { results: ready } = await env.DB.prepare(
    "SELECT platforms, full_video, campaign_id FROM clips WHERE status = 'approved' AND hidden = 0 AND style_of IS NULL",
  ).all<{ platforms: string; full_video: number; campaign_id: string | null }>();
  const out: LaneSummary[] = LANES.map((l) => ({ key: l.key, label: l.label, holds: l.holds, rules: rules[l.key], queued: 0, held: 0, posted_30d: 0, views_30d: null, next_at: null, ready_clips: l.key === "instagram_posts" ? null : 0 }));
  const by = (k: LaneKey | null) => (k ? out.find((o) => o.key === k)! : null);
  const nextOf = (s: LaneSummary, at: string) => {
    if (at >= nowIso && (!s.next_at || at < s.next_at)) s.next_at = at;
  };
  for (const r of clipRows) {
    const s = by(laneOfClipPost(r));
    if (!s) continue;
    if (r.status === "planned" || r.status === "in_buffer") {
      s.queued++;
      nextOf(s, r.scheduled_at);
    } else if (r.status === "unscheduled") s.held++;
    else if (r.status === "posted") {
      s.posted_30d++;
      if (r.views !== null) s.views_30d = (s.views_30d ?? 0) + r.views;
    }
  }
  for (const r of photoRows) {
    const s = by(laneOfPhotoPost(r));
    if (!s) continue;
    if (r.status === "scheduled" || r.status === "waiting" || r.status === "sending") {
      s.queued++;
      nextOf(s, r.scheduled_at);
    } else if (r.status === "held") s.held++;
    else if (r.status === "posted") s.posted_30d++;
  }
  for (const c of ready) {
    let platforms: string[] = [];
    try {
      const v = JSON.parse(c.platforms);
      platforms = Array.isArray(v) ? v.map(String) : [];
    } catch {
      platforms = [];
    }
    if (c.full_video) platforms = ["youtube"];
    const seen = new Set<LaneKey>();
    for (const p of platforms) {
      const k = laneOfClipPost({ platform: p, full_video: c.full_video, campaign_id: c.campaign_id });
      if (k && !seen.has(k)) {
        seen.add(k);
        const s = by(k)!;
        if (s.ready_clips !== null) s.ready_clips++;
      }
    }
  }
  return out;
}
