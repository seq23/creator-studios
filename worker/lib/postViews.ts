// The daily read of view counts from Buffer (letter F, 21 Dec 2026). Studios that post through Buffer
// have no Google or Meta sign-in, so their Stats screen had no numbers. Once a day this asks Buffer for
// the sent posts' numbers (developers.buffer.com/guides/post-metrics) and keeps them in `post_views`.
// Rules it keeps:
//  - a read that fails (key without the insights scope, Buffer down, rate limited) changes NO number:
//    the last good one stays, and the screen says "couldn't check" with the time we last did;
//  - a 0 from Buffer is never stored as a number (it also means "the network never said"), see
//    worker/domain/postViews.ts;
//  - a studio with nothing posted through Buffer makes no request at all;
//  - posting comes first: when Buffer says the budget is thin, the read steps aside;
//  - no key, address or post text is ever logged.
import type { Env } from "../env";
import { fakeServices } from "../env";
import { getSetting, setSetting } from "./db";
import { log } from "./log";
import { practice } from "./practice";
import { getConnectionSecret } from "./connections";
import { POST_CLICKS_SQL, POST_DEALS_WON_SQL } from "./postLinks";
import { facebookConnected } from "../services/facebook";
import { getBuffer, type BufferChannel, type BufferFailKind, type BufferLimits, type BufferFacebookPage } from "../services/buffer";
import { budgetLow, interpretMetrics, needsRead } from "../domain/postViews";

export const VIEWS_STATUS_KEY = "post_views_status";
export const MAX_PAGES = 4;
/** "not_ready": no channel list cached yet (the hourly check fills it); "low_budget": stepped aside for posting. */
export type ViewsFail = BufferFailKind | "not_ready" | "low_budget";
export interface ViewsStatus {
  /** When the daily read last ran (or stepped aside). */
  at: string;
  /** When its numbers were last read OK; null = never. */
  ok_at: string | null;
  ok: boolean;
  kind: ViewsFail | null;
  posts: number;
  pages: number;
  limits: BufferLimits | null;
  /** When `limits` were read. */
  limits_at: string | null;
}

interface Eligible {
  kind: "clip" | "photo";
  id: string;
  platform: string;
  bufferId: string;
  sentAt: string;
  channelId: string;
}

