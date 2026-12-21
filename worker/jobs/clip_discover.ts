// Clipping discovery (owner, 11 Dec 2026: "i need a discovery engine that refreshes and shwos me good
// clipping opps"). jobs/clip_discover.py reads the marketplace's public pages and the free model's
// reading of each campaign; this side trusts none of it: every campaign is re-checked here (the
// licence sentence is the pinned one, its link is the marketplace's terms page, the footage quote is
// in the campaign's own text, the rights gate passes) before it is stored and ranked.
import type { JobHandler } from "./registry";
import type { Env } from "../env";
import { getConnectionSecret } from "../lib/connections";
import { parseJson, setHealth } from "../lib/db";
import { newId, nowIso } from "../lib/ids";
import { log } from "../lib/log";
import { PROFILE_IN_USE } from "../lib/profileInUse";
import { rerank } from "../lib/clipping";
import { CONTENT_REWARDS, DISCOVERY_STOPS, fixFor, quoteIsInSource, rightsGate } from "@shared/clipping";

export const DISCOVERY_LIGHT = "Clipping discovery";
const PLATFORMS = ["tiktok", "instagram", "youtube"];

export interface ClipDiscoverSpec {
  job_id: string;
  type: "clip_discover";
  llm_key: string | null;
  marketplace: typeof CONTENT_REWARDS;
  niche: { who: string; themes: string };
}

async function buildSpec(env: Env, jobId: string): Promise<ClipDiscoverSpec> {
  const row = await env.DB.prepare(`SELECT sections FROM brand_profile ${PROFILE_IN_USE}`).first<{ sections: string }>();
  const s = row ? parseJson<Record<string, string>>(row.sections, {}) : {};
  return {
    job_id: jobId,
    type: "clip_discover",
    llm_key: await getConnectionSecret(env, "openrouter"),
    marketplace: CONTENT_REWARDS,
    niche: { who: String(s.who ?? "").slice(0, 600), themes: String(s.themes ?? "").slice(0, 600) },
  };
}

const num = (v: unknown, lo: number, hi: number): number | null => (typeof v === "number" && Number.isFinite(v) && v >= lo && v <= hi ? v : null);
const str = (v: unknown, max: number) => (typeof v === "string" ? v.trim().slice(0, max) : "");
const https = (v: unknown) => {
  try {
    const u = new URL(String(v));
    return u.protocol === "https:" ? u.toString() : "";
  } catch {
    return "";
  }
};

export interface CleanCampaign {
  external_id: string;
  name: string;
  campaign_url: string;
  source_url: string;
  rate_per_1k: number;
  cap_per_clip: number | null;
  budget_total: number | null;
  budget_left: number | null;
  competitors: number | null;
  niche_fit: number | null;
  platforms: string[];
  rules_text: string;
}

/** One campaign from the job, or null when anything about its rights or source does not hold up here. */
export function cleanDiscovered(raw: unknown): CleanCampaign | null {
  if (!raw || typeof raw !== "object") return null;
  const c = raw as Record<string, unknown>;
  const id = str(c.external_id, 80);
  const rules = str(c.rules_text, 8000);
  if (!/^[A-Za-z0-9_-]{4,80}$/.test(id)) return null;
  // The rights record must be the marketplace's own licence sentence at its own terms page.
  if (c.rights_kind !== "campaign_grant" || c.rights_text !== CONTENT_REWARDS.grant || c.rights_url !== CONTENT_REWARDS.termsUrl) return null;
  if (!rightsGate({ kind: "campaign_grant", text: CONTENT_REWARDS.grant, url: CONTENT_REWARDS.termsUrl }).ok) return null;
  // The campaign's own words show it provides the footage, and the source is a link in those words.
  if (!quoteIsInSource(str(c.footage_quote, 300), rules)) return null;
  const source = https(c.source_url);
  if (!source || !rules.includes(String(c.source_url))) return null;
  const campaignUrl = CONTENT_REWARDS.origin + CONTENT_REWARDS.campaignPath + id;
  const rate = num(c.rate_per_1k, 0.01, 1000);
  if (rate == null) return null;
  const platforms = Array.isArray(c.platforms) ? PLATFORMS.filter((p) => (c.platforms as unknown[]).includes(p)) : [];
  if (!platforms.length) return null;
  return {
    external_id: id,
    name: str(c.name, 120) || "Campaign",
    campaign_url: campaignUrl,
    source_url: source,
    rate_per_1k: rate,
    cap_per_clip: num(c.cap_per_clip, 0.01, 1_000_000),
    budget_total: num(c.budget_total, 0, 100_000_000),
    budget_left: num(c.budget_left, 0, 100_000_000),
    competitors: typeof c.competitors === "number" && Number.isInteger(c.competitors) && c.competitors >= 0 ? c.competitors : null,
    niche_fit: num(c.niche_fit, 0, 1),
    platforms,
    rules_text: rules,
  };
}

