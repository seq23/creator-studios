// Calendar + scheduling (section 10). The dashboard holds the whole calendar; the hourly
// Buffer sync (crons/buffer-sync.ts) hands Buffer only the next 7 days. Every rule that
// decides something lives in domain/slotting.ts and domain/sync.ts; this file gathers rows.
import { activeLaneRules } from "../lib/lanes";
import { heldSend, lookForHer, UNSURE_AGAIN, UNSURE_LOCK, unsureOnPlatform, unsureSend } from "../lib/unansweredCreate";
import { fitsLane, laneOfClipPost } from "@shared/lanes";
import { clipLabel, parseClipSearch } from "@shared/clipNumber";
import { POSTABLE_CLIP_SQL } from "../domain/sourceCheck";
import { reconcileClip } from "../lib/youtubeDirect";
import { Hono } from "hono";
import type { Env, Vars } from "../env";
import { requireUser } from "../lib/auth";
import { parseJson, recordEvent } from "../lib/db";
import { loadTaste, TASTE_EVENT } from "../domain/studioMemory";

import { fail, readJson } from "../lib/http";
import { log, safeError } from "../lib/log";
import { weekBounds, zonedToUtc, type PlannedPost, type SchedulableClip } from "../domain/slotting";
import { ACTIVE_STATUSES, capRefusal, fillWeek, localDate, moveToDate, openSlots, pickSlotTable, type ExistingPost, type SmartFill } from "../domain/sync";
import { inSeason, seasonOf } from "@shared/seasons";
import { upgradesFor } from "../lib/upgrades";
import { redoNow } from "../lib/redoNow";
import { cleanRedoParts } from "@shared/redoNow";
import { replaceWords, retag, type RetagMode } from "@shared/retag";
import { isFinalCaption } from "@shared/postText";
import { editCaption, movePost, photoConfig, retryPhoto, skipPost } from "../lib/photoPosts";
import { clipWeekLimits, postItem, postsList, readSummary } from "../lib/postsList";
import type { FillResult, FillState } from "@shared/posts";
import { readSettings } from "./settings";
import { ALREADY_OUT, getBuffer, takeBack, TAKE_BACK_REFUSED, type BufferClient } from "../services/buffer";
import { newId, nowIso } from "../lib/ids";
import { PLATFORMS, PLATFORM_LABEL, type Platform } from "@shared/constants";
import { channelCap } from "@shared/bufferPlan";
import type { ClipRow, PostRow } from "@shared/types";

/** How far one "More like this" / "Less like this" moves a kind up or down the week (scores are 0–1). */
export const TASTE_LEAN = 0.3;

export const posts = new Hono<{ Bindings: Env; Variables: Vars }>();
posts.use("*", requireUser);

/** How far ahead the cron keeps the calendar filled, and the most the button may ask for. */
export const PLAN_AHEAD_WEEKS = 4;
const MAX_PLAN_WEEKS = 12;

const ACTIVE_SQL = `(${ACTIVE_STATUSES.map((s) => `'${s}'`).join(",")})`;

export type PoolClip = Pick<ClipRow, "id" | "hook_text" | "cover_url" | "recipe" | "door" | "platforms" | "score"> & { clip_label: string };

/** "Oct 22 · Clip 5b" for a row carrying number, version and its dump's created_at (shared/clipNumber.ts). */
const labelOf = (env: Env, r: { number?: number | null; version?: number | null; dump_created_at?: string | null }) => clipLabel(r.dump_created_at ?? "", r.number ?? null, r.version ?? 1, env.AUDIENCE_TIMEZONE);
const NUM_COLS = "c.number, c.version, d.created_at AS dump_created_at";
type Num = { number: number | null; version: number | null; dump_created_at: string | null };

function coverUrl(token: string | null, coverKey: string | null): string | null {
  return token && coverKey ? `/media/${token}?cover=1` : null;
}

async function activePosts(env: Env): Promise<ExistingPost[]> {
  const { results } = await env.DB.prepare(`SELECT id, clip_id, platform, scheduled_at, status FROM posts WHERE status IN ${ACTIVE_SQL}`).all<ExistingPost>();
  return results;
}

async function slotTable(env: Env) {
  const brief = await env.DB.prepare("SELECT body FROM research_briefs WHERE status = 'approved' ORDER BY version DESC LIMIT 1").first<{ body: string }>();
  const body = parseJson<{ best_times?: unknown } | null>(brief?.body, null);
  return pickSlotTable(body?.best_times);
}

/**
 * Fill open slots from the approved pool, week by week. Idempotent: running it twice adds
 * nothing the second time. `respectHeld` (the cron) leaves alone clips she took off the
 * calendar herself; the "Fill the calendar" button (her own action) uses them again.
 */