export async function readPostViews(env: Env, opts: { now?: Date; force?: boolean } = {}): Promise<ViewsStatus | null> {
  const now = opts.now ?? new Date();
  const at = now.toISOString();
  if (practice(env, "buffer") && !fakeServices(env)) return null;
  const key = await getConnectionSecret(env, "buffer");
  if (!key) return null;

  const row = await env.DB.prepare("SELECT meta FROM connections WHERE service = 'buffer'").first<{ meta: string }>();
  let meta: { organization_id?: string; channels?: BufferChannel[]; facebook?: BufferFacebookPage | null } = {};
  try {
    meta = JSON.parse(row?.meta ?? "{}") ?? {};
  } catch {
    /* no cached channels: "not_ready" below */
  }
  const channelOf = (platform: string): string | null => {
    if (platform === "facebook") return meta.facebook?.id ?? null;
    return (meta.channels ?? []).find((c) => c.platform === platform)?.id ?? null;
  };

  // Everything posted through Buffer that is still inside Buffer's refresh window (or never read).
  const clips = (await env.DB.prepare("SELECT id, platform, buffer_post_id, COALESCE(posted_at, scheduled_at) AS sent_at FROM posts WHERE status = 'posted' AND buffer_post_id IS NOT NULL").all<{ id: string; platform: string; buffer_post_id: string; sent_at: string }>()).results;
  // Photo posts: Facebook goes through Buffer only when no Page is connected directly; Pinterest never does.
  const photos = (await env.DB.prepare("SELECT id, platform, external_id, scheduled_at AS sent_at FROM social_posts WHERE status = 'posted' AND external_id IS NOT NULL AND deleted_at IS NULL AND platform IN ('instagram', 'tiktok', 'facebook')").all<{ id: string; platform: string; external_id: string; sent_at: string }>()).results.filter((p) => p.platform !== "facebook" || !facebookConnected(env));
  const known = new Set((await env.DB.prepare("SELECT kind, post_id FROM post_views").all<{ kind: string; post_id: string }>()).results.map((r) => `${r.kind}:${r.post_id}`));
  const eligible: Eligible[] = [];
  for (const [kind, list] of [["clip", clips.map((c) => ({ id: c.id, platform: c.platform, bufferId: c.buffer_post_id, sentAt: c.sent_at }))], ["photo", photos.map((p) => ({ id: p.id, platform: p.platform, bufferId: p.external_id, sentAt: p.sent_at }))]] as const) {
    for (const p of list) {
      const channelId = channelOf(p.platform);
      if (channelId && needsRead({ platform: p.platform, sentAt: p.sentAt, everRead: known.has(`${kind}:${p.id}`) }, now)) eligible.push({ kind, ...p, channelId });
    }
  }
  // An idle studio (nothing sent through Buffer and still readable) costs Buffer no request.
  if (!eligible.length) return null;

  const prev = await getSetting<ViewsStatus | null>(env.DB, VIEWS_STATUS_KEY, null);
  const save = async (s: Omit<ViewsStatus, "at">): Promise<ViewsStatus> => {
    const full = { at, ...s };
    await setSetting(env.DB, VIEWS_STATUS_KEY, full);
    return full;
  };
  const carry = { ok_at: prev?.ok_at ?? null, limits: prev?.limits ?? null, limits_at: prev?.limits_at ?? null };
  if (!opts.force && prev && now.getTime() - Date.parse(prev.at) < 12 * 3_600_000) return prev; // once a day is the plan
  // Posting comes first: with the budget thin (as Buffer last told us, within 3 days) skip today.
  if (!opts.force && budgetLow(prev?.limits) && prev?.limits_at && now.getTime() - Date.parse(prev.limits_at) < 3 * 86_400_000) {
    log.warn("post_views.low_budget");
    return save({ ...carry, ok: false, kind: "low_budget", posts: 0, pages: 0 });
  }
  const org = meta.organization_id;
  if (!org) return save({ ...carry, ok: false, kind: "not_ready", posts: 0, pages: 0 });

  const startDate = new Date(Math.min(...eligible.map((p) => Date.parse(p.sentAt))) - 86_400_000).toISOString();
  const client = await getBuffer(env, key);
  const r = await client.readSentPosts({ organizationId: org, channelIds: [...new Set(eligible.map((p) => p.channelId))], startDate, maxPages: MAX_PAGES, wanted: new Set(eligible.map((p) => p.bufferId)) });
  const limitsNow = r.limits.r24h !== null || r.limits.r30d !== null;
  const limits = limitsNow ? r.limits : carry.limits;
  const limits_at = limitsNow ? at : carry.limits_at;
  if (!r.ok) {
    log.warn("post_views.failed", { kind: r.kind });
    return save({ ...carry, limits, limits_at, ok: false, kind: r.kind, posts: 0, pages: 0 });
  }

  const byId = new Map(r.posts.map((p) => [p.id, p]));
  let stored = 0;
  for (const p of eligible) {
    const got = byId.get(p.bufferId);
    if (!got) {
      // Not in a COMPLETE list of sent posts: deleted in Buffer, or never sent. Never a zero; numbers we already hold stay.
      if (r.complete) await env.DB.prepare("INSERT INTO post_views (kind, post_id, buffer_post_id, platform, state, read_at) VALUES (?, ?, ?, ?, 'not_found', ?) ON CONFLICT (kind, post_id) DO UPDATE SET state = 'not_found', read_at = excluded.read_at WHERE post_views.state != 'numbers'").bind(p.kind, p.id, p.bufferId, p.platform, at).run();
      continue;
    }
    const n = interpretMetrics(got.metrics);
    if (n.state === "numbers") {
      // Newer known numbers replace; a number this read lacks keeps the last good one.
      await env.DB.prepare(
        `INSERT INTO post_views (kind, post_id, buffer_post_id, platform, state, views, views_basis, likes, comments, shares, saves, avg_watch_s, network_at, read_at)
         VALUES (?, ?, ?, ?, 'numbers', ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (kind, post_id) DO UPDATE SET state = 'numbers', buffer_post_id = excluded.buffer_post_id,
           views_basis = CASE WHEN excluded.views IS NOT NULL THEN excluded.views_basis ELSE post_views.views_basis END,
           views = COALESCE(excluded.views, post_views.views), likes = COALESCE(excluded.likes, post_views.likes),
           comments = COALESCE(excluded.comments, post_views.comments), shares = COALESCE(excluded.shares, post_views.shares),
           saves = COALESCE(excluded.saves, post_views.saves), avg_watch_s = COALESCE(excluded.avg_watch_s, post_views.avg_watch_s),
           network_at = excluded.network_at, read_at = excluded.read_at`,
      ).bind(p.kind, p.id, p.bufferId, p.platform, n.views, n.views_basis, n.likes, n.comments, n.shares, n.saves, n.avg_watch_s, got.metricsUpdatedAt, at).run();
      stored++;
    } else {
      // Buffer has nothing yet (or only zeros): says so, but never wipes numbers read before.
      await env.DB.prepare("INSERT INTO post_views (kind, post_id, buffer_post_id, platform, state, network_at, read_at) VALUES (?, ?, ?, ?, 'no_numbers_yet', ?, ?) ON CONFLICT (kind, post_id) DO UPDATE SET state = 'no_numbers_yet', network_at = excluded.network_at, read_at = excluded.read_at WHERE post_views.state != 'numbers'").bind(p.kind, p.id, p.bufferId, p.platform, got.metricsUpdatedAt, at).run();
    }
  }
  return save({ ok_at: at, limits, limits_at, ok: true, kind: null, posts: stored, pages: r.pages });
}

