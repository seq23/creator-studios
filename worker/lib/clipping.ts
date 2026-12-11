// Clipping in the Worker (shared/clipping.ts has the pure rules). The master switch, the campaign
// card (rights record, disclosure, rules shown before clipping), the ranked list and the money view.
// Every path that would clip asks rightsGate first; nothing runs while the switch is off.
import type { Env } from "../env";
import { getSetting, parseJson, setSetting } from "./db";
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
  type CampaignFacts,
  type ClippingConfig,
  type RightsKind,
} from "@shared/clipping";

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

/** Can this campaign be clipped now? The rights gate, the switch, and its rules shown first. */
export async function canClip(env: Env, c: CampaignRow, hands_off = false): Promise<{ ok: true } | { ok: false; reason: string }> {
  if (!(await clippingRuns(env))) return { ok: false, reason: "Clipping is switched off. Turn it on at the top of this page." };
  const gate = rightsGate({ kind: c.rights_kind, text: c.rights_text, url: c.rights_url });
  if (!gate.ok) return gate;
  if (!c.source_url) return { ok: false, reason: "Add the link to the video you will clip." };
  if (!hands_off && !c.rules_seen_at) return { ok: false, reason: "Read the campaign's rules first." };
  if (c.status === "dead" || c.status === "dismissed") return { ok: false, reason: "This campaign has ended or been set aside." };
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
    };
    const r = rankCampaign(facts, perDay, now);
    await env.DB.prepare("UPDATE clip_campaigns SET score = ?, expected_per_day = ?, score_why = ?, status = CASE WHEN ? THEN 'dead' ELSE status END, updated_at = ? WHERE id = ?")
      .bind(r.score, r.expectedPerDay, JSON.stringify(r.why), r.dead ? 1 : 0, nowIso(), c.id)
      .run();
  }
}

/** The money view: estimates today, this week and per campaign (never a promise, never held here). */
export async function moneyView(env: Env, now = Date.now()) {
  const day = new Date(now).toISOString().slice(0, 10);
  const weekAgo = new Date(now - 7 * 86_400_000).toISOString();
  const { results } = await env.DB.prepare(
    `SELECT k.id AS cid, k.name, k.rate_per_1k, k.cap_per_clip, p.id AS pid, p.posted_at,
            COALESCE((SELECT m.views FROM metrics m WHERE m.post_id = p.id ORDER BY m.captured_at DESC LIMIT 1), 0) AS views
       FROM clip_campaigns k JOIN clips c ON c.campaign_id = k.id JOIN posts p ON p.clip_id = c.id
      WHERE p.status = 'posted' AND k.is_test = 0`,
  ).all<{ cid: string; name: string; rate_per_1k: number | null; cap_per_clip: number | null; pid: string; posted_at: string | null; views: number }>();
  const per = new Map<string, { id: string; name: string; clips: number; views: number; estimate: number }>();
  let today = 0;
  let week = 0;
  for (const r of results) {
    const owed = owedEstimate(r.views, r.rate_per_1k ?? 0, r.cap_per_clip);
    const o = per.get(r.cid) ?? { id: r.cid, name: r.name, clips: 0, views: 0, estimate: 0 };
    o.clips++;
    o.views += r.views;
    o.estimate = Math.round((o.estimate + owed) * 100) / 100;
    per.set(r.cid, o);
    if (r.posted_at?.slice(0, 10) === day) today += owed;
    if (r.posted_at && r.posted_at >= weekAgo) week += owed;
  }
  const r2 = (n: number) => Math.round(n * 100) / 100;
  return { label: ESTIMATE_LABEL, today: r2(today), week: r2(week), campaigns: [...per.values()].sort((a, b) => b.estimate - a.estimate) };
}

/** The Clipping tab's data: the switch, the ranked campaigns (rights line on each), stops and money. */
export async function clippingHome(env: Env, now = Date.now()) {
  const cfg = clippingConfig(env);
  // Ranking depends on the clock (days left, ended): re-score on every read so an ended campaign
  // never shows as open with its old dollars a day.
  await rerank(env, now);
  const running = await clippingRuns(env);
  const { results } = await env.DB.prepare(
    "SELECT * FROM clip_campaigns WHERE status IN ('found', 'clipping', 'paused') ORDER BY expected_per_day DESC, created_at DESC LIMIT 50",
  ).all<CampaignRow>();
  const lastRun = await env.DB.prepare("SELECT ran_at, read_count, kept, dropped_no_rights, stops FROM clip_discovery_runs ORDER BY ran_at DESC LIMIT 1").first<{
    ran_at: string;
    read_count: number;
    kept: number;
    dropped_no_rights: number;
    stops: string;
  }>();
  return {
    on: cfg.on,
    running,
    doItForMe: cfg.doItForMe,
    campaigns: results.map((c) => ({ ...c, platforms: parseJson<string[]>(c.platforms, []), score_why: parseJson<string[]>(c.score_why, []) })),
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

/** Daily lane: re-score by the clock, then refresh the list (only while the switch is on). */
export async function dailyClipping(env: Env, now = Date.now()): Promise<void> {
  if (!clippingConfig(env).on) return;
  await rerank(env, now);
  if (!(await clippingRuns(env))) return;
  const r = await startDiscovery(env);
  log.info("clipping.daily", { started: r.ok && r.started });
}
