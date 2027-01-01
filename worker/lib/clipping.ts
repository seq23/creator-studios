// Clipping in the Worker (shared/clipping.ts has the pure rules). The master switch, the campaign
// card (rights record, disclosure, rules shown before clipping), the ranked list and the money view.
// Every path that would clip asks rightsGate first; nothing runs while the switch is off.
import type { Env } from "../env";
import { getSetting, parseJson, recordEvent, setHealth, setSetting } from "./db";
import { newId, nowIso } from "./ids";
import { dispatchJob } from "../services/github";
import { log } from "./log";
import { readBufferPlan } from "./bufferPlan";
import { planCap } from "@shared/bufferPlan";
import {
  DEFAULT_DISCLOSURE,
  ESTIMATE_LABEL,
  clippingActive,
  owedEstimate,
  parseClipping,
  rankCampaign,
  rightsGate,
  fixFor,
  hasDisclosure,
  clipsLeftToday,
  withDisclosure,
  UNREAD_RETRIES_PER_DAY,
  UNREAD_RETRY_GAP_HOURS,
  type CampaignFacts,
  type ClippingConfig,
  type ClipStop,
  type RightsKind,
  type Stopped,
} from "@shared/clipping";
import { ACTIVE_STATUSES, localDate } from "../domain/sync";
import { weekBounds } from "../domain/slotting";
import { PLATFORMS as SOCIALS, PLATFORM_LABEL, type Platform } from "@shared/constants";
import { parseRules, textProblems } from "@shared/contentRules";
import { getLlm, type LlmClient } from "../services/openrouter";
import { takeBack, TAKE_BACK_REFUSED, type BufferClient } from "../services/buffer";
import { notesPrompt, ownerNotes } from "./clipNotes";

export const SWITCH_KEY = "clipping.running";
const PLATFORMS = ["tiktok", "instagram", "youtube"] as const;

export const clippingConfig = (env: Pick<Env, "CLIPPING">): ClippingConfig => parseClipping(env.CLIPPING);

/** Is clipping allowed to run right now (tab on AND master switch on)? Every job start asks this. */
export async function clippingRuns(env: Env): Promise<boolean> {
  const cfg = clippingConfig(env);
  if (!cfg.on) return false;
  return clippingActive(cfg, await getSetting<boolean | null>(env.DB, SWITCH_KEY, null));
}

export async function setSwitch(env: Env, on: boolean): Promise<boolean> {
  await setSetting(env.DB, SWITCH_KEY, on === true);
  return clippingRuns(env);
}

export interface CampaignRow {
  id: string;
  name: string;
  campaign_url: string;
  source_url: string;
  origin: "manual" | "discovered";
  marketplace: string;
  external_id: string | null;
  rate_per_1k: number | null;
  cap_per_clip: number | null;
  budget_left: number | null;
  ends_at: string | null;
  competitors: number | null;
  daily_cap: number | null;
  niche_fit: number | null;
  rules_text: string;
  rights_kind: RightsKind | null;
  rights_text: string;
  rights_url: string;
  disclosure: string;
  platforms: string;
  score: number;
  expected_per_day: number;
  score_why: string;
  status: "found" | "clipping" | "paused" | "dead" | "dismissed";
  is_test: number;
  rules_seen_at: string | null;
}

export interface CampaignInput {
  name?: unknown;
  campaign_url?: unknown;
  source_url?: unknown;
  rate_per_1k?: unknown;
  cap_per_clip?: unknown;
  budget_left?: unknown;
  ends_at?: unknown;
  daily_cap?: unknown;
  rules_text?: unknown;
  rights_kind?: unknown;
  rights_text?: unknown;
  rights_url?: unknown;
  disclosure?: unknown;
  platforms?: unknown;
  is_test?: unknown;
}

const str = (v: unknown, max: number) => (typeof v === "string" ? v.trim().slice(0, max) : "");
const num = (v: unknown, lo: number, hi: number): number | null => {
  const n = typeof v === "number" ? v : typeof v === "string" && v.trim() ? Number(v) : NaN;
  return Number.isFinite(n) && n >= lo && n <= hi ? n : null;
};
const httpsOrEmpty = (v: string) => {
  if (!v) return "";
  try {
    return new URL(v).protocol === "https:" ? v : "";
  } catch {
    return "";
  }
};

/** Add a campaign by hand. Refused (422 with the reason) unless it carries a written rights record. */
export async function addCampaign(env: Env, input: CampaignInput): Promise<{ ok: true; id: string } | { ok: false; reason: string }> {
  const name = str(input.name, 120);
  if (!name) return { ok: false, reason: "Give the campaign a name." };
  const kind: RightsKind | null = input.rights_kind === "campaign_grant" || input.rights_kind === "own_content" ? input.rights_kind : null;
  const rights = { kind, text: str(input.rights_text, 1000), url: str(input.rights_url, 500) };
  const gate = rightsGate(rights);
  if (!gate.ok) return gate;
  const source = httpsOrEmpty(str(input.source_url, 500));
  const platforms = Array.isArray(input.platforms) ? PLATFORMS.filter((p) => (input.platforms as unknown[]).includes(p)) : [...PLATFORMS];
  if (!platforms.length) return { ok: false, reason: "Pick at least one platform the campaign allows." };
  const endsAt = str(input.ends_at, 40);
  const id = newId("cmp");
  await env.DB.prepare(
    `INSERT INTO clip_campaigns (id, name, campaign_url, source_url, origin, rate_per_1k, cap_per_clip, budget_left, ends_at, daily_cap, rules_text,
       rights_kind, rights_text, rights_url, disclosure, platforms, is_test, status)
     VALUES (?, ?, ?, ?, 'manual', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'found')`,
  )
    .bind(
      id,
      name,
      httpsOrEmpty(str(input.campaign_url, 500)),
      source,
      num(input.rate_per_1k, 0, 1000),
      num(input.cap_per_clip, 0, 1_000_000),
      num(input.budget_left, 0, 100_000_000),
      endsAt && !Number.isNaN(Date.parse(endsAt)) ? new Date(endsAt).toISOString() : null,
      num(input.daily_cap, 1, 100),
      str(input.rules_text, 8000),
      rights.kind,
      rights.text,
      rights.url,
      str(input.disclosure, 60) || DEFAULT_DISCLOSURE,
      JSON.stringify(platforms),
      input.is_test === true ? 1 : 0,
    )
    .run();
  await rerank(env);
  return { ok: true, id };
}