export async function planAhead(env: Env, opts: { weeks?: number; startWeek?: number; respectHeld: boolean; actor?: string; kept?: Set<string>; client?: BufferClient }): Promise<{ added: number; perPlatform: Record<Platform, number>; slotsFrom: "brief" | "launch"; state: FillState; weeks: number }> {
  const s = await readSettings(env);
  const tz = s.audience_timezone;
  const { slots, source } = await slotTable(env);
  const { results: rows } = await env.DB.prepare(
    `SELECT c.id, c.asset_id, c.score, c.platforms, d.door, c.full_video, c.clip_type, c.hook_text, c.caption, c.pending_look, c.start_s, c.end_s,
       EXISTS (SELECT 1 FROM posts p WHERE p.clip_id = c.id AND p.status = 'unscheduled' AND (p.error IS NULL OR p.error NOT LIKE 'OUT_OF_SEASON%')) AS held
     FROM clips c JOIN dumps d ON d.id = c.dump_id
     WHERE ${POSTABLE_CLIP_SQL} AND c.campaign_id IS NULL`,
  ).all<{ id: string; asset_id: string; score: number; platforms: string; door: "new" | "recycle"; held: number; full_video: number; clip_type: string | null; hook_text: string | null; caption: string | null; pending_look: string | null; start_s: number; end_s: number }>();
  const { results: fullRows } = await env.DB.prepare("SELECT id FROM clips WHERE full_video = 1").all<{ id: string }>();
  const fullClipIds = new Set(fullRows.map((r) => r.id));
  const up = upgradesFor(env);
  const now = nowIso();
  // Smart fill: a planned post whose holiday window has passed comes off (OUT_OF_SEASON) before
  // the fill, so an evergreen clip takes its slot; it comes back inside next year's window.
  const seasonPulled = up.smartFill ? await pullOutOfSeason(env, tz, now, opts.kept, opts.client) : 0;
  const existing = await activePosts(env);
  const hasActive = new Set(existing.map((p) => p.clip_id));
  // Calendar control (switch bulkCalendar): what she took off stays off per clip and platform, for the
  // hourly run AND "Fill the calendar" (the doc: Fill must respect it like the hourly run). A Skip holds
  // only until its date; a clip sent back to redo is held until the new cut comes back.
  const heldOn = up.bulkCalendar ? await heldPlatforms(env, now) : null;
  const respectHeld = opts.respectHeld || !!heldOn;
  // The weekly mix leans on what she said (owner, 13 Nov 2026): kinds she tapped "More like this" on go
  // ahead of the rest, "Less like this" kinds behind them (TASTE_LEAN on the 0–1 score).
  const taste = await loadTaste(env);
  // Lanes (switch "lanes"): a clip goes only to lanes it fits (each lane's longest clip), and the
  // hourly run leaves out lanes she set not to post on their own; her own Fill the calendar fills them.
  const laneRules = await activeLaneRules(env);
  const laneOk = (r: { full_video: number; start_s: number; end_s: number }, p: Platform): boolean => {
    if (!laneRules) return true;
    const lane = laneOfClipPost({ platform: p, full_video: r.full_video, campaign_id: null });
    if (!lane) return true;
    const rules = laneRules[lane];
    return fitsLane(r.end_s - r.start_s, rules) && (rules.auto || !opts.respectHeld);
  };
  const lean = (kind: string | null) => (kind && taste.more.includes(`clip:${kind}`) ? TASTE_LEAN : kind && taste.less.includes(`clip:${kind}`) ? -TASTE_LEAN : 0);
  const clips: SchedulableClip[] = rows
    .filter((r) => (heldOn ? !r.pending_look : !(respectHeld && r.held && !hasActive.has(r.id))))
    .map((r) => ({
      id: r.id,
      asset_id: r.asset_id,
      score: r.score + lean(r.clip_type),
      door: r.door,
      full: !!r.full_video,
      kind: r.clip_type,
      platforms: (r.full_video ? ["youtube"] : parseJson<Platform[]>(r.platforms, [...PLATFORMS])).filter((p): p is Platform => PLATFORMS.includes(p as Platform) && !heldOn?.has(`${r.id}|${p}`) && laneOk(r, p as Platform)),
      ...(up.smartFill ? { season: seasonOf(`${r.hook_text ?? ""} ${r.caption ?? ""}`), hook: r.hook_text ?? "" } : {}),
    }))
    .filter((c) => c.platforms.length > 0);
  const smart: SmartFill | undefined = up.smartFill ? await smartInputs(env, s.recycle_cooldown_days, rows) : undefined;

  const caps = Object.fromEntries(PLATFORMS.map((p) => [p, channelCap(s.weekly_caps[p], s.buffer_plan, p)])) as Record<Platform, number>;
  const weeks = Math.max(1, Math.min(opts.weeks ?? PLAN_AHEAD_WEEKS, MAX_PLAN_WEEKS));
  const startWeek = Math.max(0, Math.min(opts.startWeek ?? 0, MAX_PLAN_WEEKS));
  const added: (PlannedPost & { id: string })[] = [];
  let open = 0; // posts the weeks looked at could still take once this fill is done
  for (let w = startWeek; w < startWeek + weeks; w++) {
    const { start, end } = weekBounds(new Date(), tz, w);
    const planned = fillWeek({ clips, existing: [...existing], weekStart: start, weekEnd: end, timeZone: tz, caps, slots, now, fullClipIds, smart });
    for (const p of planned) {
      const id = newId("pst");
      existing.push({ id, clip_id: p.clip_id, platform: p.platform, scheduled_at: p.scheduled_at, status: "planned" });
      added.push({ ...p, id });
    }
    open += openSlots({ existing, weekStart: start, weekEnd: end, timeZone: tz, caps, slots, now });
  }
  if (added.length) {
    await env.DB.batch(added.map((p) => env.DB.prepare("INSERT INTO posts (id, clip_id, platform, scheduled_at, status) VALUES (?, ?, ?, ?, 'planned')").bind(p.id, p.clip_id, p.platform, p.scheduled_at)));
    await recordEvent(env.DB, "posts.planned", null, { count: added.length, slots: source }, opts.actor ?? "system");
  }
  const perPlatform = Object.fromEntries(PLATFORMS.map((p) => [p, added.filter((a) => a.platform === p).length])) as Record<Platform, number>;
  log.info("posts.plan", { added: added.length, weeks, slots: source, season_pulled: seasonPulled });
  // Three true answers, never "full" when it is only out of approved clips (a clip posts once per
  // platform, and the weekly numbers are limits, not targets).
  const state: FillState = added.length ? "added" : open === 0 ? "all_planned" : "nothing_left";
  return { added: added.length, perPlatform, slotsFrom: source, state, weeks };
}

/** The days between two clips from one source video on a platform (the doc: about one per 14 days). */
export const SOURCE_GAP_DAYS = 14;
/** How far back a near-duplicate hook keeps a clip off a platform. */
export const DUP_HOOK_DAYS = 60;

/**
 * Clip and platform pairs she has held off the calendar (switch bulkCalendar). An unscheduled post
 * holds its pair unless it was sent back to redo or pulled for its season; a Skip holds until its date.
 */
export async function heldPlatforms(env: Env, now: string): Promise<Set<string>> {
  const { results } = await env.DB.prepare("SELECT clip_id, platform, error FROM posts WHERE status = 'unscheduled'").all<{ clip_id: string; platform: string; error: string | null }>();
  const held = new Set<string>();
  for (const r of results) {
    const e = r.error ?? "";
    if (e.startsWith("REDO:") || e.startsWith("OUT_OF_SEASON")) continue;
    if (e.startsWith("SKIPPED_UNTIL:") && e.slice("SKIPPED_UNTIL:".length) <= now) continue;
    held.add(`${r.clip_id}|${r.platform}`);
  }
  return held;
}

/** The posted-before record and source videos for smart fill: every clip with a post since the rest window. */
async function smartInputs(env: Env, cooldownDays: number, pool: { id: string; asset_id: string; hook_text: string | null }[]): Promise<SmartFill> {
  const since = new Date(Date.now() - Math.max(DUP_HOOK_DAYS, SOURCE_GAP_DAYS) * 86_400_000).toISOString();
  const { results } = await env.DB.prepare(
    "SELECT DISTINCT c.id, c.asset_id, c.hook_text FROM clips c JOIN posts p ON p.clip_id = c.id WHERE p.status <> 'unscheduled' AND p.scheduled_at >= ?",
  ).bind(since).all<{ id: string; asset_id: string; hook_text: string | null }>();
  const assetOf = new Map<string, string>();
  const hookOf = new Map<string, string>();
  for (const r of [...results, ...pool]) {
    assetOf.set(r.id, r.asset_id);
    if (r.hook_text) hookOf.set(r.id, r.hook_text);
  }
  return { restDays: Math.max(0, Number(cooldownDays) || 0), sourceGapDays: SOURCE_GAP_DAYS, dupDays: DUP_HOOK_DAYS, assetOf, hookOf };
}

