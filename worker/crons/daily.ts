// Daily lane: supply monitor ("Time to dump" email), her originals' clean-up (worker/lib/retention.ts:
// RAW_RETENTION_DAYS after their clips are ready, emailed 14 and 3 days ahead), retention (public links 30 days after posting; rejected clips are never cleared, they wait in the bin), the day-358 storage rules
// (posted clip files after 30 days unless in the kit, drafts after 60 days with the Home warning
// first, the hard budget), the Storage light from every file, tidy (archive, never delete),
// health recheck, the Voice · ElevenLabs light.
import type { Env } from "../env";
import { runwayLow, runwayWeeks, weeklyNeed } from "../domain/runway";
import { setHealth } from "../lib/db";
import { log } from "../lib/log";
import { readSettings } from "../routes/settings";
import { emailFrame, sendEmail } from "../services/email";
import { serviceHealthRows } from "./buffer-sync";
import { recheckElevenLabs } from "../lib/premiumVoice";
import { fullVideoRetention } from "../lib/fullVideo";
import { clipFileRules, enforceBudget, measureStorage, storageHealth, tidyDaily } from "../lib/storage";
import { CLIP_RETENTION_AFTER_POST_DAYS, TIME_TO_DUMP_REPEAT_DAYS } from "@shared/constants";
import { continueMove } from "../lib/moveFiles";
import { originalsRetention, RETENTION_LIGHT } from "../lib/retention";

export async function dailyMaintenance(env: Env): Promise<void> {
  await supplyMonitor(env);
  await retention(env);
  // Her originals: warned by email, then cleared (never a kept dump or one still being cut). A crash
  // turns its light red so it is seen on the health board, and the rest of the lane still runs.
  await originalsRetention(env).catch(async (e) => {
    log.error("file_retention.failed", { err: e instanceof Error ? e.name : "error" });
    await setHealth(env.DB, RETENTION_LIGHT, "red", "The daily file clean-up stopped with an error. Nothing was cleared; it tries again tomorrow.", "storage-and-tidy");
  });
  // Full videos for YouTube: gone 7 days after posting, or 14 days unapproved (warned on Home first).
  await fullVideoRetention(env);
  // Day 358 (docs/reviews/2026-09-26-day-358.md): measure every file, clear what the rules say
  // (warning first for anything unposted), hold the 9 GB budget, then the light from the truth.
  await measureStorage(env);
  await clipFileRules(env);
  await enforceBudget(env);
  await storageHealth(env);
  // A "Move my files" she started carries on by itself, a few files a day at least; it never starts one.
  await continueMove(env).catch((e) => log.error("move.daily_failed", { err: e instanceof Error ? e.name : "error" }));
  await tidyDaily(env);
  // Email + job runner + clip cutting lights exist from the first day, before any hourly run.
  await serviceHealthRows(env);
  // Voice · ElevenLabs: grey not connected, green ok, yellow low credits (< 10% left) or no
  // cloning on her plan, red key refused. One read of her plan a day.
  await recheckElevenLabs(env);
}