type Stop = { source: string; stop: string; note: string };

async function applyResult(env: Env, _jobId: string, _refId: string | null, result: unknown): Promise<void> {
  const r = (result && typeof result === "object" ? result : {}) as Record<string, unknown>;
  const practice = r.practice === true;
  const list = Array.isArray(r.campaigns) ? r.campaigns : [];
  const clean = list.map(cleanDiscovered).filter((c): c is CleanCampaign => !!c);
  const stops: Stop[] = (Array.isArray(r.stops) ? r.stops : [])
    .map((s) => s as Record<string, unknown>)
    .filter((s) => (DISCOVERY_STOPS as readonly string[]).includes(String(s.stop)))
    .map((s) => ({ source: CONTENT_REWARDS.marketplace, stop: String(s.stop), note: str(s.note, 240) }));
  const refusedHere = list.length - clean.length;
  if (refusedHere > 0) stops.push({ source: CONTENT_REWARDS.marketplace, stop: "NOTHING_FOUND", note: `${refusedHere} campaign(s) did not hold up to the rights check here and were left out.` });

  for (const c of clean) {
    await env.DB.prepare(
      `INSERT INTO clip_campaigns (id, name, campaign_url, source_url, origin, marketplace, external_id, rate_per_1k, cap_per_clip, budget_total, budget_left,
         competitors, niche_fit, rules_text, rights_kind, rights_text, rights_url, disclosure, platforms, is_test, status)
       VALUES (?, ?, ?, ?, 'discovered', ?, ?, ?, ?, ?, ?, ?, ?, ?, 'campaign_grant', ?, ?, '#ad', ?, ?, 'found')
       ON CONFLICT (marketplace, external_id) DO UPDATE SET name = excluded.name, source_url = excluded.source_url, rate_per_1k = excluded.rate_per_1k,
         cap_per_clip = excluded.cap_per_clip, budget_total = excluded.budget_total, budget_left = excluded.budget_left, competitors = excluded.competitors,
         niche_fit = excluded.niche_fit, rules_text = excluded.rules_text, rights_text = excluded.rights_text, rights_url = excluded.rights_url,
         platforms = excluded.platforms, status = CASE WHEN clip_campaigns.status = 'dead' THEN 'found' ELSE clip_campaigns.status END, updated_at = ?`,
    )
      .bind(
        newId("cmp"),
        c.name,
        c.campaign_url,
        c.source_url,
        CONTENT_REWARDS.marketplace,
        c.external_id,
        c.rate_per_1k,
        c.cap_per_clip,
        c.budget_total,
        c.budget_left,
        c.competitors,
        c.niche_fit,
        c.rules_text,
        CONTENT_REWARDS.grant,
        CONTENT_REWARDS.termsUrl,
        JSON.stringify(c.platforms),
        practice ? 1 : 0,
        nowIso(),
      )
      .run();
  }

  const codes = new Set(stops.map((s) => s.stop));
  // The licence sentence is gone: nothing from that marketplace is clipped until it is back.
  if (codes.has("TERMS_CHANGED"))
    await env.DB.prepare("UPDATE clip_campaigns SET status = 'paused', updated_at = ? WHERE origin = 'discovered' AND marketplace = ? AND status IN ('found', 'clipping')")
      .bind(nowIso(), CONTENT_REWARDS.marketplace)
      .run();
  // A campaign no longer on a list that WAS read has closed. An unread list never ends anything.
  const seen = Array.isArray(r.seen_ids) ? r.seen_ids.filter((x): x is string => typeof x === "string").slice(0, 500) : [];
  if (seen.length && !codes.has("LIST_UNREADABLE") && !codes.has("ROBOTS_DISALLOW")) {
    const { results } = await env.DB.prepare("SELECT id, external_id FROM clip_campaigns WHERE origin = 'discovered' AND marketplace = ? AND status IN ('found', 'clipping')")
      .bind(CONTENT_REWARDS.marketplace)
      .all<{ id: string; external_id: string }>();
    for (const row of results.filter((x) => !seen.includes(x.external_id)))
      await env.DB.prepare("UPDATE clip_campaigns SET status = 'dead', updated_at = ? WHERE id = ?").bind(nowIso(), row.id).run();
  }

  const read = typeof r.read_count === "number" && r.read_count >= 0 ? Math.floor(r.read_count) : 0;
  const dropped = (typeof r.dropped_no_rights === "number" && r.dropped_no_rights >= 0 ? Math.floor(r.dropped_no_rights) : 0) + refusedHere;
  const unread = typeof r.unread === "number" && r.unread >= 0 ? Math.min(Math.floor(r.unread), 500) : 0;
  await env.DB.prepare("INSERT INTO clip_discovery_runs (id, read_count, kept, dropped_no_rights, stops, unread) VALUES (?, ?, ?, ?, ?, ?)")
    .bind(newId("cdr"), read, clean.length, dropped, JSON.stringify(stops), unread)
    .run();
  await rerank(env);
  const hard = stops.find((s) => s.stop !== "NOTHING_FOUND");
  const fix = hard ? fixFor(hard.stop) : null;
  await setHealth(
    env.DB,
    DISCOVERY_LIGHT,
    hard ? "yellow" : "green",
    hard && fix ? `${hard.note} ${fix.fix}` : `Read ${read} campaigns; ${clean.length} grant clipping rights in writing and are shown.`,
    fix?.guide ?? null,
  );
  log.info("clip_discover.apply", { read, kept: clean.length, dropped, stops: stops.length });
}