/** Take planned posts off whose holiday window has passed by their date (smart fill). Never a posted one. */
async function pullOutOfSeason(env: Env, tz: string, now: string, kept?: Set<string>, client?: BufferClient): Promise<number> {
  const { results } = await env.DB.prepare(
    "SELECT p.id, p.scheduled_at, p.status, p.buffer_post_id, c.hook_text, c.caption FROM posts p JOIN clips c ON c.id = p.clip_id WHERE p.status IN ('planned','in_buffer') AND p.scheduled_at > ?",
  ).bind(now).all<{ id: string; scheduled_at: string; status: string; buffer_post_id: string | null; hook_text: string | null; caption: string | null }>();
  let pulled = 0;
  for (const r of results) {
    const season = seasonOf(`${r.hook_text ?? ""} ${r.caption ?? ""}`);
    if (!season || inSeason(season, localDate(r.scheduled_at, tz))) continue;
    if (r.status === "in_buffer" && (await pullFromBuffer(env, r, client))) {
      kept?.add(r.id);
      continue;
    }
    await env.DB.prepare("UPDATE posts SET status = 'unscheduled', buffer_post_id = NULL, error = ? WHERE id = ? AND buffer_post_id IS ?").bind(`OUT_OF_SEASON: ${season}`, r.id, r.buffer_post_id).run();
    await recordEvent(env.DB, "post.out_of_season", r.id, { season }, "system");
    pulled++;
  }
  return pulled;
}

/** Count active posts on a platform in the local week of `iso`, leaving out the given posts. */
async function countInWeek(env: Env, platform: Platform, iso: string, excludeIds: string[]): Promise<number> {
  const s = await readSettings(env);
  const { start, end } = weekBounds(new Date(iso), s.audience_timezone);
  const rows = (await activePosts(env)).filter((p) => p.platform === platform && p.scheduled_at >= start && p.scheduled_at < end && !excludeIds.includes(p.id));
  return rows.length;
}

async function capFor(env: Env, platform: Platform): Promise<number> {
  const s = await readSettings(env);
  return channelCap(s.weekly_caps[platform], s.buffer_plan, platform);
}

/** Pull a post back out of Buffer (move, unschedule, swap). Null = it is out. Anything else is why
 * not: the caller changes nothing about that post, so it keeps its Buffer id and is never sent twice. */
async function pullFromBuffer(env: Env, post: { buffer_post_id: string | null; scheduled_at: string }, client?: BufferClient): Promise<{ status: 409 | 502; error: string } | null> {
  if (!post.buffer_post_id) return null;
  const taken = await takeBack(client ?? (await getBuffer(env)), post.buffer_post_id, post.scheduled_at);
  if (taken === "out") return null;
  if (taken === "sent") return { status: 409, error: ALREADY_OUT };
  log.warn("posts.buffer_delete_failed");
  return { status: 502, error: TAKE_BACK_REFUSED };
}

// ---------------------------------------------------------------- reads

posts.get("/", async (c) => {
  const from = c.req.query("from");
  const to = c.req.query("to");
  if (!from || !to || Number.isNaN(Date.parse(from)) || Number.isNaN(Date.parse(to)) || to <= from) return fail(c, 400, "Pick a week or a month to show.");
  if (Date.parse(to) - Date.parse(from) > 62 * 86400_000) return fail(c, 400, "Show at most two months at a time.");
  const { results } = await c.env.DB.prepare(
    `SELECT p.id, p.clip_id, p.platform, p.scheduled_at, p.status, p.url, p.error,
       c.hook_text, c.recipe, c.media_token, c.cover_r2_key, d.door, ${NUM_COLS}
     FROM posts p JOIN clips c ON c.id = p.clip_id JOIN dumps d ON d.id = c.dump_id
     WHERE p.scheduled_at >= ? AND p.scheduled_at < ? AND p.status != 'unscheduled'
     ORDER BY p.scheduled_at, p.platform`,
  )
    .bind(new Date(from).toISOString(), new Date(to).toISOString())
    .all<Omit<PostRow, "cover_url"> & { media_token: string | null; cover_r2_key: string | null } & Num>();
  const out: PostRow[] = results.map(({ media_token, cover_r2_key, number, version, dump_created_at, ...r }) => ({ ...r, cover_url: coverUrl(media_token, cover_r2_key), clip_label: labelOf(c.env, { number, version, dump_created_at }) }));
  return c.json(out);
});

/** The one Posts list: every upcoming post of every kind, what cannot go out yet, the limits in words. */
posts.get("/upcoming", async (c) => c.json(await postsList(c.env)));

/** The one set of numbers (Home, the Calendar and Settings read the same function). */
posts.get("/summary", async (c) => c.json({ summary: await readSummary(c.env), limits: await clipWeekLimits(c.env) }));

/** One post, any kind, as the sheet shows it. */
posts.get("/item/:id", async (c) => {
  const item = await postItem(c.env, c.req.param("id"));
  if (!item) return fail(c, 404, "That post is gone. Go back to Posts and look again.");
  return c.json(item);
});

const NOT_HELD = "This post is not waiting on Buffer any more. Refresh the page.";

/** A post held because Buffer never answered: what Buffer has at its time, for her to judge. */
posts.get("/item/:id/buffer", async (c) => {
  const row = await heldSend(c.env.DB, c.req.param("id"));
  if (!row) return fail(c, 409, NOT_HELD);
  return c.json(await lookForHer(c.env, await getBuffer(c.env), row.mark));
});

/** Her word that what Buffer has is not this post. Buffer is read again first: the post is let go
 * only when there is no copy with our words there and no look-alike she has not been shown. */