export async function getCampaign(env: Env, id: string): Promise<CampaignRow | null> {
  return env.DB.prepare("SELECT * FROM clip_campaigns WHERE id = ?").bind(id).first<CampaignRow>();
}

/** Mark the campaign's rules as shown to the owner (the Clip this button needs it first). */
export async function markRulesSeen(env: Env, id: string): Promise<void> {
  await env.DB.prepare("UPDATE clip_campaigns SET rules_seen_at = ?, updated_at = ? WHERE id = ?").bind(nowIso(), nowIso(), id).run();
}

/** Can this campaign be clipped now? The switch, the rights gate, its video link and its rules shown first. */
export async function canClip(env: Env, c: CampaignRow, hands_off = false): Promise<{ ok: true } | Stopped> {
  if (!(await clippingRuns(env))) return { ok: false, stop: "SWITCHED_OFF", reason: "Clipping is switched off. Turn it on at the top of this page." };
  const gate = rightsGate({ kind: c.rights_kind, text: c.rights_text, url: c.rights_url });
  if (!gate.ok) return { ok: false, stop: "NO_RIGHTS", reason: gate.reason };
  if (!c.source_url) return { ok: false, stop: "NO_SOURCE", reason: "Add the link to the video you will clip." };
  if (!hands_off && !c.rules_seen_at) return { ok: false, stop: "RULES_NOT_READ", reason: "Read the campaign's rules first." };
  if (c.status !== "found" && c.status !== "clipping") return { ok: false, stop: "CAMPAIGN_CLOSED", reason: "This campaign has ended, been paused or been set aside." };
  return { ok: true };
}

/** Views per clip and clip counts per campaign, from the posts this studio made for it. */
async function campaignViews(env: Env): Promise<Map<string, { views: number[]; recentClips: number; recentViews: number }>> {
  const since = new Date(Date.now() - 3 * 86_400_000).toISOString();
  const { results } = await env.DB.prepare(
    `SELECT c.campaign_id AS cid, p.id AS pid, p.posted_at AS posted_at,
            COALESCE((SELECT m.views FROM metrics m WHERE m.post_id = p.id ORDER BY m.captured_at DESC LIMIT 1), 0) AS views
       FROM clips c JOIN posts p ON p.clip_id = c.id
      WHERE c.campaign_id IS NOT NULL AND p.status = 'posted'`,
  ).all<{ cid: string; pid: string; posted_at: string | null; views: number }>();
  const out = new Map<string, { views: number[]; recentClips: number; recentViews: number }>();
  for (const r of results) {
    const o = out.get(r.cid) ?? { views: [], recentClips: 0, recentViews: 0 };
    o.views.push(r.views);
    if (r.posted_at && r.posted_at >= since) {
      o.recentClips++;
      o.recentViews += r.views;
    }
    out.set(r.cid, o);
  }
  return out;
}

const median = (xs: number[]) => {
  if (!xs.length) return null;
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.floor(s.length / 2)];
};

/** Re-score every open campaign by expected dollars a day; dead ones are marked dead. */
export async function rerank(env: Env, now = Date.now()): Promise<void> {
  const cfg = clippingConfig(env);
  const { results } = await env.DB.prepare("SELECT * FROM clip_campaigns WHERE status IN ('found', 'clipping')").all<CampaignRow>();
  const views = await campaignViews(env);
  // Clips a day for the money estimate: her pacing, or with none of ours a seventh of what her
  // Buffer plan allows a channel in a week.
  const perDay = cfg.postsPerAccountPerDay ?? Math.max(1, Math.floor(planCap(await readBufferPlan(env), "tiktok") / 7));
  for (const c of results) {
    const v = views.get(c.id);
    const facts: CampaignFacts = {
      id: c.id,
      name: c.name,
      ratePer1k: c.rate_per_1k,
      capPerClip: c.cap_per_clip,
      budgetLeft: c.budget_left,
      endsAt: c.ends_at,
      nicheFit: c.niche_fit,
      competitors: c.competitors,
      dailyCap: c.daily_cap,
      ownMedianViews: v ? median(v.views) : null,
      recentClips: v?.recentClips ?? 0,
      recentViews: v?.recentViews ?? 0,
      ownContent: c.rights_kind === "own_content",
    };
    const r = rankCampaign(facts, perDay, now);
    await env.DB.prepare("UPDATE clip_campaigns SET score = ?, expected_per_day = ?, score_why = ?, status = CASE WHEN ? THEN 'dead' ELSE status END, updated_at = ? WHERE id = ?")
      .bind(r.score, r.expectedPerDay, JSON.stringify(r.why), r.dead ? 1 : 0, nowIso(), c.id)
      .run();
  }
}

/**
 * Views read back per clip and money owed per campaign, from the campaign's own rate (an estimate;
 * the studio never holds or moves a payout). A post whose views were never read is "not read yet"
 * (views null), never 0 views: it adds nothing to the money and is counted in `unread`.
 */