export async function supplyMonitor(env: Env) {
  const s = await readSettings(env);
  const approved = (await env.DB.prepare("SELECT COUNT(*) AS n FROM clips WHERE status = 'approved' AND id NOT IN (SELECT clip_id FROM posts WHERE status IN ('posted','in_buffer','planned'))").first<{ n: number }>())?.n ?? 0;
  const low = runwayLow(approved, s.weekly_caps, s.runway_threshold_weeks);
  const weeks = runwayWeeks(approved, weeklyNeed(s.weekly_caps));
  await setHealth(env.DB, "Runway", low ? "yellow" : "green", `${Number.isFinite(weeks) ? weeks : "∞"} weeks of approved clips`, low ? "dump-new-footage" : null);
  if (!low) return;

  // At most every 3 days, and only after a dump since the last one (21 Dec 2026: an idle studio got it again and again).
  const last = await env.DB.prepare("SELECT sent_at FROM emails_sent WHERE kind = 'time_to_dump' ORDER BY sent_at DESC LIMIT 1").first<{ sent_at: string }>();
  const lastDump = await env.DB.prepare("SELECT created_at FROM dumps WHERE status != 'uploading' ORDER BY created_at DESC LIMIT 1").first<{ created_at: string }>();
  if (last && new Date(last.sent_at).getTime() > Date.now() - TIME_TO_DUMP_REPEAT_DAYS * 86400_000) return;
  // An idle studio is nudged once, never again: only a dump since the last nudge (still low after cutting) earns another.
  if (last && !(lastDump && lastDump.created_at > last.sent_at)) return;
  if (last && lastDump && lastDump.created_at > last.sent_at) {
    // she dumped since the last nag: only nag again if still low after cutting
    const cutting = await env.DB.prepare("SELECT COUNT(*) AS n FROM dumps WHERE status IN ('queued','cutting','ready')").first<{ n: number }>();
    if ((cutting?.n ?? 0) > 0) return;
  }
  const brief = await env.DB.prepare("SELECT body FROM research_briefs WHERE status = 'approved' ORDER BY version DESC LIMIT 1").first<{ body: string }>();
  let shots: string[] = [];
  try {
    const body = brief ? (JSON.parse(brief.body) as { shot_list?: { text: string }[] }) : null;
    shots = (body?.shot_list ?? []).slice(0, 3).map((c) => c.text);
  } catch {
    shots = [];
  }
  const lines = [
    `You have about ${Number.isFinite(weeks) ? weeks : 0} weeks of approved clips left (${approved} clips).`,
    shots.length ? "What to film next:" : "Film anything you like and dump it; the cutter does the rest.",
    ...shots.map((t, i) => `${i + 1}. ${t}`),
  ];
  const { html, text } = emailFrame("Time to dump some footage", lines, { label: "Open Dump", url: `${env.PUBLIC_BASE_URL}/dump` });
  await sendEmail(env, { kind: "time_to_dump", to: s.notify_emails, subject: "Time to dump: under 2 weeks of clips left", html, text });
}

async function retention(env: Env) {
  const now = Date.now();

  // Rejected clips are never cleared here (owner's ruling, 13 Nov 2026): they wait in the Rejected
  // bin until she taps "Delete for good" or "Empty the bin" (worker/routes/bin.ts).

  const postCutoff = new Date(now - CLIP_RETENTION_AFTER_POST_DAYS * 86400_000).toISOString();
  const { results: posted } = await env.DB.prepare(
    "SELECT c.id, c.r2_key FROM clips c WHERE c.status = 'approved' AND c.media_token IS NOT NULL AND NOT EXISTS (SELECT 1 FROM posts p WHERE p.clip_id = c.id AND p.status IN ('planned','in_buffer')) AND EXISTS (SELECT 1 FROM posts p WHERE p.clip_id = c.id AND p.status = 'posted') AND (SELECT MAX(posted_at) FROM posts p WHERE p.clip_id = c.id) < ? LIMIT 100",
  )
    .bind(postCutoff)
    .all<{ id: string; r2_key: string }>();
  // Clips in her media kit showcase (the published version or her draft) keep their link: the
  // kit embeds them through /media/<token>, and clearing it emptied the showcase 30 days after
  // posting (review K2, docs/reviews/2026-09-25-mediakit-deals.md).
  const kit = await env.DB.prepare("SELECT draft FROM media_kit WHERE id = 1").first<{ draft: string | null }>();
  const pub = await env.DB.prepare("SELECT content FROM media_kit_versions ORDER BY version DESC LIMIT 1").first<{ content: string }>();
  const keep = new Set<string>([...showcaseIds(kit?.draft ?? null), ...showcaseIds(pub?.content ?? null)]);
  let kept = 0;
  for (const cl of posted) {
    if (keep.has(cl.id)) {
      kept++;
      continue;
    }
    // keep the file for stats; the public media link expires (section 13)
    await env.DB.prepare("UPDATE clips SET media_token = NULL WHERE id = ?").bind(cl.id).run();
  }
  log.info("retention", { expired_links: posted.length - kept, kit_kept: kept });
}

/** Clip ids in a kit's showcase (draft JSON, published content JSON, or a pre-versions kit's featured list). */
export function showcaseIds(json: string | null): string[] {
  if (!json) return [];
  try {
    const v = JSON.parse(json) as { showcase?: unknown; featured_clip_ids?: unknown };
    const list = Array.isArray(v.showcase) ? v.showcase : Array.isArray(v.featured_clip_ids) ? v.featured_clip_ids : [];
    return list.map(String);
  } catch {
    return [];
  }
}