posts.post("/item/:id/not-mine", async (c) => {
  const id = c.req.param("id");
  const body = await readJson<{ seen?: unknown }>(c);
  const seen: unknown[] = Array.isArray(body?.seen) ? body.seen : [];
  const row = await heldSend(c.env.DB, id);
  if (!row) return fail(c, 409, NOT_HELD);
  const look = await lookForHer(c.env, await getBuffer(c.env), row.mark);
  if (look.result === "unreadable") return fail(c, 502, "Buffer could not be read, so nothing changed. Try again in a few minutes.");
  if (look.result === "ours") return fail(c, 409, "Buffer has this post with your words, so it is not sent again.");
  if (look.result === "other" && look.posts.some((p) => !seen.includes(p.id))) return fail(c, 409, "Buffer shows a post you have not seen yet. Look again first.");
  const done =
    row.source === "clip"
      ? await c.env.DB.prepare("UPDATE posts SET create_unanswered = NULL, error = NULL WHERE id = ? AND create_unanswered = ?").bind(id, row.mark).run()
      : await c.env.DB.prepare("UPDATE social_posts SET create_unanswered = NULL WHERE id = ? AND create_unanswered = ? AND status = 'failed'").bind(id, row.mark).run();
  if (!done.meta.changes) return fail(c, 409, NOT_HELD);
  if (row.source === "photo") await retryPhoto(c.env, id);
  await recordEvent(c.env.DB, "post.not_mine", id, { looked_at: look.result === "other" ? look.posts.map((p) => p.id) : [] }, c.get("user").email);
  // What happens to it now, in words that stay true with posting paused, Buffer full or photo posts off.
  const said =
    row.source === "clip"
      ? "Done. It goes out on its own once posting is on and Buffer has room."
      : photoConfig(c.env).on
        ? "Planned again. Its new time is on this screen."
        : "Done. It is in Review, waiting for your OK.";
  return c.json({ ok: true, said });
});

/**
 * "More like this" / "Less like this" on any post (owner, 13 Nov 2026). Saved as a tap on the kind of
 * post (a reel's clip type, or a photo post's kind); the studio memory reads the latest tap per kind
 * and the next batch makes more of it, or uses it only to fill (worker/domain/studioMemory.ts tasteFrom).
 */
posts.post("/item/:id/taste", async (c) => {
  const body = (await c.req.json().catch(() => ({}))) as { more?: unknown };
  if (typeof body.more !== "boolean") return fail(c, 400, "Pick More like this or Less like this.");
  const item = await postItem(c.env, c.req.param("id"));
  if (!item) return fail(c, 404, "That post is gone. Go back to Posts and look again.");
  let kind: string | null = null;
  if (item.source === "clip") {
    const r = await c.env.DB.prepare("SELECT clip_type FROM clips WHERE id = ?").bind(item.ref_id).first<{ clip_type: string | null }>();
    kind = r?.clip_type ? `clip:${r.clip_type}` : null;
  } else {
    const r = await c.env.DB.prepare("SELECT item_kind FROM social_posts WHERE id = ?").bind(item.id).first<{ item_kind: string }>();
    kind = r ? `photo:${r.item_kind}` : null;
  }
  if (!kind) return fail(c, 409, "This post is an older kind the studio cannot learn from. Try another post.");
  await recordEvent(c.env.DB, TASTE_EVENT, item.id, { kind, more: body.more }, "owner");
  return c.json({ ok: true, kind, more: body.more });
});

/** Posts per page in Calendar → History (day 358). */
export const HISTORY_PAGE = 20;

/**
 * Calendar → History (day 358): everything that already happened, newest first, a page at a time:
 * posted (with its link), failed (Retry / Let go) and taken off. Filter by what happened and by
 * platform, search the hook. `counts` are true totals, so "21 failed" is never a guess.
 */
posts.get("/history", async (c) => {
  const status = c.req.query("status") ?? "all";
  const platform = c.req.query("platform") ?? "";
  const q = (c.req.query("q") ?? "").trim().slice(0, 80);
  const limit = Math.min(50, Math.max(1, Number(c.req.query("limit") ?? HISTORY_PAGE) || HISTORY_PAGE));
  const offset = Math.max(0, Number(c.req.query("offset") ?? 0) || 0);
  const now = new Date().toISOString();
  const where = ["(p.status IN ('posted','failed') OR (p.status = 'unscheduled' AND p.scheduled_at < ?))"];
  const binds: unknown[] = [now];
  if (["posted", "failed", "unscheduled"].includes(status)) {
    where.push("p.status = ?");
    binds.push(status);
  }
  if ((PLATFORMS as readonly string[]).includes(platform)) {
    where.push("p.platform = ?");
    binds.push(platform);
  }
  const num = q ? parseClipSearch(q) : null;
  if (num) {
    where.push(num.version ? "(c.number = ? AND c.version = ?)" : "c.number = ?");
    binds.push(num.n, ...(num.version ? [num.version] : []));
  } else if (q) {
    where.push("c.hook_text LIKE ?");
    binds.push(`%${q}%`);
  }
  const w = where.join(" AND ");
  const { results } = await c.env.DB.prepare(
    `SELECT p.id, p.clip_id, p.platform, p.scheduled_at, p.status, p.url, p.error, p.posted_at, c.hook_text, c.recipe, c.media_token, c.cover_r2_key, c.file_deleted_at, d.door, ${NUM_COLS}
     FROM posts p JOIN clips c ON c.id = p.clip_id JOIN dumps d ON d.id = c.dump_id WHERE ${w} ORDER BY p.scheduled_at DESC LIMIT ? OFFSET ?`,
  )
    .bind(...binds, limit, offset)
    .all<Omit<PostRow, "cover_url"> & { media_token: string | null; cover_r2_key: string | null; file_deleted_at: string | null; posted_at: string | null } & Num>();
  const total = (await c.env.DB.prepare(`SELECT COUNT(*) AS n FROM posts p JOIN clips c ON c.id = p.clip_id JOIN dumps d ON d.id = c.dump_id WHERE ${w}`).bind(...binds).first<{ n: number }>())?.n ?? 0;
  const counts = await c.env.DB.prepare(
    "SELECT SUM(CASE WHEN status = 'posted' THEN 1 ELSE 0 END) AS posted, SUM(CASE WHEN status = 'failed' THEN 1 ELSE 0 END) AS failed, SUM(CASE WHEN status = 'unscheduled' AND scheduled_at < ? THEN 1 ELSE 0 END) AS unscheduled FROM posts",
  )
    .bind(now)
    .first<{ posted: number | null; failed: number | null; unscheduled: number | null }>();
  return c.json({
    items: results.map(({ media_token, cover_r2_key, file_deleted_at, number, version, dump_created_at, ...r }) => ({ ...r, clip_label: labelOf(c.env, { number, version, dump_created_at }), cover_url: media_token ? coverUrl(media_token, cover_r2_key) : cover_r2_key ? `/api/clips/${r.clip_id}/cover` : null, file_cleared: !!file_deleted_at })),
    total,
    limit,
    offset,
    counts: { posted: counts?.posted ?? 0, failed: counts?.failed ?? 0, unscheduled: counts?.unscheduled ?? 0 },
  });
});