export async function clipStats(env: Env) {
  const { results } = await env.DB.prepare(
    `SELECT k.id AS cid, k.name, k.rate_per_1k, k.cap_per_clip, k.is_test, c.id AS clip_id, c.hook_text, p.id AS pid, p.platform, p.url, p.posted_at,
            (SELECT m.views FROM metrics m WHERE m.post_id = p.id ORDER BY m.captured_at DESC LIMIT 1) AS views,
            (SELECT m.captured_at FROM metrics m WHERE m.post_id = p.id ORDER BY m.captured_at DESC LIMIT 1) AS read_at
       FROM clip_campaigns k JOIN clips c ON c.campaign_id = k.id JOIN posts p ON p.clip_id = c.id
      WHERE p.status = 'posted'
      ORDER BY p.posted_at DESC`,
  ).all<{ cid: string; name: string; rate_per_1k: number | null; cap_per_clip: number | null; is_test: number; clip_id: string; hook_text: string; pid: string; platform: string; url: string | null; posted_at: string | null; views: number | null; read_at: string | null }>();
  type PostStat = { post_id: string; platform: string; url: string | null; posted_at: string | null; views: number | null; read_at: string | null; owed: number | null };
  type ClipStat = { clip_id: string; hook: string; views: number; owed: number; unread: number; posts: PostStat[] };
  type CampaignStat = { id: string; name: string; is_test: boolean; rate_per_1k: number | null; clips: ClipStat[]; views: number; owed: number; unread: number };
  const per = new Map<string, CampaignStat>();
  const posts: (PostStat & { cid: string; is_test: boolean })[] = [];
  const r2 = (n: number) => Math.round(n * 100) / 100;
  for (const r of results) {
    const read = r.views != null && Number.isFinite(r.views);
    // No rate written down = the money cannot be worked out: unknown, never $0.
    const owed = read && r.rate_per_1k != null ? owedEstimate(r.views!, r.rate_per_1k, r.cap_per_clip) : null;
    const post: PostStat = { post_id: r.pid, platform: r.platform, url: r.url, posted_at: r.posted_at, views: read ? r.views : null, read_at: read ? r.read_at : null, owed };
    const k = per.get(r.cid) ?? { id: r.cid, name: r.name, is_test: r.is_test === 1, rate_per_1k: r.rate_per_1k, clips: [], views: 0, owed: 0, unread: 0 };
    let clip = k.clips.find((x) => x.clip_id === r.clip_id);
    if (!clip) {
      clip = { clip_id: r.clip_id, hook: r.hook_text, views: 0, owed: 0, unread: 0, posts: [] };
      k.clips.push(clip);
    }
    clip.posts.push(post);
    if (read) {
      clip.views += r.views!;
      k.views += r.views!;
    } else {
      clip.unread++;
      k.unread++;
    }
    if (owed != null) {
      clip.owed = r2(clip.owed + owed);
      k.owed = r2(k.owed + owed);
    }
    per.set(r.cid, k);
    posts.push({ ...post, cid: r.cid, is_test: r.is_test === 1 });
  }
  return { label: ESTIMATE_LABEL, campaigns: [...per.values()].sort((a, b) => b.owed - a.owed), posts };
}

/** The money view: estimates today, this week and per campaign (never a promise, never held here; TEST campaigns left out). */
export async function moneyView(env: Env, now = Date.now()) {
  const day = new Date(now).toISOString().slice(0, 10);
  const weekAgo = new Date(now - 7 * 86_400_000).toISOString();
  const stats = await clipStats(env);
  let today = 0;
  let week = 0;
  for (const p of stats.posts) {
    if (p.is_test || p.owed == null) continue;
    if (p.posted_at?.slice(0, 10) === day) today += p.owed;
    if (p.posted_at && p.posted_at >= weekAgo) week += p.owed;
  }
  const r2 = (n: number) => Math.round(n * 100) / 100;
  return {
    label: ESTIMATE_LABEL,
    today: r2(today),
    week: r2(week),
    campaigns: stats.campaigns.filter((k) => !k.is_test).map((k) => ({ id: k.id, name: k.name, clips: k.clips.length, views: k.views, estimate: k.owed, unread: k.unread })),
  };
}

/** The Clipping tab's data: the switch, the ranked campaigns (rights line on each), stops and money. */
export async function clippingHome(env: Env, now = Date.now()) {
  const cfg = clippingConfig(env);
  // Ranking depends on the clock (days left, ended): re-score on every read so an ended campaign
  // never shows as open with its old dollars a day.
  await rerank(env, now);
  const running = await clippingRuns(env);
  const week = await readWeek(env, now);
  const { results } = await env.DB.prepare(
    "SELECT * FROM clip_campaigns WHERE status IN ('found', 'clipping', 'paused') ORDER BY expected_per_day DESC, created_at DESC LIMIT 50",
  ).all<CampaignRow>();
  const lastRun = await env.DB.prepare("SELECT ran_at, read_count, kept, dropped_no_rights, stops, unread FROM clip_discovery_runs ORDER BY ran_at DESC LIMIT 1").first<{
    ran_at: string;
    read_count: number;
    kept: number;
    dropped_no_rights: number;
    stops: string;
    unread: number;
  }>();
  return {
    on: cfg.on,
    running,
    doItForMe: await autoOn(env),
    /** Her choice on the Do it for me switch (shown even while Clipping is off, when nothing runs). */
    doItForMeChosen: await autoChosen(env),
    campaigns: results.map((c) => {
      const platforms = parseJson<string[]>(c.platforms, []);
      const room = campaignRoom(week, c, platforms);
      return { ...c, platforms, score_why: parseJson<string[]>(c.score_why, []), clips_left_today: room.left, clips_left_why: room.why };
    }),
    discovery: lastRun ? { ...lastRun, stops: parseJson<{ source: string; stop: string; note: string }[]>(lastRun.stops, []) } : null,
    money: await moneyView(env),
  };
}

