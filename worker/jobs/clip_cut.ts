// Clipping, step 3 (owner, 11 Dec 2026): jobs/clipping.py cuts ONE campaign's long video into 9:16
// clips. This side gives the job only a campaign whose written rights record passes the gate, and
// trusts nothing it sends back: the campaign is the one the job was started for, its rights are
// checked again, every file must be this job's own and really in storage, and the caption's
// disclosure is put first here from the campaign row (never taken from the job). Clips land as
// drafts (nothing posts without approval); a clip the critic failed stays hidden with its reason.
import type { JobHandler } from "./registry";
import type { Env } from "../env";
import { getConnectionSecret } from "../lib/connections";
import { setHealth } from "../lib/db";
import { mediaToken, newId, nowIso } from "../lib/ids";
import { log } from "../lib/log";
import { contentRules } from "../lib/photoPosts";
import { fixFor, rightsGate, withDisclosure, type RightsKind } from "@shared/clipping";
import { autoPostCut } from "../lib/clipping";
import { notesPrompt, ownerNotes } from "../lib/clipNotes";
import { textProblems, type ContentRules } from "@shared/contentRules";

export const CUT_LIGHT = "Clipping cuts";
export const CLIP_CUT_STOPS = ["LINK_REFUSED", "DOWNLOAD_FAILED", "TOO_LONG", "NO_SPEECH", "MODEL_UNAVAILABLE", "NOTHING_FOUND"] as const;
const MAX_CLIPS = 12;
const LAYOUTS = ["face", "stack", "wide"];
const OPEN = ["found", "clipping"];

interface CampaignRow {
  id: string;
  name: string;
  source_url: string;
  rules_text: string;
  rights_kind: RightsKind | null;
  rights_text: string;
  rights_url: string;
  disclosure: string;
  platforms: string;
  status: string;
}

export interface ClipCutSpec {
  job_id: string;
  type: "clip_cut";
  llm_key: string | null;
  campaign: { id: string; name: string; source_url: string; rules_text: string };
  content_rules: ContentRules;
  clip_target: number;
  min_s: number;
  max_s: number;
  /** Her notes from the sent-out email (worker/lib/clipNotes.ts), as the prompt block; "" when none. */
  owner_notes: string;
}

async function campaign(env: Env, id: string | null): Promise<CampaignRow | null> {
  if (!id) return null;
  return env.DB.prepare("SELECT id, name, source_url, rules_text, rights_kind, rights_text, rights_url, disclosure, platforms, status FROM clip_campaigns WHERE id = ?")
    .bind(id)
    .first<CampaignRow>();
}

/** Why this campaign may not be cut now (null = it may). The same check at spec and at apply. */
export function cutRefusal(c: CampaignRow | null): string | null {
  if (!c) return "That campaign is gone.";
  if (!OPEN.includes(c.status)) return "That campaign is not open for clipping.";
  const gate = rightsGate({ kind: c.rights_kind, text: c.rights_text, url: c.rights_url });
  if (!gate.ok) return gate.reason;
  try {
    if (new URL(c.source_url).protocol !== "https:") return "The campaign's video link is not https.";
  } catch {
    return "The campaign has no video link.";
  }
  return null;
}

async function buildSpec(env: Env, jobId: string, refId: string | null): Promise<ClipCutSpec> {
  const c = await campaign(env, refId);
  const refused = cutRefusal(c);
  if (refused || !c) throw new Error(refused ?? "That campaign is gone.");
  return {
    job_id: jobId,
    type: "clip_cut",
    llm_key: await getConnectionSecret(env, "openrouter"),
    campaign: { id: c.id, name: c.name, source_url: c.source_url, rules_text: c.rules_text.slice(0, 4000) },
    content_rules: contentRules(env),
    clip_target: 6,
    min_s: 15,
    max_s: 60,
    owner_notes: notesPrompt(await ownerNotes(env)),
  };
}

const str = (v: unknown, max: number) => (typeof v === "string" ? v.replace(/\s+/g, " ").trim().slice(0, max) : "");
const fin = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);

export interface CleanCut {
  key: string;
  cover: string;
  start_s: number;
  end_s: number;
  hook: string;
  caption: string;
  layout: string;
  score: number;
  hidden: boolean;
  hidden_reason: string | null;
}

/** One clip from the job, or null. Files must sit in this job's own folder under the clip's own id. */
export function cleanCut(raw: unknown, jobId: string, rules: ContentRules, disclosure: string): CleanCut | null {
  if (!raw || typeof raw !== "object") return null;
  const r = raw as Record<string, unknown>;
  const id = typeof r.id === "string" && /^clp_[0-9a-f]{16}$/.test(r.id) ? r.id : null;
  if (!id || r.r2_key !== `jobs/${jobId}/${id}.mp4` || r.cover_r2_key !== `jobs/${jobId}/${id}.jpg`) return null;
  if (!fin(r.start_s) || !fin(r.end_s) || r.start_s < 0 || r.end_s <= r.start_s || r.end_s - r.start_s > 185) return null;
  const hook = str(r.hook, 60);
  const body = str(r.caption, 220);
  let hidden = r.hidden !== false; // anything but a plain false is hidden: an unsure verdict is never shown as passed
  let why = hidden ? str(r.hidden_reason, 200) || "the check could not finish, so it is held for a look" : null;
  // The studio's never-list, addresses and prices, checked again here (the job's words are not trusted).
  if (textProblems(hook, rules).length || textProblems(body, rules).length) {
    hidden = true;
    why = "its words break the studio's content rules";
  }
  const layout = typeof r.layout === "string" && LAYOUTS.includes(r.layout) ? r.layout : "wide";
  return {
    key: r.r2_key,
    cover: r.cover_r2_key,
    start_s: r.start_s,
    end_s: r.end_s,
    hook,
    caption: withDisclosure(body || hook, disclosure),
    layout,
    score: fin(r.score) ? Math.max(0, Math.min(1, r.score)) : 0,
    hidden,
    hidden_reason: hidden ? why : null,
  };
}

