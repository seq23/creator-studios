// Home (section 4): runway, this week, what is waiting, health lights, follow-ups, the quiet
// "Your voice" card, and the notices. Day 358 (docs/reviews/2026-09-26-day-358.md): Home stays one
// phone screen however much piles up. Every list is cut by capSection to HOME_CAPS with its true
// total ("See all (N)"), and every card can be dismissed (POST /api/home/dismiss, Undo = /restore).
// A dismissed card's key names what it said, so a card that changes comes back.
import { Hono } from "hono";
import type { Env, Vars } from "../env";
import { requireUser } from "../lib/auth";
import { reviewPhotoCount } from "../lib/photoPosts";
import { listHealth, parseJson } from "../lib/db";
import { fail, readJson } from "../lib/http";
import { runwayWeeks, weeklyNeed } from "../domain/runway";
import { weekBounds } from "../domain/slotting";
import { readSettings } from "./settings";
import { dueDealItems } from "./deals";
import { HOME_CAPS, PLATFORMS, type Platform } from "@shared/constants";
import type { ClearingSoon, DumpSummary, GetSetUpStep, HomeNotice, HomeSection, HomeSummary } from "@shared/types";
import { foldHealth } from "@shared/health";
import { chooseEngine, homeVoiceCard } from "../domain/voiceEngine";
import { premiumState } from "../lib/premiumVoice";
import { fullVideoCards } from "../lib/fullVideo";
import { clipFileAction, filesPlace } from "../domain/tidy";
import { log } from "../lib/log";
import { readyEstimate } from "@shared/making";
import { PROFILE_IN_USE } from "../lib/profileInUse";
import { readSummary } from "../lib/postsList";

export const home = new Hono<{ Bindings: Env; Variables: Vars }>();
home.use("*", requireUser);

/** The one way a Home list is cut: at most `cap` items, and the true total. */
export function capSection<T>(list: T[], cap: number): HomeSection<T> {
  return { items: list.slice(0, cap), total: list.length };
}

async function dismissedKeys(env: Env): Promise<Set<string>> {
  const { results } = await env.DB.prepare("SELECT key FROM dismissals").all<{ key: string }>();
  return new Set(results.map((r) => r.key));
}

/** Drafts whose file is cleared soon (the warning is on): how many, the first date, the space. */
export async function clearingSoon(env: Env, now = new Date()): Promise<ClearingSoon | null> {
  const { results } = await env.DB.prepare(
    "SELECT id, status, full_video, created_at, file_deleted_at, keep_until, delete_warned_at, COALESCE(file_bytes, 0) AS bytes FROM clips WHERE status = 'draft' AND full_video = 0 AND file_deleted_at IS NULL AND delete_warned_at IS NOT NULL",
  ).all<{ id: string; status: string; full_video: number; created_at: string; file_deleted_at: string | null; keep_until: string | null; delete_warned_at: string | null; bytes: number }>();
  let first: string | null = null;
  let drafts = 0;
  let bytes = 0;
  for (const r of results) {
    const a = clipFileAction({ ...r, last_posted_at: null, waiting_post: false, in_kit: false }, now);
    const on = a.do === "warn" ? a.deleteOn : a.do === "delete" ? now.toISOString() : null;
    if (!on) continue;
    drafts++;
    bytes += r.bytes;
    if (!first || on < first) first = on;
  }
  if (!drafts || !first) return null;
  return { key: `clearing:${first.slice(0, 10)}:${drafts}`, drafts, first_on: first, bytes };
}

/** Home's "Connect your storage" step: shown only while no storage is connected AND the saved settings were read fine. */
export function connectStorageNotice(env: Pick<Env, "FILES_PLACE" | "HOST_STORAGE_GB" | "FILES_UNSURE">): HomeNotice | null {
  return filesPlace(env) === "none" && env.FILES_UNSURE !== "1" ? { key: "notice:connect-storage", kind: "connect_storage" } : null;
}

/**
 * First-run "Get set up" (owner, 23 Oct 2026; three steps since 13 Nov 2026): the steps a new studio needs, ✓ when done, each
 * linking to its screen and its help guide. null once all are done (the card goes away).
 */