/** A discovery run already on its way (started in the last 30 minutes and not finished)? */
async function discoveryInFlight(env: Env, now = Date.now()): Promise<boolean> {
  const since = new Date(now - 30 * 60_000).toISOString();
  const row = await env.DB.prepare("SELECT 1 AS x FROM jobs WHERE type = 'clip_discover' AND status IN ('queued', 'dispatched', 'running') AND created_at >= ? LIMIT 1")
    .bind(since)
    .first();
  return !!row;
}

/** Start a discovery run (the Refresh button and the daily lane). Never while the switch is off. */
export async function startDiscovery(env: Env): Promise<{ ok: true; started: boolean; note: string } | { ok: false; reason: string }> {
  if (!(await clippingRuns(env))) return { ok: false, reason: "Clipping is switched off. Turn it on at the top of this page to start finding campaigns." };
  if (await discoveryInFlight(env)) return { ok: true, started: false, note: "Already looking for campaigns. The list updates when it finishes." };
  const r = await dispatchJob(env, "clip_discover", null);
  if (!r.dispatched) return { ok: false, reason: `Finding campaigns could not start (${r.error ?? "unknown"}). It tries again tomorrow.` };
  return { ok: true, started: true, note: "Looking for campaigns now. The list updates in a few minutes." };
}

/**
 * Hourly lane: a run that left campaigns "not read yet" (no free model answered) is tried again later the
 * same day, at most UNREAD_RETRIES_PER_DAY times and UNREAD_RETRY_GAP_HOURS apart. Never while the switch is
 * off, never when the last run read everything, and never on a day with no run yet (the daily lane starts it).
 */
export async function retryUnreadDiscovery(env: Env, now = Date.now()): Promise<boolean> {
  if (!clippingConfig(env).on || !(await clippingRuns(env))) return false;
  const last = await env.DB.prepare("SELECT ran_at, unread FROM clip_discovery_runs ORDER BY ran_at DESC LIMIT 1").first<{ ran_at: string; unread: number }>();
  if (!last || !(last.unread > 0)) return false;
  const ranAt = Date.parse(last.ran_at);
  if (!Number.isFinite(ranAt) || now - ranAt < UNREAD_RETRY_GAP_HOURS * 3_600_000) return false;
  const tz = env.AUDIENCE_TIMEZONE || "America/New_York";
  const ld = (ms: number) => localDate(new Date(ms).toISOString(), tz);
  const day = ld(now);
  const { results } = await env.DB.prepare("SELECT ran_at FROM clip_discovery_runs WHERE ran_at >= ? ORDER BY ran_at ASC").bind(new Date(now - 24 * 3_600_000).toISOString()).all<{ ran_at: string }>();
  const today = results.filter((x) => ld(Date.parse(x.ran_at)) === day);
  // The first run of the day is not a retry; the retries are the runs after it.
  if (today.length - 1 >= UNREAD_RETRIES_PER_DAY) return false;
  if (ld(ranAt) !== day) return false;
  const r = await startDiscovery(env);
  log.info("clipping.unread_retry", { started: r.ok && r.started });
  return r.ok && r.started;
}

/** Daily lane: re-score by the clock, then refresh the list (only while the switch is on). */
export async function dailyClipping(env: Env, now = Date.now()): Promise<void> {
  if (!clippingConfig(env).on) return;
  await rerank(env, now);
  if (!(await clippingRuns(env))) return;
  const r = await startDiscovery(env);
  log.info("clipping.daily", { started: r.ok && r.started });
}

// ---------------------------------------------------------------- step 4a: cut, approve, post

const stopped = (stop: ClipStop, reason: string): Stopped => ({ ok: false, stop, reason });
const ACTIVE_LIST = `(${ACTIVE_STATUSES.map((s) => `'${s}'`).join(",")})`;
/** The light a post-time refusal turns yellow (never silent). */
export const POST_LIGHT = "Clipping posts";

/** A clip_cut already on its way? Cutting is one campaign at a time (the runner's minutes are shared). */
async function cutInFlight(env: Env): Promise<boolean> {
  const row = await env.DB.prepare("SELECT 1 AS x FROM jobs WHERE type = 'clip_cut' AND status IN ('queued', 'dispatched', 'running') LIMIT 1").first();
  return !!row;
}

/** Start cutting one campaign's video (the Clip it button). Only when the written rights pass. */
export async function startCut(env: Env, id: string): Promise<{ ok: true; jobId: string } | Stopped> {
  const c = await getCampaign(env, id);
  if (!c) return stopped("CLIP_GONE", "That campaign is gone.");
  const can = await canClip(env, c);
  if (!can.ok) return can;
  try {
    if (new URL(c.source_url).protocol !== "https:") return stopped("NO_SOURCE", "The campaign's video link must start with https.");
  } catch {
    return stopped("NO_SOURCE", "Add the link to the video you will clip.");
  }
  if (await cutInFlight(env)) return stopped("CUT_RUNNING", "A campaign is being cut now. Clip this one when it finishes, in a few minutes.");
  const r = await dispatchJob(env, "clip_cut", c.id);
  if (!r.dispatched) return stopped("CUT_NOT_STARTED", `Cutting could not start (${r.error ?? "the job runner did not answer"}). Try again in a few minutes.`);
  log.info("clipping.cut_started", {});
  return { ok: true, jobId: r.jobId };
}

/** Why a campaign's clips may not post right now (null = they may): the switch, the written rights, the campaign open. */
export async function postRefusal(env: Env, c: CampaignRow | null): Promise<Stopped | null> {
  if (!(await clippingRuns(env))) return stopped("SWITCHED_OFF", "Clipping is switched off, so nothing posts. Turn it on at the top of Clipping.");
  if (!c) return stopped("CLIP_GONE", "That clip's campaign is gone.");
  const gate = rightsGate({ kind: c.rights_kind, text: c.rights_text, url: c.rights_url });
  if (!gate.ok) return stopped("NO_RIGHTS", gate.reason);
  if (c.status !== "found" && c.status !== "clipping") return stopped("CAMPAIGN_CLOSED", "This campaign has ended or is paused, so its clips do not post.");
  return null;
}