/** Approved clips that are not on the calendar (the "Approved, not scheduled" column). */
posts.get("/pool", async (c) => {
  const { results } = await c.env.DB.prepare(
    `SELECT c.id, c.hook_text, c.recipe, c.platforms, c.score, c.media_token, c.cover_r2_key, d.door, ${NUM_COLS}
     FROM clips c JOIN dumps d ON d.id = c.dump_id
     WHERE ${POSTABLE_CLIP_SQL} AND NOT EXISTS (SELECT 1 FROM posts p WHERE p.clip_id = c.id AND p.status IN ${ACTIVE_SQL})
     ORDER BY c.score DESC LIMIT 500`,
  ).all<{ id: string; hook_text: string; recipe: ClipRow["recipe"]; platforms: string; score: number; media_token: string | null; cover_r2_key: string | null; door: "new" | "recycle" } & Num>();
  const out: PoolClip[] = results.map((r) => ({ id: r.id, hook_text: r.hook_text, recipe: r.recipe, door: r.door, score: r.score, platforms: parseJson<Platform[]>(r.platforms, [...PLATFORMS]), cover_url: coverUrl(r.media_token, r.cover_r2_key), clip_label: labelOf(c.env, r) }));
  return c.json(out);
});

// ---------------------------------------------------------------- planning

/** "Fill the calendar": plan the next weeks now instead of waiting for the hourly run. */
posts.post("/plan", async (c) => {
  const body = (await readJson<{ weeks?: number; start_week?: number }>(c)) ?? {};
  const weeks = Number(body.weeks ?? PLAN_AHEAD_WEEKS);
  const startWeek = Number(body.start_week ?? 0);
  if (!Number.isInteger(weeks) || weeks < 1 || weeks > MAX_PLAN_WEEKS) return fail(c, 400, `Plan 1 to ${MAX_PLAN_WEEKS} weeks at a time.`);
  if (!Number.isInteger(startWeek) || startWeek < 0 || startWeek > MAX_PLAN_WEEKS) return fail(c, 400, "That week is too far ahead.");
  const approved = (await c.env.DB.prepare("SELECT COUNT(*) AS n FROM clips WHERE status = 'approved'").first<{ n: number }>())?.n ?? 0;
  if (!approved) return fail(c, 409, "There are no approved clips yet. Approve some in Review first.", "review-and-approve-clips");
  const r = await planAhead(c.env, { weeks, startWeek, respectHeld: false, actor: c.get("user").email });
  const out: FillResult & typeof r = { ...r, summary: await readSummary(c.env) };
  return c.json(out);
});

/** Put one approved clip from the pool onto a day (drag from the pool, or "Add to…" on phone). */
posts.post("/", async (c) => {
  const body = await readJson<{ clip_id?: string; platform?: Platform; scheduled_at?: string }>(c);
  if (!body?.clip_id || !body.platform || !PLATFORMS.includes(body.platform) || !body.scheduled_at || Number.isNaN(Date.parse(body.scheduled_at))) return fail(c, 400, "Pick a clip, a platform and a time.");
  const at = new Date(body.scheduled_at).toISOString();
  if (at <= nowIso()) return fail(c, 422, "That time has already passed. Pick a later one.");
  const clip = await c.env.DB.prepare("SELECT c.status, c.platforms, c.campaign_id, a.source_owner, a.source_note FROM clips c LEFT JOIN assets a ON a.id = c.asset_id WHERE c.id = ?").bind(body.clip_id).first<{ status: string; platforms: string; campaign_id: string | null; source_owner: string | null; source_note: string | null }>();
  if (!clip) return fail(c, 404, "That clip is gone.");
  // Campaign clips go out from Clipping only (today's room and the campaign's rules are counted there).
  if (clip.campaign_id) return c.json({ error: "This is a clipping campaign's clip. It posts from Clipping, never from the Calendar.", stop: "CAMPAIGN_CLIP_ELSEWHERE" }, 409);
  if (clip.status !== "approved") return fail(c, 409, "Only approved clips can go on the calendar. Approve it in Review first.", "review-and-approve-clips");
  if (clip.source_owner === "other") return fail(c, 409, clip.source_note ?? "Looks like someone else's video. Tap This is my video on its dump if it is yours.", "someone-elses-video");
  if (!parseJson<Platform[]>(clip.platforms, [...PLATFORMS]).includes(body.platform)) return fail(c, 422, `This clip is not set to go to ${PLATFORM_LABEL[body.platform]}. Tick it in Review to allow it.`, "edit-a-caption");
  const dup = await c.env.DB.prepare(`SELECT id FROM posts WHERE clip_id = ? AND platform = ? AND status IN ${ACTIVE_SQL}`).bind(body.clip_id, body.platform).first();
  if (!dup && (await unsureOnPlatform(c.env.DB, body.clip_id, body.platform))) return fail(c, 409, UNSURE_AGAIN);
  if (dup) return fail(c, 409, `This clip is already on the calendar for ${PLATFORM_LABEL[body.platform]}.`, "move-or-remove-a-post");
  const refusal = capRefusal(PLATFORM_LABEL[body.platform], await countInWeek(c.env, body.platform, at, []), await capFor(c.env, body.platform));
  if (refusal) return fail(c, 409, refusal, "change-posts-per-week");
  const id = newId("pst");
  await c.env.DB.prepare("INSERT INTO posts (id, clip_id, platform, scheduled_at, status) VALUES (?, ?, ?, ?, 'planned')").bind(id, body.clip_id, body.platform, at).run();
  await recordEvent(c.env.DB, "post.placed", id, { platform: body.platform }, c.get("user").email);
  // A full video already on her channel (taken off earlier) gets its new time on YouTube at once.
  await followYouTube(c.env, [body.clip_id]);
  return c.json({ ok: true, id });
});