export async function getSetUp(env: Env, profileInUse: boolean): Promise<GetSetUpStep[] | null> {
  // The three checks are independent: asked together.
  const [bufferRow, profileRow, videoRow] = await Promise.all([
    env.DB.prepare("SELECT 1 AS x FROM connections WHERE service = 'buffer' AND status = 'ok' LIMIT 1").first(),
    profileInUse ? Promise.resolve(true) : env.DB.prepare("SELECT 1 AS x FROM brand_profile LIMIT 1").first(),
    env.DB.prepare("SELECT 1 AS x FROM assets WHERE upload_status = 'uploaded' LIMIT 1").first(),
  ]);
  const buffer = !!bufferRow;
  // Nothing waits for an approval (owner, 13 Nov 2026): the studio puts her profile and brief to use
  // by itself, so the brief is no step of hers and the profile step is done once it has her words.
  const profile = !!profileRow;
  const videos = !!videoRow;
  const steps: GetSetUpStep[] = [
    { key: "connect", label: "Connect Instagram & TikTok", line: "Through Buffer (free): make a Buffer account, add Instagram and TikTok inside Buffer, then paste your Buffer key here.", done: buffer, to: "/settings/connections", guide: "connect-buffer" },
    { key: "profile", label: "Tell the studio about you", line: "Upload a few docs about you. The studio writes your profile and uses it; you can change it any time.", done: profile, to: "/brain", guide: "upload-brand-docs" },
    { key: "videos", label: "Add your first photos and videos", line: "Choose them on Add. Your posts start by themselves.", done: videos, to: "/dump", guide: "dump-new-footage" },
  ];
  return steps.every((s) => s.done) ? null : steps;
}

/**
 * "Making your posts, ready about 3 PM" (owner, 13 Nov 2026): when posts are being made, an honest
 * guess at when they will be ready, from how long this studio's last runs took. No history, or the
 * guess has already passed: `readyAt` is null and Home says "ready soon".
 */
export async function makingNow(db: D1Database, now = Date.now()): Promise<{ readyAt: string | null } | null> {
  const first = await db.prepare("SELECT MIN(dumped_at) AS at FROM dumps WHERE status IN ('queued','cutting') AND dumped_at IS NOT NULL").first<{ at: string | null }>();
  const busy = await db.prepare("SELECT 1 AS x FROM dumps WHERE status IN ('queued','cutting') LIMIT 1").first();
  if (!busy) return null;
  const { results } = await db.prepare("SELECT dumped_at, ready_at FROM dumps WHERE ready_at IS NOT NULL AND dumped_at IS NOT NULL ORDER BY ready_at DESC LIMIT 5").all<{ dumped_at: string; ready_at: string }>();
  return { readyAt: readyEstimate(first?.at ?? null, results.map((r) => Date.parse(r.ready_at) - Date.parse(r.dumped_at)), now) };
}