/** The final post text with the campaign's disclosure first, or null when it cannot lead the text. */
export function disclosedText(text: string, disclosure: string): string | null {
  const out = withDisclosure(text, disclosure);
  return hasDisclosure(out, disclosure) ? out : null;
}

export interface Room {
  left: number;
  /** Plain words for the tightest limit, when there is no room. */
  why: string | null;
}

/** This week's clip posts and her Buffer plan, read once and shared by every room count on a screen. */
export interface WeekRead {
  cfg: ClippingConfig;
  plan: Awaited<ReturnType<typeof readBufferPlan>>;
  rows: { platform: string; scheduled_at: string; clip_id: string; campaign_id: string | null }[];
  isToday: (iso: string) => boolean;
}

export async function readWeek(env: Env, now = Date.now()): Promise<WeekRead> {
  const cfg = clippingConfig(env);
  const tz = env.AUDIENCE_TIMEZONE || "America/New_York";
  const plan = await readBufferPlan(env);
  const { start, end } = weekBounds(new Date(now), tz);
  const { results } = await env.DB.prepare(
    `SELECT p.platform, p.scheduled_at, p.clip_id, c.campaign_id FROM posts p JOIN clips c ON c.id = p.clip_id
      WHERE p.status IN ${ACTIVE_LIST} AND p.scheduled_at >= ? AND p.scheduled_at < ?`,
  )
    .bind(start, end)
    .all<{ platform: string; scheduled_at: string; clip_id: string; campaign_id: string | null }>();
  const today = localDate(new Date(now).toISOString(), tz);
  return { cfg, plan, rows: results, isToday: (iso: string) => localDate(iso, tz) === today };
}

/**
 * How many more clips may post today on one channel: her Buffer plan's weekly cap (planCap) minus this
 * week's posts on that channel, her own pacing per account, and the campaign's clip-a-day cap; the
 * lowest wins. Weeks and days are her audience's local ones (weekBounds, localDate).
 */
export async function roomToday(env: Env, c: Pick<CampaignRow, "id" | "daily_cap">, platform: Platform, excludeClip: string | null = null, now = Date.now()): Promise<Room> {
  return roomIn(await readWeek(env, now), c, platform, excludeClip);
}

export function roomIn(w: WeekRead, c: Pick<CampaignRow, "id" | "daily_cap">, platform: Platform, excludeClip: string | null = null): Room {
  const { cfg, plan, rows: results, isToday } = w;
  const weekPosts = results.filter((r) => r.platform === platform).length;
  const postedToday = results.filter((r) => r.platform === platform && r.campaign_id && isToday(r.scheduled_at)).length;
  const campaignClips = new Set(results.filter((r) => r.campaign_id === c.id && r.clip_id !== excludeClip && isToday(r.scheduled_at)).map((r) => r.clip_id)).size;
  const cap = planCap(plan, platform);
  const weeklyLeft = Math.max(0, cap - weekPosts);
  const left = clipsLeftToday({ accountCap: cfg.postsPerAccountPerDay, campaignCap: c.daily_cap, postedToday, campaignPostedToday: campaignClips, weeklyLeft });
  if (left > 0) return { left, why: null };
  const label = PLATFORM_LABEL[platform];
  const why =
    weeklyLeft <= 0
      ? `${label} has ${weekPosts} posts this week, all that ${plan.fromBuffer ? "your Buffer plan" : "Buffer's free plan (yours not read yet)"} allows (${cap} a week).`
      : c.daily_cap != null && campaignClips >= c.daily_cap
        ? `This campaign takes ${c.daily_cap} clip${c.daily_cap === 1 ? "" : "s"} a day, and today's are posted.`
        : `${label} has had its ${cfg.postsPerAccountPerDay} clipping posts today.`;
  return { left: 0, why };
}

/** A campaign card's "clips left today": the most room on any of its channels; when none has room, the first one's reason. */
export function campaignRoom(w: WeekRead, c: Pick<CampaignRow, "id" | "daily_cap">, platforms: string[]): Room {
  const chans = platforms.filter((p): p is Platform => (SOCIALS as readonly string[]).includes(p));
  if (!chans.length) return { left: 0, why: "This campaign names no channel the studio posts to." };
  const rooms = chans.map((p) => roomIn(w, c, p));
  const best = rooms.reduce((a, b) => (b.left > a.left ? b : a));
  return best.left > 0 ? best : rooms[0];
}

interface ClipRow {
  id: string;
  status: string;
  campaign_id: string | null;
  caption: string;
  hook_text: string;
  platforms: string;
  words_pending: number;
  hidden: number;
  hidden_reason: string | null;
  file_deleted_at: string | null;
  start_s: number;
  end_s: number;
}

async function clipRow(env: Env, id: string): Promise<ClipRow | null> {
  return env.DB.prepare(
    "SELECT id, status, campaign_id, caption, hook_text, platforms, words_pending, hidden, hidden_reason, file_deleted_at, start_s, end_s FROM clips WHERE id = ? AND style_of IS NULL",
  )
    .bind(id)
    .first<ClipRow>();
}

export type Approved = { ok: true; already?: boolean; posts: { id: string; platform: Platform }[]; skipped: { platform: Platform; why: string }[] };

/**
 * Approve one campaign clip (the approve tap on Clipping, or Do it for me once every gate passed):
 * the switch, the written rights and the campaign open are checked again now, the campaign's
 * disclosure is put first in the caption, and one post per channel with room today goes on the
 * calendar now. The hourly Buffer run sends it (crons/buffer-sync.ts), checking all of it again.
 */