async function applyResult(env: Env, jobId: string, refId: string | null, result: unknown): Promise<void> {
  const r = (result && typeof result === "object" ? result : {}) as Record<string, unknown>;
  const c = await campaign(env, refId);
  // The result is for the campaign this job was started for, and that campaign may still be cut.
  const refused = r.campaign_id !== refId ? "The job answered for another campaign." : cutRefusal(c);
  if (refused || !c) {
    log.warn("clip_cut.refused", { why: refused ? "refused" : "gone" });
    const fix = fixFor("NOT_KEPT");
    await setHealth(env.DB, CUT_LIGHT, "yellow", `Clips were not kept: ${refused ?? "That campaign is gone."} ${fix.fix}`, fix.guide);
    return;
  }
  const stops = (Array.isArray(r.stops) ? r.stops : [])
    .map((s) => (s && typeof s === "object" ? (s as Record<string, unknown>) : {}))
    .filter((s) => (CLIP_CUT_STOPS as readonly string[]).includes(String(s.stop)))
    .map((s) => ({ stop: String(s.stop), note: str(s.note, 300) }));
  const rules = contentRules(env);
  const cuts: CleanCut[] = [];
  for (const raw of (Array.isArray(r.clips) ? r.clips : []).slice(0, MAX_CLIPS)) {
    const k = cleanCut(raw, jobId, rules, c.disclosure);
    if (k && (await env.FILES.head(k.key)) && (await env.FILES.head(k.cover))) cuts.push(k);
  }
  if (!cuts.length) {
    const note = stops[0]?.note || "No clip came back from the cut.";
    const fix = fixFor(stops[0]?.stop ?? "JOB_FAILED", "cut");
    await setHealth(env.DB, CUT_LIGHT, "yellow", `${note} ${fix.fix}`, fix.guide);
    log.info("clip_cut.apply", { clips: 0, stops: stops.length });
    return;
  }
  const now = nowIso();
  const dumpId = newId("dmp");
  const assetId = newId("ast");
  const dur = fin((r.source as Record<string, unknown> | undefined)?.duration) ? Number((r.source as Record<string, unknown>).duration) : null;
  const stmts = [
    env.DB.prepare("INSERT INTO dumps (id, door, notes, status, clips_made, created_at, dumped_at, ready_at) VALUES (?, 'new', ?, 'ready', ?, ?, ?, ?)").bind(
      dumpId,
      `Clipping: ${c.name}`.slice(0, 200),
      cuts.length,
      now,
      now,
      now,
    ),
    // The campaign's long video is never stored (only its clips are): its row says so.
    env.DB.prepare(
      "INSERT INTO assets (id, dump_id, file_name, mime_type, size_bytes, r2_key, upload_status, duration_s, raw_deleted_at) VALUES (?, ?, 'campaign video', 'video/mp4', 0, ?, 'uploaded', ?, ?)",
    ).bind(assetId, dumpId, `jobs/${jobId}/source.mp4`, dur, now),
  ];
  const clipIds = cuts.map(() => newId("clp"));
  for (const [i, k] of cuts.entries())
    stmts.push(
      env.DB.prepare(
        `INSERT INTO clips (id, asset_id, dump_id, start_s, end_s, recipe, hook_text, caption, platforms, score, r2_key, cover_r2_key, media_token, status, hidden, hidden_reason, look, campaign_id)
         VALUES (?, ?, ?, ?, ?, 'talking_head', ?, ?, ?, ?, ?, ?, ?, 'draft', ?, ?, 'karaoke', ?)`,
      ).bind(clipIds[i], assetId, dumpId, k.start_s, k.end_s, k.hook, k.caption, c.platforms, k.score, k.key, k.cover, mediaToken(), k.hidden ? 1 : 0, k.hidden_reason, c.id),
    );
  stmts.push(
    env.DB.prepare("UPDATE clip_campaigns SET last_cut_at = ?, status = CASE WHEN status = 'found' THEN 'clipping' ELSE status END, updated_at = ? WHERE id = ?").bind(now, now, c.id),
  );
  await env.DB.batch(stmts);
  const shown = cuts.filter((k) => !k.hidden).length;
  const allHeld = shown ? null : fixFor("ALL_HELD");
  await setHealth(
    env.DB,
    CUT_LIGHT,
    shown ? "green" : "yellow",
    `${shown} of ${cuts.length} clips passed every check${shown < cuts.length ? "; the rest are held with the reason" : ""}.${allHeld ? ` ${allHeld.fix}` : ""}`,
    allHeld?.guide ?? null,
  );
  log.info("clip_cut.apply", { clips: cuts.length, shown, stops: stops.length });
  // Do it for me (owner, 11 Dec 2026): only when that switch is on, each new clip goes through every
  // gate in order and posts, or is held with its reason. Off: they wait for her approve tap.
  await autoPostCut(env, clipIds);
}

async function onFailure(env: Env): Promise<void> {
  const fix = fixFor("JOB_FAILED");
  await setHealth(env.DB, CUT_LIGHT, "yellow", `Cutting a campaign's video did not finish; nothing was kept. ${fix.fix}`, fix.guide);
}

export const clipCutJob: JobHandler = { buildSpec, applyResult, onFailure };