home.get("/", async (c) => {
  const db = c.env.DB;
  // Every read below is independent of the others, so they go out together: one round trip's wait, not thirty.
  // Promise.all rejects on the first failure: a read that fails fails Home (the page says it could not load),
  // it never turns into a zero or an empty card.
  const [s, dismissed] = await Promise.all([readSettings(c.env), dismissedKeys(c.env)]);
  const shown = <T extends { key: string }>(list: T[]) => list.filter((x) => !dismissed.has(x.key));
  const need = weeklyNeed(s.weekly_caps);
  const { start, end } = weekBounds(new Date(), s.audience_timezone);
  const weekAgo = new Date(Date.now() - 7 * 86400_000).toISOString();
  const recentWhere = "d.archived_at IS NULL AND NOT EXISTS (SELECT 1 FROM dismissals x WHERE x.key = 'dump:' || d.id || ':' || d.status)";
  const n = (r: { n: number } | null) => r?.n ?? 0;
  const [approvedRow, weekRes, counts, draftRow, photoWaiting, newRow, cuttingRow, briefNew, profileLocked, anyProfile, health, soon, ytCards, dueRaw, recentRes, recentTotalRow, pv, setUp, making] = await Promise.all([
    db.prepare("SELECT COUNT(*) AS n FROM clips WHERE status = 'approved' AND file_deleted_at IS NULL AND id NOT IN (SELECT clip_id FROM posts WHERE status IN ('posted','in_buffer','planned'))").first<{ n: number }>(),
    db.prepare("SELECT platform, status FROM posts WHERE scheduled_at >= ? AND scheduled_at < ? AND status != 'unscheduled'").bind(start, end).all<{ platform: Platform; status: string }>(),
    // The one set of numbers (worker/domain/postCounts.ts): the same the Calendar and Settings show.
    readSummary(c.env),
    // Clips to look at plus photo posts waiting for her OK: the one number Home, the badge and Review show.
    db.prepare("SELECT COUNT(*) AS n FROM clips WHERE status = 'draft' AND hidden = 0").first<{ n: number }>(),
    reviewPhotoCount(db),
    db.prepare("SELECT COUNT(*) AS n FROM clips WHERE status = 'draft' AND hidden = 0 AND created_at >= ?").bind(weekAgo).first<{ n: number }>(),
    db.prepare("SELECT COUNT(*) AS n FROM dumps WHERE status IN ('queued','cutting')").first<{ n: number }>(),
    // A brief that replaced an earlier one in the last two weeks: she is told once, in one line.
    db
      .prepare("SELECT version FROM research_briefs b WHERE status = 'approved' AND approved_at >= ? AND EXISTS (SELECT 1 FROM research_briefs o WHERE o.version < b.version AND o.approved_at IS NOT NULL) ORDER BY version DESC LIMIT 1")
      .bind(new Date(Date.now() - 14 * 86400_000).toISOString())
      .first<{ version: number }>(),
    db.prepare(`SELECT version FROM brand_profile ${PROFILE_IN_USE}`).first(),
    db.prepare("SELECT 1 AS x FROM brand_profile LIMIT 1").first(),
    listHealth(db),
    clearingSoon(c.env),
    fullVideoCards(c.env),
    // Deal emails due in the next two days (follow-ups, replies, reports, invoices, rebooks): the
    // same list the Monday recap reads (worker/routes/deals.ts dueDealItems); archived deals are out.
    dueDealItems(c.env, new Date(Date.now() + 2 * 86400_000)),
    db
      .prepare(
        `SELECT d.id, CASE WHEN d.kind = 'full_video' THEN 'youtube' ELSE d.door END AS door, d.notes, d.status, d.error_summary, d.clips_made, d.created_at, d.ready_at,
        (SELECT COUNT(*) FROM assets a WHERE a.dump_id = d.id AND a.upload_status != 'aborted') AS files,
        (SELECT j.progress FROM jobs j WHERE j.ref_id = d.id AND j.type = 'cut' ORDER BY j.created_at DESC LIMIT 1) AS progress
       FROM dumps d WHERE ${recentWhere} ORDER BY d.created_at DESC LIMIT ?`,
      )
      .bind(HOME_CAPS.recentDumps)
      .all<Omit<DumpSummary, "progress"> & { progress: string | null }>(),
    db.prepare(`SELECT COUNT(*) AS n FROM dumps d WHERE ${recentWhere}`).first<{ n: number }>(),
    premiumState(c.env),
    db.prepare(`SELECT version FROM brand_profile ${PROFILE_IN_USE}`).first().then((locked) => getSetUp(c.env, !!locked)),
    makingNow(db),
  ]);
  const approved = n(approvedRow);
  const { results: weekPosts } = weekRes;
  const waitingClips = n(draftRow) + photoWaiting;
  const waitingNew = n(newRow);
  const cutting = n(cuttingRow);
  const cards = ytCards.map((y) => ({ ...y, key: `yt:${y.kind}:${y.clip_id}` }));
  const due = dueRaw.map((f) => ({ ...f, key: `due:${f.dealId}:${f.dueAt.slice(0, 10)}` }));
  const { results: recent } = recentRes;
  const recentTotal = n(recentTotalRow);
  const perPlatform = Object.fromEntries(PLATFORMS.map((p) => [p, { posted: 0, cap: s.weekly_caps[p] }])) as Record<Platform, { posted: number; cap: number }>;
  for (const p of weekPosts) if (p.status === "posted") perPlatform[p.platform].posted++;

  // "Needs you": the most urgent first, one on Home at a time; each dismissable (a new brief, a
  // worse light, another batch of drafts, another video comes back).
  const storage = health.find((h) => h.name === "Storage");
  const notices: HomeNotice[] = [];
  // Own storage (owner, 21 Dec 2026): until this studio connects its own, one calm step sits first. It is never hidden by a
  // dismissal (nothing new can be added until it is done), and it says nothing when the saved settings could not be read.
  const connectStorage = connectStorageNotice(c.env);
  // Only while the studio knows nothing about her: a profile she drafted is put to use by itself.
  if (!profileLocked && !anyProfile) notices.push({ key: "notice:profile", kind: "profile" });
  if (storage?.light === "red") notices.push({ key: "notice:storage:red", kind: "storage", light: "red", line: storage.note });
  for (const y of cards.filter((x) => x.kind === "removal_soon")) notices.push({ key: y.key, kind: "youtube", card: y });
  if (soon) notices.push({ kind: "clearing", ...soon });
  for (const y of cards.filter((x) => x.kind !== "removal_soon")) notices.push({ key: y.key, kind: "youtube", card: y });
  if (briefNew) notices.push({ key: `notice:brief:${briefNew.version}`, kind: "brief" });
  if (storage?.light === "yellow") notices.push({ key: "notice:storage:yellow", kind: "storage", light: "yellow", line: storage.note });

  // A real error only: the built-in job failed, or ElevenLabs refused the key. Yellow (no cloning
  // on her plan, low credits) is not a problem here; the built-in voice covers it.
  const bad = health.find((h) => (h.name === "Voice" || h.name === "Voice · ElevenLabs") && h.light === "red");
  const voice = homeVoiceCard({ hasSample: pv.hasSample, engine: chooseEngine(pv).engine, connection: pv.connection, problem: bad ? { note: bad.note, fix: bad.fix_guide } : null });

  const out: HomeSummary = {
    getSetUp: setUp,
    today: new Date().toISOString(),
    runway: { weeks: runwayWeeks(approved, need), approvedClips: approved, thresholdWeeks: s.runway_threshold_weeks, weeklyNeed: need },
    thisWeek: { posted: counts.postedThisWeek, toGo: counts.toGo, plannedThrough: counts.plannedThrough, tz: s.audience_timezone, perPlatform },
    waiting: { clips: waitingClips, clipsThisWeek: waitingNew, dumpsCutting: cutting, making },
    health: capSection(foldHealth(health), HOME_CAPS.health),
    notices: capSection([...(connectStorage ? [connectStorage] : []), ...shown(notices)], HOME_CAPS.notices),
    followups: capSection(shown(due), HOME_CAPS.followups),
    recentDumps: { items: recent.map((r) => ({ ...r, key: `dump:${r.id}:${r.status}`, progress: parseJson(r.progress, null) })), total: recentTotal },
    voice,
  };
  return c.json(out);
});

/** Dismiss a Home card (it stays wherever else it lives); Undo is /restore with the same key. */
home.post("/dismiss", async (c) => {
  const body = await readJson<{ key?: string }>(c);
  const key = (body?.key ?? "").trim();
  if (!/^[a-z]+:[\w:.-]{1,160}$/i.test(key)) return fail(c, 400, "That card can't be dismissed.");
  await c.env.DB.prepare("INSERT INTO dismissals (key) VALUES (?) ON CONFLICT(key) DO UPDATE SET dismissed_at = excluded.dismissed_at").bind(key).run();
  log.info("home.dismissed", { kind: key.split(":")[0] });
  return c.json({ ok: true });
});

home.post("/restore", async (c) => {
  const body = await readJson<{ key?: string }>(c);
  const key = (body?.key ?? "").trim();
  if (!key) return fail(c, 400, "That card can't be brought back.");
  await c.env.DB.prepare("DELETE FROM dismissals WHERE key = ?").bind(key).run();
  log.info("home.restored", { kind: key.split(":")[0] });
  return c.json({ ok: true });
});