export async function approveCampaignClip(env: Env, id: string, actor: string, want: unknown = null, now = Date.now()): Promise<Approved | (Stopped & { status: 404 | 409 | 422 })> {
  const clip = await clipRow(env, id);
  if (!clip || clip.status === "deleted" || clip.file_deleted_at) return { ...stopped("CLIP_GONE", "That clip is gone."), status: 404 };
  if (!clip.campaign_id) return { ...stopped("NOT_A_CAMPAIGN_CLIP", "This clip is not from a clipping campaign. Approve it in Review."), status: 409 };
  const c = await getCampaign(env, clip.campaign_id);
  const refused = await postRefusal(env, c);
  if (refused || !c) return { ...(refused ?? stopped("CLIP_GONE", "That clip's campaign is gone.")), status: 409 };
  if (clip.words_pending) return { ...stopped("WORDS_PENDING", "This clip's words are still being written. Approve it once they are in."), status: 409 };
  const caption = withDisclosure(clip.caption, c.disclosure);
  if (!hasDisclosure(caption, c.disclosure)) return { ...stopped("NO_DISCLOSURE", `The caption could not start with ${c.disclosure}, so it does not post.`), status: 422 };
  const allowed = parseJson<string[]>(c.platforms, []);
  let chosen = SOCIALS.filter((p) => parseJson<string[]>(clip.platforms, []).includes(p) && allowed.includes(p));
  if (Array.isArray(want)) chosen = chosen.filter((p) => want.includes(p));
  if (!chosen.length) return { ...stopped("NO_PLATFORM", "Pick a channel the campaign allows and the clip is set to go to."), status: 422 };
  const { results: active } = await env.DB.prepare(`SELECT platform FROM posts WHERE clip_id = ? AND status IN ${ACTIVE_LIST}`).bind(id).all<{ platform: Platform }>();
  const todo = chosen.filter((p) => !active.some((a) => a.platform === p));
  if (!todo.length) return { ok: true, already: true, posts: [], skipped: [] };
  const skipped: { platform: Platform; why: string }[] = [];
  const go: Platform[] = [];
  for (const p of todo) {
    const room = await roomToday(env, c, p, id, now);
    if (room.left > 0) go.push(p);
    else skipped.push({ platform: p, why: room.why ?? "No room today." });
  }
  if (!go.length) return { ...stopped("CAP_REACHED", `No room to post it today. ${skipped.map((s) => s.why).join(" ")}`), status: 409 };
  const at = new Date(now).toISOString();
  const posts = go.map((platform) => ({ id: newId("pst"), platform }));
  await env.DB.batch([
    env.DB.prepare("UPDATE clips SET status = 'approved', caption = ?, reject_reason = NULL, hidden = 0, reviewed_at = ? WHERE id = ?").bind(caption, at, id),
    ...posts.map((p) => env.DB.prepare("INSERT INTO posts (id, clip_id, platform, scheduled_at, status) VALUES (?, ?, ?, ?, 'planned')").bind(p.id, id, p.platform, at)),
  ]);
  await recordEvent(env.DB, "clip.approved", id, { campaign: true, posts: posts.length }, actor);
  log.info("clipping.approved", { posts: posts.length, skipped: skipped.length });
  return { ok: true, posts, skipped };
}

/**
 * At post time (every hourly Buffer run, before loading and again for what is already in Buffer):
 * a campaign clip whose switch, rights or campaign no longer pass comes off the calendar and out of
 * Buffer with its reason. A Buffer that will not let go keeps the row as it is, says so on the light,
 * and is asked again next hour: never marked pulled when it was not.
 */
export async function holdCampaignPosts(env: Env, client: Pick<BufferClient, "deletePost" | "getPost">, kept?: Set<string>, rest?: (p: { scheduled_at: string; buffer_post_id: string | null }) => boolean): Promise<number> {
  const { results } = await env.DB.prepare(
    `SELECT p.id, p.scheduled_at, p.buffer_post_id, p.error, c.campaign_id FROM posts p JOIN clips c ON c.id = p.clip_id
      WHERE p.status IN ('planned', 'in_buffer') AND c.campaign_id IS NOT NULL`,
  ).all<{ id: string; scheduled_at: string; buffer_post_id: string | null; error: string | null; campaign_id: string }>();
  const why = new Map<string, Stopped | null>();
  let held = 0;
  let stuck = 0;
  let last: Stopped | null = null;
  for (const r of results) {
    if (!why.has(r.campaign_id)) why.set(r.campaign_id, await postRefusal(env, await getCampaign(env, r.campaign_id)));
    const stop = why.get(r.campaign_id);
    if (!stop) continue;
    // Refused before and a day old: not asked again this hour (the cron's `rest`), still counted.
    if (r.error?.startsWith(`${stop.stop}:`) && rest?.(r)) {
      stuck++;
      kept?.add(r.id);
      continue;
    }
    const taken = r.buffer_post_id ? await takeBack(client, r.buffer_post_id, r.scheduled_at) : "out";
    if (taken === "sent") continue;
    if (taken === "kept") {
      stuck++;
      kept?.add(r.id);
      await env.DB.prepare("UPDATE posts SET error = ? WHERE id = ?").bind(`${stop.stop}: ${stop.reason}`, r.id).run();
      continue;
    }
    await env.DB.prepare("UPDATE posts SET status = 'unscheduled', buffer_post_id = NULL, error = ? WHERE id = ? AND buffer_post_id IS ?").bind(`${stop.stop}: ${stop.reason}`, r.id, r.buffer_post_id).run();
    held++;
    last = stop;
  }
  if (stuck) {
    await setHealth(env.DB, POST_LIGHT, "red", `${stuck} campaign post(s) should not go out, and Buffer did not let us take them back. Delete them in Buffer now; we keep trying.`, "health-lights");
  } else if (held && last) {
    const fix = fixFor("POST_HELD");
    await setHealth(env.DB, POST_LIGHT, "yellow", `${held} campaign post(s) were taken off: ${last.reason} ${fix.fix}`, fix.guide);
  }
  if (held || stuck) log.warn("clipping.posts_held", { held, stuck });
  return held;
}