posts.post("/swap", async (c) => {
  const body = await readJson<{ a?: string; b?: string }>(c);
  if (!body?.a || !body.b || body.a === body.b) return fail(c, 400, "Pick two different posts to swap.");
  const rows = await Promise.all([body.a, body.b].map((id) => c.env.DB.prepare("SELECT id, clip_id, platform, scheduled_at, status, buffer_post_id FROM posts WHERE id = ?").bind(id).first<ExistingPost & { buffer_post_id: string | null }>()));
  const [a, b] = rows;
  if (!a || !b) return fail(c, 404, "One of those posts is gone. Refresh the calendar.");
  for (const p of [a, b]) {
    if (p.status === "posted") return fail(c, 409, "A post that already went out cannot be swapped.");
    if (p.status === "unscheduled") return fail(c, 409, "That post was taken off the calendar. Refresh the calendar.");
  }
  if (a.scheduled_at <= nowIso() || b.scheduled_at <= nowIso()) return fail(c, 422, "One of those times has already passed. Pick later posts.");
  // Same platform: counts cannot change. Different platforms: each lands in the other's week.
  if (a.platform !== b.platform) {
    for (const [moving, target] of [
      [a, b],
      [b, a],
    ] as const) {
      const refusal = capRefusal(PLATFORM_LABEL[moving.platform], await countInWeek(c.env, moving.platform, target.scheduled_at, [a.id, b.id]), await capFor(c.env, moving.platform));
      if (refusal) return fail(c, 409, refusal, "change-posts-per-week");
    }
  }
  const noA = await pullFromBuffer(c.env, a);
  if (noA) return fail(c, noA.status, noA.error, "move-or-remove-a-post");
  const noB = await pullFromBuffer(c.env, b);
  if (noB) {
    // The first one is already out of Buffer: it waits on its own time, and the next run sends it once.
    if (a.buffer_post_id) await c.env.DB.prepare("UPDATE posts SET status = 'planned', buffer_post_id = NULL WHERE id = ? AND buffer_post_id IS ?").bind(a.id, a.buffer_post_id).run();
    return fail(c, noB.status, noB.error, "move-or-remove-a-post");
  }
  const swapped = await c.env.DB.batch([
    c.env.DB.prepare("UPDATE posts SET scheduled_at = ?, status = 'planned', buffer_post_id = NULL, error = NULL, retries = 0 WHERE id = ? AND buffer_post_id IS ?").bind(b.scheduled_at, a.id, a.buffer_post_id),
    c.env.DB.prepare("UPDATE posts SET scheduled_at = ?, status = 'planned', buffer_post_id = NULL, error = NULL, retries = 0 WHERE id = ? AND buffer_post_id IS ?").bind(a.scheduled_at, b.id, b.buffer_post_id),
  ]);
  if (swapped.some((r) => !r.meta.changes)) return fail(c, 409, POST_CHANGED, "move-or-remove-a-post");
  await recordEvent(c.env.DB, "posts.swapped", a.id, { other: b.id }, c.get("user").email);
  await followYouTube(c.env, [a.clip_id, b.clip_id]);
  return c.json({ ok: true });
});

/** Move a post: a new time, or a new day keeping its time of day. Failed posts move back to planned. */
posts.patch("/:id", async (c) => {
  const id = c.req.param("id");
  const body = await readJson<{ scheduled_at?: string; date?: string }>(c);
  const post = await c.env.DB.prepare("SELECT id, clip_id, platform, scheduled_at, status, buffer_post_id FROM posts WHERE id = ?").bind(id).first<ExistingPost & { buffer_post_id: string | null }>();
  if (!post) return fail(c, 404, "That post is gone. Refresh the calendar.");
  if (post.status === "posted") return fail(c, 409, "This one already went out, so it cannot move.");
  if (post.status === "unscheduled") return fail(c, 409, "That post was taken off the calendar. Refresh the calendar.");
  const s = await readSettings(c.env);
  let at: string | null = null;
  if (body?.date) at = moveToDate(post.scheduled_at, body.date, s.audience_timezone, zonedToUtc);
  else if (body?.scheduled_at && !Number.isNaN(Date.parse(body.scheduled_at))) at = new Date(body.scheduled_at).toISOString();
  if (!at) return fail(c, 400, "Pick a day to move it to.");
  if (at <= nowIso()) return fail(c, 422, "That time has already passed. Pick a later day.");
  const refusal = capRefusal(PLATFORM_LABEL[post.platform], await countInWeek(c.env, post.platform, at, [post.id]), await capFor(c.env, post.platform));
  if (refusal) return fail(c, 409, refusal, "change-posts-per-week");
  const no = await pullFromBuffer(c.env, post);
  if (no) return fail(c, no.status, no.error, "move-or-remove-a-post");
  const moved = await c.env.DB.prepare("UPDATE posts SET scheduled_at = ?, status = 'planned', buffer_post_id = NULL, error = NULL, retries = 0 WHERE id = ? AND buffer_post_id IS ?").bind(at, id, post.buffer_post_id).run();
  if (!moved.meta.changes) return fail(c, 409, POST_CHANGED, "move-or-remove-a-post");
  await recordEvent(c.env.DB, "post.moved", id, { platform: post.platform }, c.get("user").email);
  await followYouTube(c.env, [post.clip_id]);
  return c.json({ ok: true, scheduled_at: at });
});

/** Take a post off the calendar: the clip goes back to the approved pool (and out of Buffer). */
posts.post("/:id/unschedule", async (c) => {
  const id = c.req.param("id");
  const post = await c.env.DB.prepare("SELECT status, scheduled_at, buffer_post_id, platform, clip_id FROM posts WHERE id = ?").bind(id).first<{ status: string; scheduled_at: string; buffer_post_id: string | null; platform: Platform; clip_id: string }>();
  if (!post) return fail(c, 404, "That post is gone. Refresh the calendar.");
  if (post.status === "posted") return fail(c, 409, "This one already went out, so it cannot be taken off.");
  if (post.status === "unscheduled") return c.json({ ok: true });
  const no = await pullFromBuffer(c.env, post);
  if (no) return fail(c, no.status, no.error, "move-or-remove-a-post");
  const off = await c.env.DB.prepare("UPDATE posts SET status = 'unscheduled', buffer_post_id = NULL WHERE id = ? AND buffer_post_id IS ?").bind(id, post.buffer_post_id).run();
  if (!off.meta.changes) return fail(c, 409, POST_CHANGED, "move-or-remove-a-post");
  await recordEvent(c.env.DB, "post.unscheduled", id, { platform: post.platform }, c.get("user").email);
  await followYouTube(c.env, [post.clip_id]);
  return c.json({ ok: true });
});

// ---------------------------------------------------------------- calendar control (bulk)

/** A tap's write found a different Buffer copy on the row than the one it took back. */
const POST_CHANGED = "This post just changed. Refresh the calendar and try again.";

/** The most posts one bulk action takes (a month of three platforms with room to spare). */
export const MAX_BULK_POSTS = 200;
/** How long a Skip keeps a clip off that platform before the calendar may use it again. */
export const SKIP_DAYS = 7;
export const BULK_ACTIONS = ["take_off", "skip", "move", "edit_words", "hashtags", "redo"] as const;
export type BulkAction = (typeof BULK_ACTIONS)[number];

type BulkPost = { id: string; clip_id: string; platform: Platform; scheduled_at: string; status: string; buffer_post_id: string | null };

/**
 * Select several posts on the Calendar and act on all of them at once (switch bulkCalendar): take off,
 * skip, move by days, find and replace words, change hashtags, or send back to redo with notes. Reels
 * (`pst_`) and photo posts (`spo_`) together. A post that cannot take the action is left as it is and
 * named in `skipped` with the reason; the rest go ahead. What is taken off stays off: the hourly run and
 * "Fill the calendar" both leave it alone (heldPlatforms).
 */