async function onFailure(env: Env): Promise<void> {
  const note = "Finding campaigns did not finish; it tries again at the next refresh. The list shows the last ones found.";
  await env.DB.prepare("INSERT INTO clip_discovery_runs (id, stops) VALUES (?, ?)")
    .bind(newId("cdr"), JSON.stringify([{ source: CONTENT_REWARDS.marketplace, stop: "LIST_UNREADABLE", note }]))
    .run();
  const fix = fixFor("JOB_FAILED");
  await setHealth(env.DB, DISCOVERY_LIGHT, "yellow", `${note} ${fix.fix}`, fix.guide);
}

/** Practice mode: two sample campaigns, marked test (never in the money view). */
async function fakeRun(): Promise<unknown> {
  const mk = (i: number, rate: number, left: number) => {
    const src = `https://www.youtube.com/@sample-show-${i}`;
    return {
      external_id: `practice-${i}`,
      name: `TEST practice campaign ${i}`,
      rate_per_1k: rate,
      cap_per_clip: 500,
      budget_total: 10000,
      budget_left: left,
      competitors: 40 * i,
      niche_fit: 0.6,
      platforms: ["tiktok", "instagram", "youtube"],
      rules_text: `Get paid to clip the Sample Show. Clip from: ${src}`,
      footage_quote: "Get paid to clip the Sample Show",
      source_url: src,
      rights_kind: "campaign_grant",
      rights_text: CONTENT_REWARDS.grant,
      rights_url: CONTENT_REWARDS.termsUrl,
    };
  };
  return { practice: true, read_count: 2, campaigns: [mk(1, 1, 8000), mk(2, 0.5, 20000)], seen_ids: ["practice-1", "practice-2"], dropped_no_rights: 0, stops: [] };
}

export const clipDiscoverJob: JobHandler = { buildSpec, applyResult, onFailure, fakeRun };