// ---------------------------------------------------------------- Do it for me

export const AUTO_KEY = "clipping.do_it_for_me";

/**
 * Do it for me (owner, 11 Dec 2026: "do it for me for clipping ... just make it go thru proper gates
 * (multiple)"): ON by default (coordinator, 11 Dec 2026: her words and the repo's "every Settings switch
 * defaults ON" lock), unless the registry says false or she taps it off; nothing runs while Clipping
 * itself is off (the tab off, or the master switch off).
 */
export async function autoOn(env: Env): Promise<boolean> {
  return (await autoChosen(env)) && (await clippingRuns(env));
}

/** Her choice on the switch: the tap she stored, else the registry default (on unless it says false). */
export async function autoChosen(env: Env): Promise<boolean> {
  const cfg = clippingConfig(env);
  if (!cfg.on) return false;
  const stored = await getSetting<boolean | null>(env.DB, AUTO_KEY, null);
  return (stored ?? cfg.doItForMe) === true;
}

export async function setAuto(env: Env, on: boolean): Promise<boolean> {
  await setSetting(env.DB, AUTO_KEY, on === true);
  return autoOn(env);
}

export type BuyerVerdict = { fits: "yes" | "no" | "unsure"; reason: string };

/**
 * The buyer read: a model reads the campaign's rules as the brand paying for the clip would, and says
 * whether this clip meets them. Only a clear yes passes; a model that is down, answers in a shape we
 * cannot read, or cannot tell from what it is shown is "unsure", and an unsure clip is held.
 */
export async function buyerRead(env: Env, c: Pick<CampaignRow, "name" | "rules_text" | "platforms">, clip: Pick<ClipRow, "hook_text" | "caption" | "start_s" | "end_s" | "platforms">, llm?: LlmClient): Promise<BuyerVerdict> {
  if (!c.rules_text.trim()) return { fits: "unsure", reason: "The campaign has no rules written down to check the clip against." };
  try {
    // Her notes from the sent-out email feed this gate (worker/lib/clipNotes.ts).
    const notes = notesPrompt(await ownerNotes(env));
    const model = llm ?? (await getLlm(env));
    const r = await model.complete({
      system:
        'You are the brand paying for clips in a view campaign. Read the campaign rules and the facts about one clip, and say whether the clip meets every rule you can check from those facts. Reply with JSON only: {"fits": "yes" | "no" | "unsure", "reason": "one short sentence"}. Say "no" when a rule is broken. Say "unsure" when a rule needs something the facts do not show. The studio owner\'s notes, when given, count as rules too: a clip that does something she said never to do again is a "no".',
      user: `Campaign: ${c.name}\nRules:\n${c.rules_text.slice(0, 4000)}\n\n${notes ? `${notes}\n\n` : ""}Clip facts:\nLength: ${Math.round(clip.end_s - clip.start_s)} seconds\nChannels: ${parseJson<string[]>(clip.platforms, []).join(", ")}\nHook on screen: ${clip.hook_text}\nCaption: ${clip.caption}`,
      json: true,
      maxTokens: 400,
      accept: (t) => /"fits"/.test(t),
    });
    if (!r.ok) return { fits: "unsure", reason: "The AI checker did not answer, so the clip waits for you." };
    const m = r.text.match(/\{[\s\S]*\}/);
    const j = m ? (JSON.parse(m[0]) as { fits?: unknown; reason?: unknown }) : null;
    const fits = j && (j.fits === "yes" || j.fits === "no" || j.fits === "unsure") ? j.fits : null;
    const reason = typeof j?.reason === "string" ? j.reason.replace(/\s+/g, " ").trim().slice(0, 200) : "";
    if (!fits) return { fits: "unsure", reason: "The AI checker's answer could not be read, so the clip waits for you." };
    return { fits, reason: reason || (fits === "yes" ? "Meets the campaign's rules." : "The checker gave no reason.") };
  } catch {
    return { fits: "unsure", reason: "The AI checker could not be reached, so the clip waits for you." };
  }
}

/**
 * One clip through every gate, in order: rights, disclosure, the critic, the buyer read, the legal
 * line; then the same approve as her tap (which checks rights, disclosure and today's room again).
 * The first gate that fails holds the clip (it stays a draft for her) with its reason.
 */
/** One gate that passed, and why, in plain words: the sent-out email shows these (worker/lib/sentDigest.ts). */
export type GatePass = { gate: "rights" | "disclosure" | "critic" | "buyer" | "legal"; why: string };

export async function autoGates(env: Env, clip: ClipRow, llm?: LlmClient): Promise<{ ok: true; passed: GatePass[] } | Stopped> {
  const c = clip.campaign_id ? await getCampaign(env, clip.campaign_id) : null;
  // 1. rights (and the switch, and the campaign still open)
  const refused = await postRefusal(env, c);
  if (refused || !c) return refused ?? stopped("CLIP_GONE", "That clip's campaign is gone.");
  // 2. disclosure: the caption as cut must already lead with it (the cut puts it there)
  if (!hasDisclosure(clip.caption, c.disclosure)) return stopped("NO_DISCLOSURE", `The caption does not start with ${c.disclosure}.`);
  // 3. the critic's verdict on the finished clip
  if (clip.hidden) return stopped("CRITIC_HELD", `The quality check held it: ${clip.hidden_reason ?? "no reason given"}.`);
  // 4. the buyer read
  const b = await buyerRead(env, c, clip, llm);
  if (b.fits === "no") return stopped("BUYER_READ_NO", `It does not meet the campaign's rules: ${b.reason}`);
  if (b.fits !== "yes") return stopped("BUYER_READ_UNSURE", b.reason);
  // 5. the legal line: the studio's never-list, addresses and prices (shared/contentRules.ts)
  const rules = parseRules(env.CONTENT_RULES);
  const problems = [...textProblems(clip.hook_text, rules), ...textProblems(clip.caption, rules)];
  if (problems.length) return stopped("LEGAL_LINE", `Its words break the studio's rules: ${problems[0]}`);
  return {
    ok: true,
    passed: [
      { gate: "rights", why: `Written rights on file for ${c.name}.` },
      { gate: "disclosure", why: `The caption starts with ${c.disclosure}.` },
      { gate: "critic", why: "The quality check passed the finished clip." },
      { gate: "buyer", why: b.reason },
      { gate: "legal", why: "No words from the studio's never-list, no addresses, no prices." },
    ],
  };
}