export interface SentPostView {
  kind: "clip" | "photo";
  id: string;
  platform: string;
  title: string;
  url: string | null;
  sent_at: string;
  /** unread: no daily read has seen it yet; numbers / no_numbers_yet / not_found as in post_views. */
  state: "numbers" | "no_numbers_yet" | "not_found" | "unread";
  views: number | null;
  views_basis: "views" | "impressions" | null;
  likes: number | null;
  comments: number | null;
  shares: number | null;
  saves: number | null;
  /** When WE last read these numbers (Buffer's own stamp is network_at). */
  read_at: string | null;
  network_at: string | null;
  /** Clicks on this post's /go link; null = the post has no link (never a fake 0). Photos have none. */
  clicks: number | null;
  /** Won deals whose deliverables name this clip on this platform. */
  deals_won: number;
}
export interface SentPostsView {
  posts: SentPostView[];
  /** The last daily read: ok or the reason it could not check; null = it has never run. */
  status: { ok: boolean; kind: ViewsFail | null; at: string; ok_at: string | null } | null;
}

/**
 * What the Stats screen shows for posts that went out through Buffer: clips and photo posts, newest
 * first, each with its numbers or the plain reason it has none. Never invents a number: a post nobody has
 * read yet is "unread", not 0.
 */
export async function sentPostsView(env: Env, now = new Date()): Promise<SentPostsView> {
  const since = new Date(now.getTime() - 100 * 86_400_000).toISOString();
  const until = new Date(now.getTime() - 3_600_000).toISOString();
  const cols = "pw.state AS pw_state, pw.views, pw.views_basis, pw.likes, pw.comments, pw.shares, pw.saves, pw.read_at, pw.network_at";
  type R = { clicks?: number | null; deals_won?: number; id: string; platform: string; title: string | null; url: string | null; sent_at: string; pw_state: string | null; views: number | null; views_basis: "views" | "impressions" | null; likes: number | null; comments: number | null; shares: number | null; saves: number | null; read_at: string | null; network_at: string | null };
  const clips = (
    await env.DB.prepare(
      // Posts the sign-in job already has numbers for are in Top clips, not repeated here.
      `SELECT p.id, p.platform, c.hook_text AS title, p.url, COALESCE(p.posted_at, p.scheduled_at) AS sent_at, ${cols},
              ${POST_CLICKS_SQL} AS clicks, ${POST_DEALS_WON_SQL} AS deals_won
         FROM posts p JOIN clips c ON c.id = p.clip_id LEFT JOIN post_views pw ON pw.kind = 'clip' AND pw.post_id = p.id
        WHERE p.status = 'posted' AND p.buffer_post_id IS NOT NULL AND COALESCE(p.posted_at, p.scheduled_at) BETWEEN ? AND ?
          AND NOT EXISTS (SELECT 1 FROM metrics m WHERE m.post_id = p.id)`,
    ).bind(since, until).all<R>()
  ).results.map((r) => ({ ...r, kind: "clip" as const }));
  const photos = (
    await env.DB.prepare(
      `SELECT sp.id, sp.platform, sp.caption AS title, sp.url, COALESCE(sp.posted_at, sp.scheduled_at) AS sent_at, ${cols}
         FROM social_posts sp LEFT JOIN post_views pw ON pw.kind = 'photo' AND pw.post_id = sp.id
        WHERE sp.status = 'posted' AND sp.external_id IS NOT NULL AND sp.deleted_at IS NULL AND sp.platform IN ('instagram', 'tiktok', 'facebook')
          AND COALESCE(sp.posted_at, sp.scheduled_at) BETWEEN ? AND ?`,
    ).bind(since, until).all<R>()
  ).results.filter((r) => r.platform !== "facebook" || !facebookConnected(env)).map((r) => ({ ...r, kind: "photo" as const }));
  const posts = [...clips, ...photos]
    .sort((a, b) => b.sent_at.localeCompare(a.sent_at))
    .slice(0, 40)
    .map((r): SentPostView => ({
      kind: r.kind,
      id: r.id,
      platform: r.platform,
      title: (r.title ?? "").trim().slice(0, 120),
      url: r.url,
      sent_at: r.sent_at,
      state: (r.pw_state as SentPostView["state"] | null) ?? "unread",
      views: r.views,
      views_basis: r.views_basis,
      likes: r.likes,
      comments: r.comments,
      shares: r.shares,
      saves: r.saves,
      read_at: r.read_at,
      network_at: r.network_at,
      clicks: r.kind === "clip" ? (r.clicks ?? null) : null,
      deals_won: r.kind === "clip" ? (r.deals_won ?? 0) : 0,
    }));
  const st = await getSetting<ViewsStatus | null>(env.DB, VIEWS_STATUS_KEY, null);
  return { posts, status: st ? { ok: st.ok, kind: st.kind, at: st.at, ok_at: st.ok_at } : null };
}