posts.post("/bulk", async (c) => {
  if (!upgradesFor(c.env).bulkCalendar) return fail(c, 422, "Selecting several posts at once is not on for this studio yet.", "move-or-remove-a-post");
  const body = await readJson<{ ids?: unknown; action?: string; days?: unknown; find?: unknown; replace?: unknown; tags?: unknown; mode?: string; notes?: unknown }>(c);
  const ids = Array.isArray(body?.ids) ? [...new Set(body!.ids.filter((x): x is string => typeof x === "string"))] : [];
  const action = body?.action as BulkAction;
  if (!ids.length) return fail(c, 400, "Select at least one post.", "move-or-remove-a-post");
  if (ids.length > MAX_BULK_POSTS) return fail(c, 413, `That's more than ${MAX_BULK_POSTS} posts at once. Select fewer and try again.`, "move-or-remove-a-post");
  if (!BULK_ACTIONS.includes(action)) return fail(c, 400, "Pick what to do with the selected posts.", "move-or-remove-a-post");
  const actor = c.get("user").email;
  const env = c.env;
  const now = nowIso();
  const DAY = 86_400_000;

  const days = Number(body?.days);
  if (action === "move" && (!Number.isInteger(days) || days === 0 || Math.abs(days) > 60)) return fail(c, 400, "Move them by 1 to 60 days, earlier or later.", "move-or-remove-a-post");
  const find = String(body?.find ?? "");
  const replace = String(body?.replace ?? "").slice(0, 200);
  if (action === "edit_words" && (!find.trim() || find.length > 200)) return fail(c, 400, "Type the words to find.", "edit-a-caption");
  const tags = Array.isArray(body?.tags) ? body!.tags.map(String) : String(body?.tags ?? "").split(/[\s,]+/).filter(Boolean);
  const mode = (["replace", "add", "remove"].includes(String(body?.mode)) ? body!.mode : "replace") as RetagMode;
  if (action === "hashtags" && mode !== "replace" && !tags.length) return fail(c, 400, "Type the hashtags.", "edit-a-caption");
  const notes = String(body?.notes ?? "").replace(/\s+/g, " ").trim().slice(0, 1000);
  if (action === "redo" && !notes) return fail(c, 400, "Say what to change, so the new version is better.", "review-and-approve-clips");

  const reelIds = ids.filter((i) => !i.startsWith("spo_"));
  const photoIds = ids.filter((i) => i.startsWith("spo_"));
  const reels: BulkPost[] = [];
  for (let i = 0; i < reelIds.length; i += 50) {
    const part = reelIds.slice(i, i + 50);
    const { results } = await env.DB.prepare(`SELECT id, clip_id, platform, scheduled_at, status, buffer_post_id FROM posts WHERE id IN (${part.map(() => "?").join(",")})`).bind(...part).all<BulkPost>();
    reels.push(...results);
  }
  const skipped: { id: string; reason: string }[] = [];
  for (const id of reelIds) if (!reels.some((r) => r.id === id)) skipped.push({ id, reason: "That post is gone." });
  const live = reels.filter((r) => {
    if (r.status === "posted") skipped.push({ id: r.id, reason: "It already went out." });
    else if (r.status === "unscheduled" && action !== "edit_words" && action !== "hashtags") skipped.push({ id: r.id, reason: "It is already off the calendar." });
    else return true;
    return false;
  });
  let done = 0;
  const touchedClips = new Set<string>();
  const refusedClips = new Map<string, string>(); // a post of theirs could not be taken out of Buffer: why

  if (action === "take_off" || action === "skip" || action === "redo") {
    const error = action === "skip" ? `SKIPPED_UNTIL:${new Date(Date.now() + SKIP_DAYS * DAY).toISOString()}` : action === "redo" ? "REDO: sent back with notes" : null;
    for (const r of live) {
      const no = await pullFromBuffer(env, r);
      if (no) {
        skipped.push({ id: r.id, reason: action === "redo" ? `${no.error} Its clip was not made again.` : no.error });
        refusedClips.set(r.clip_id, no.error);
        continue;
      }
      const off = await env.DB.prepare("UPDATE posts SET status = 'unscheduled', buffer_post_id = NULL, error = ? WHERE id = ? AND buffer_post_id IS ?").bind(error, r.id, r.buffer_post_id).run();
      if (!off.meta.changes) { skipped.push({ id: r.id, reason: POST_CHANGED }); refusedClips.set(r.clip_id, POST_CHANGED); continue; }
      touchedClips.add(r.clip_id);
      done++;
    }
    if (action !== "redo") for (const id of photoIds) (await skipPost(env, id, actor)) ? done++ : skipped.push({ id, reason: "It already went out or was skipped." });
    else for (const id of photoIds) skipped.push({ id, reason: "Photo posts are not made again here. Edit its words instead." });
    if (action === "redo") {
      // Each clip is cut again once, steered by her notes (the same as "Try another version" with notes).
      const { clips } = await import("./clips");
      for (const clipId of touchedClips) {
        if (refusedClips.has(clipId)) continue;
        const res = await clips.request(`/${clipId}/another`, { method: "POST", headers: { cookie: c.req.header("cookie") ?? "", "content-type": "application/json" }, body: JSON.stringify({ notes }) }, env, c.executionCtx);
        if (!res.ok) skipped.push({ id: clipId, reason: "That clip could not be made again right now. It stays off the calendar; try Try another version on it in Review." });
      }
    }
  } else if (action === "move") {
    for (const r of live) {
      const at = new Date(Date.parse(r.scheduled_at) + days * DAY).toISOString();
      if (at <= now) { skipped.push({ id: r.id, reason: "That day has already passed." }); continue; }
      const refusal = capRefusal(PLATFORM_LABEL[r.platform], await countInWeek(env, r.platform, at, [r.id]), await capFor(env, r.platform));
      if (refusal) { skipped.push({ id: r.id, reason: refusal }); continue; }
      const no = await pullFromBuffer(env, r);
      if (no) { skipped.push({ id: r.id, reason: no.error }); continue; }
      const moved = await env.DB.prepare("UPDATE posts SET scheduled_at = ?, status = 'planned', buffer_post_id = NULL, error = NULL, retries = 0 WHERE id = ? AND buffer_post_id IS ?").bind(at, r.id, r.buffer_post_id).run();
      if (!moved.meta.changes) { skipped.push({ id: r.id, reason: POST_CHANGED }); continue; }
      touchedClips.add(r.clip_id);
      done++;
    }
    const tz = (await readSettings(env)).audience_timezone;
    for (const id of photoIds) {
      const p = await env.DB.prepare("SELECT scheduled_at FROM social_posts WHERE id = ?").bind(id).first<{ scheduled_at: string }>();
      const moved = p ? await movePost(env, id, localDate(new Date(Date.parse(p.scheduled_at) + days * DAY).toISOString(), tz)) : { ok: false, error: "That post is gone." };
      moved.ok ? done++ : skipped.push({ id, reason: moved.error ?? "It could not move." });
    }
  } else {
    // Words and hashtags live on the clip, so every post of a changed clip that sits in Buffer is
    // pulled back to planned and loaded again with the new words on the next hourly run.
    const clipIds = [...new Set(live.map((r) => r.clip_id))];
    for (const clipId of clipIds) {
      const clip = await env.DB.prepare("SELECT caption, hashtags, hook_text, clip_type FROM clips WHERE id = ?").bind(clipId).first<{ caption: string | null; hashtags: string | null; hook_text: string | null; clip_type: string | null }>();
      if (!clip) continue;
      let caption = clip.caption ?? "";
      let hashtags = clip.hashtags ?? "";
      let hook = clip.hook_text ?? "";
      if (action === "edit_words") {
        caption = replaceWords(caption, find, replace);
        hook = replaceWords(hook, find, replace);
      } else if ((clip.clip_type && clip.clip_type !== "imported") || isFinalCaption(caption)) caption = retag(caption, tags, mode);
      else hashtags = retag(hashtags, tags, mode);
      if (caption === (clip.caption ?? "") && hashtags === (clip.hashtags ?? "") && hook === (clip.hook_text ?? "")) continue;
      if (await unsureSend(env.DB, clipId)) { refusedClips.set(clipId, UNSURE_LOCK); continue; }
      const { results: loaded } = await env.DB.prepare("SELECT id, scheduled_at, buffer_post_id FROM posts WHERE clip_id = ? AND status = 'in_buffer'").bind(clipId).all<{ id: string; scheduled_at: string; buffer_post_id: string | null }>();
      for (const l of loaded) {
        const no = await pullFromBuffer(env, l);
        if (no) { refusedClips.set(clipId, no.error); continue; }
        const back = await env.DB.prepare("UPDATE posts SET status = 'planned', buffer_post_id = NULL WHERE id = ? AND buffer_post_id IS ?").bind(l.id, l.buffer_post_id).run();
        if (!back.meta.changes) refusedClips.set(clipId, POST_CHANGED);
      }
      // A post still in Buffer carries the old words: the clip keeps them too, until it is out.
      if (refusedClips.has(clipId)) continue;
      await env.DB.prepare("UPDATE clips SET caption = ?, hashtags = ?, hook_text = ? WHERE id = ?").bind(caption, hashtags, hook, clipId).run();
      touchedClips.add(clipId);
    }
    for (const r of live) touchedClips.has(r.clip_id) ? done++ : skipped.push({ id: r.id, reason: refusedClips.get(r.clip_id) ?? (action === "edit_words" ? "Those words are not in it." : "Its hashtags were already that way.") });
    for (const id of photoIds) {
      const p = await env.DB.prepare("SELECT caption FROM social_posts WHERE id = ?").bind(id).first<{ caption: string }>();
      if (!p) { skipped.push({ id, reason: "That post is gone." }); continue; }
      const next = action === "edit_words" ? replaceWords(p.caption, find, replace) : retag(p.caption, tags, mode);
      if (next === p.caption) { skipped.push({ id, reason: action === "edit_words" ? "Those words are not in it." : "Its hashtags were already that way." }); continue; }
      const r = await editCaption(env, id, next);
      r.ok ? done++ : skipped.push({ id, reason: r.problems[0] ?? "It could not be changed." });
    }
  }
  await recordEvent(env.DB, "posts.bulk", null, { action, done, skipped: skipped.length }, actor);
  log.info("posts.bulk", { action, done, skipped: skipped.length });
  if (action === "take_off" || action === "skip" || action === "move" || action === "redo") await followYouTube(env, [...touchedClips]);
  return c.json({ ok: true, action, done, skipped });
});