/** Do it for me on a finished cut: each clip posts after every gate, or is held with its reason. Recorded either way. */
export async function autoPostCut(env: Env, clipIds: string[], llm?: LlmClient): Promise<{ posted: number; held: number }> {
  let posted = 0;
  let held = 0;
  if (!clipIds.length || !(await autoOn(env))) return { posted, held };
  for (const id of clipIds) {
    const clip = await clipRow(env, id);
    if (!clip || !clip.campaign_id) continue;
    const gates = await autoGates(env, clip, llm);
    const r = gates.ok ? await approveCampaignClip(env, id, "do-it-for-me") : gates;
    const out = r.ok ? { outcome: "posted", stop: null, reason: null, posts: r.posts.map((p) => p.id) } : { outcome: "held", stop: r.stop, reason: r.reason, posts: [] as string[] };
    const passed = gates.ok && r.ok ? gates.passed : [];
    await env.DB.prepare("INSERT OR REPLACE INTO clip_auto (id, clip_id, campaign_id, outcome, stop, reason, post_ids, gates) VALUES (?, ?, ?, ?, ?, ?, ?, ?)")
      .bind(newId("cau"), id, clip.campaign_id, out.outcome, out.stop, out.reason, JSON.stringify(out.posts), JSON.stringify(passed))
      .run();
    if (r.ok && r.posts.length) posted++;
    else held++;
  }
  log.info("clipping.auto", { posted, held });
  return { posted, held };
}

/**
 * Pull a campaign clip back (the sent-out email's link, or her tap): every post not yet out comes off
 * the calendar and out of Buffer, and the clip goes back to waiting for her. A post already out is
 * named: it is deleted on the platform itself.
 */
export async function pullBack(env: Env, id: string, client: Pick<BufferClient, "deletePost" | "getPost">, actor: string): Promise<{ ok: true; pulled: number; alreadyOut: Platform[] } | (Stopped & { status: 404 | 409 | 502 })> {
  const clip = await clipRow(env, id);
  if (!clip || clip.status === "deleted") return { ...stopped("CLIP_GONE", "That clip is gone."), status: 404 };
  if (!clip.campaign_id) return { ...stopped("NOT_A_CAMPAIGN_CLIP", "This clip is not from a clipping campaign."), status: 409 };
  const { results } = await env.DB.prepare(`SELECT id, platform, status, scheduled_at, buffer_post_id FROM posts WHERE clip_id = ? AND status IN ${ACTIVE_LIST}`).bind(id).all<{
    id: string;
    platform: Platform;
    status: string;
    scheduled_at: string;
    buffer_post_id: string | null;
  }>();
  let pulled = 0;
  const alreadyOut: Platform[] = [];
  for (const p of results) {
    if (p.status === "posted") {
      alreadyOut.push(p.platform);
      continue;
    }
    const taken = p.buffer_post_id ? await takeBack(client, p.buffer_post_id, p.scheduled_at) : "out";
    if (taken === "sent") {
      alreadyOut.push(p.platform);
      continue;
    }
    if (taken === "kept") return { ...stopped("BUFFER_REFUSED", TAKE_BACK_REFUSED), status: 502 };
    await env.DB.prepare("UPDATE posts SET status = 'unscheduled', buffer_post_id = NULL, error = ? WHERE id = ? AND buffer_post_id IS ?").bind("Pulled back", p.id, p.buffer_post_id).run();
    pulled++;
  }
  await env.DB.batch([
    env.DB.prepare("UPDATE clips SET status = 'draft', reviewed_at = NULL WHERE id = ? AND status = 'approved'").bind(id),
    env.DB.prepare("UPDATE clip_auto SET pulled_back_at = ? WHERE clip_id = ?").bind(nowIso(), id),
  ]);
  await recordEvent(env.DB, "clip.pulled_back", id, { pulled, already_out: alreadyOut.length }, actor);
  return { ok: true, pulled, alreadyOut };
}

/** Campaign clips for the Clipping tab (never in normal Review): waiting, approved, and what Do it for me did. */
export async function campaignClips(env: Env) {
  const { results } = await env.DB.prepare(
    `SELECT c.id, c.campaign_id, k.name AS campaign, c.status, c.hook_text, c.caption, c.start_s, c.end_s, c.hidden, c.hidden_reason, c.media_token, c.cover_r2_key,
            a.outcome AS auto_outcome, a.stop AS auto_stop, a.reason AS auto_reason, a.pulled_back_at
       FROM clips c JOIN clip_campaigns k ON k.id = c.campaign_id LEFT JOIN clip_auto a ON a.clip_id = c.id
      WHERE c.style_of IS NULL AND c.status IN ('draft', 'approved') ORDER BY c.created_at DESC LIMIT 100`,
  ).all<Record<string, unknown> & { id: string; media_token: string | null; cover_r2_key: string | null; hidden: number }>();
  // The player and cover go through the same /media/<token> links as Review (worker/routes/media.ts).
  return results.map(({ media_token, cover_r2_key, ...c }) => ({
    ...c,
    hidden: c.hidden === 1,
    media_url: media_token ? `/media/${media_token}` : null,
    cover_url: media_token && cover_r2_key ? `/media/${media_token}?cover=1` : null,
  }));
}