/**
 * Redo now (switch calendarQueue, lib/redoNow.ts): make the cut, the caption, the hashtags or the
 * voice over of one queued post again. The post keeps its day and time; it waits out of Buffer until
 * the clip is ready, then goes out as planned.
 */
posts.post("/:id/redo-now", async (c) => {
  if (!upgradesFor(c.env).calendarQueue) return fail(c, 404, "Redo now is not on for this studio yet.", "move-or-remove-a-post");
  const id = c.req.param("id");
  if (id.startsWith("spo_")) return fail(c, 422, "Photo posts are not made again here. Edit its words instead.", "edit-a-caption");
  const body = await readJson<{ parts?: unknown }>(c);
  const parts = cleanRedoParts(body?.parts);
  if (!parts.length) return fail(c, 400, "Pick what to make again: the cut, the caption, the hashtags or the voice over.", "move-or-remove-a-post");
  const r = await redoNow(c.env, id, parts, c.get("user").email);
  if (!r.ok) return fail(c, (r.status ?? 409) as 404 | 409 | 502, r.error ?? "That could not start.", "move-or-remove-a-post");
  // New words only: write them now when there is time, so the sheet shows them (the hourly run does it otherwise).
  if (!r.started.includes("cut") && (r.started.includes("caption") || r.started.includes("hashtags"))) {
    const { wordsPass } = await import("../lib/wordsPass");
    await wordsPass(c.env, new Date(), { deadline: Date.now() + REDO_WORDS_BUDGET_MS }).catch(() => log.warn("posts.redo_words_failed"));
  }
  return c.json({ ok: true, started: r.started, skipped: r.skipped });
});

/** How long Redo now waits for new words before answering (the rest are written within the hour). */
export const REDO_WORDS_BUDGET_MS = 15_000;

/** "Try again" on a failed post: back to planned with a fresh retry budget. */
posts.post("/:id/retry", async (c) => {
  const id = c.req.param("id");
  const post = await c.env.DB.prepare("SELECT status FROM posts WHERE id = ?").bind(id).first<{ status: string }>();
  if (!post) return fail(c, 404, "That post is gone. Refresh the calendar.");
  if (post.status !== "failed") return fail(c, 409, "Only a failed post can be tried again.");
  // A post that failed long ago goes out within the hour, not at its old date (day 358: History → Retry).
  const soon = new Date(Date.now() + 3600_000).toISOString();
  await c.env.DB.prepare("UPDATE posts SET status = 'planned', buffer_post_id = NULL, error = NULL, retries = 0, scheduled_at = MAX(scheduled_at, ?) WHERE id = ?").bind(soon, id).run();
  await recordEvent(c.env.DB, "post.retry", id, {}, c.get("user").email);
  return c.json({ ok: true });
});

/**
 * A full video already on her channel (Connect YouTube) follows the Calendar at once: moved → its
 * publish time changes on YouTube, taken off → private and kept (never deleted). A YouTube problem
 * never undoes her Calendar change: it is named on the light and the hourly run tries again.
 */
async function followYouTube(env: Env, clipIds: string[]): Promise<void> {
  for (const id of new Set(clipIds)) {
    try {
      await reconcileClip(env, id);
    } catch (e) {
      log.warn("ytdirect.follow", { err: safeError(e) });
    }
  }
}
