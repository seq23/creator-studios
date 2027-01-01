// Redo now (Creator Studio rebuild, phase 3; per-studio switch "calendarQueue"; shared/redoNow.ts):
// remake the cut, the caption, the hashtags or the voice over of a post that is already on the
// calendar, and keep its day and time. The post comes out of Buffer and waits as planned; the clip
// carries redo_now, which keeps the hourly run from taking the post off (its new words are pending)
// and from loading it before it is ready. The hold ends when the clip is ready again, or after a day.
import type { Env } from "../env";
import { parseJson, recordEvent } from "./db";
import { log } from "./log";
import { ALREADY_OUT, getBuffer, takeBack, TAKE_BACK_REFUSED } from "../services/buffer";
import { keptWords, REDO_HOLD_MS, type RedoPart } from "@shared/redoNow";
import { UNSURE_LOCK, unsureSend } from "./unansweredCreate";
import { clipForScript, draftScript, redoVoiceOver, voiceReady } from "./autoVoice";

export interface RedoResult {
  ok: boolean;
  status?: number;
  error?: string;
  started: RedoPart[];
  skipped: { part: RedoPart; reason: string }[];
}

/** Remake the asked parts of one queued post's clip; the post keeps its slot. */
export async function redoNow(env: Env, postId: string, parts: RedoPart[], actor: string): Promise<RedoResult> {
  const post = await env.DB.prepare("SELECT id, clip_id, status, buffer_post_id FROM posts WHERE id = ?").bind(postId).first<{ id: string; clip_id: string; status: string; buffer_post_id: string | null }>();
  if (!post) return { ok: false, status: 404, error: "That post is gone. Refresh the calendar.", started: [], skipped: [] };
  if (post.status === "posted") return { ok: false, status: 409, error: "This one already went out, so it cannot be made again.", started: [], skipped: [] };
  if (post.status === "unscheduled") return { ok: false, status: 409, error: "That post was taken off the calendar. Refresh the calendar.", started: [], skipped: [] };
  const clip = await env.DB.prepare("SELECT id, status, pending_look, words_pending, redo_now FROM clips WHERE id = ?").bind(post.clip_id).first<{ id: string; status: string; pending_look: string | null; words_pending: number; redo_now: string | null }>();
  if (!clip || clip.status === "deleted") return { ok: false, status: 404, error: "That clip is gone.", started: [], skipped: [] };
  if (clip.pending_look || clip.words_pending) return { ok: false, status: 409, error: "This post is already being made again. It will be ready in a few minutes.", started: [], skipped: [] };

  if (await unsureSend(env.DB, clip.id)) return { ok: false, status: 409, error: UNSURE_LOCK, started: [], skipped: [] };

  // Every post of this clip that sits in Buffer comes back to planned on its own day and time.
  const { results: loaded } = await env.DB.prepare("SELECT id, scheduled_at, buffer_post_id FROM posts WHERE clip_id = ? AND status = 'in_buffer'").bind(clip.id).all<{ id: string; scheduled_at: string; buffer_post_id: string | null }>();
  for (const l of loaded) {
    const taken = l.buffer_post_id ? await takeBack(await getBuffer(env), l.buffer_post_id, l.scheduled_at) : "out";
    if (taken === "sent") return { ok: false, status: 409, error: ALREADY_OUT, started: [], skipped: [] };
    if (taken === "kept") {
      log.warn("redo_now.buffer_delete_failed");
      return { ok: false, status: 502, error: TAKE_BACK_REFUSED, started: [], skipped: [] };
    }
    await env.DB.prepare("UPDATE posts SET status = 'planned', buffer_post_id = NULL WHERE id = ? AND buffer_post_id IS ?").bind(l.id, l.buffer_post_id).run();
  }
  await env.DB.prepare("UPDATE posts SET status = 'planned', error = NULL, retries = 0 WHERE id = ? AND status = 'failed'").bind(post.id).run();

  const keep = keptWords(parts);
  await env.DB.prepare("UPDATE clips SET redo_now = ?, redo_keep = ? WHERE id = ?").bind(JSON.stringify({ parts, at: new Date().toISOString() }), JSON.stringify(keep), clip.id).run();

  const started: RedoPart[] = [];
  const skipped: RedoResult["skipped"] = [];
  const words = parts.includes("caption") || parts.includes("hashtags");
  if (parts.includes("cut")) {
    const { startAgain, rerenderRow } = await import("../routes/clips");
    const row = await rerenderRow(env, clip.id);
    // Without new words asked for, the new cut keeps the caption and hashtags it has.
    if (!words) await env.DB.prepare("UPDATE clips SET keep_words_on_again = 1 WHERE id = ?").bind(clip.id).run();
    const r = await startAgain(env, clip.id, row, "", [], actor);
    if (r.ok) started.push("cut", ...parts.filter((p): p is RedoPart => p === "caption" || p === "hashtags"));
    else {
      await env.DB.prepare("UPDATE clips SET keep_words_on_again = 0 WHERE id = ?").bind(clip.id).run();
      skipped.push({ part: "cut", reason: r.error ?? "The new cut could not start." });
    }
  } else if (words) {
    // New words only: the words pass writes them and leaves what redo_keep names as it is.
    await env.DB.prepare("UPDATE clips SET words_pending = 1, words_tries = 0, words_tried_at = NULL WHERE id = ?").bind(clip.id).run();
    started.push(...parts.filter((p): p is RedoPart => p === "caption" || p === "hashtags"));
  }
  if (parts.includes("voice")) {
    const cutStarted = started.includes("cut");
    if (!(await voiceReady(env))) skipped.push({ part: "voice", reason: "Record your voice first, on Voice overs, or pick a stock voice in Settings → Sound." });
    else if (cutStarted) {
      // The new cut drops the old voice over when it lands, so the new one is made for the new cut then.
      await env.DB.prepare("UPDATE clips SET redo_now = json_set(redo_now, '$.voice_after', json('true')) WHERE id = ?").bind(clip.id).run();
      started.push("voice");
    } else {
      const target = await clipForScript(env, clip.id);
      const script = target ? await draftScript(env, target) : "";
      const r = script ? await redoVoiceOver(env, clip.id, script) : { batch: null };
      if (r.batch) started.push("voice");
      else skipped.push({ part: "voice", reason: "The voice over could not start. Try again in a minute." });
    }
  }
  if (!started.length) {
    await env.DB.prepare("UPDATE clips SET redo_now = NULL, redo_keep = NULL WHERE id = ?").bind(clip.id).run();
    return { ok: false, status: 409, error: skipped[0]?.reason ?? "Nothing could be made again.", started, skipped };
  }
  await recordEvent(env.DB, "post.redo_now", post.id, { parts: started, skipped: skipped.length }, actor);
  log.info("redo_now.started", { parts: started.length, skipped: skipped.length });
  return { ok: true, started, skipped };
}

/**
 * The hourly run lets go of every redo that is finished (nothing pending on the clip and no voice
 * over mixing) or older than a day, so the post goes back to the usual rules. Returns how many.
 */
export async function releaseRedoHolds(env: Env, now = Date.now()): Promise<number> {
  const stale = new Date(now - REDO_HOLD_MS).toISOString();
  const r = await env.DB.prepare(
    `UPDATE clips SET redo_now = NULL, redo_keep = CASE WHEN words_pending = 1 THEN redo_keep ELSE NULL END
     WHERE redo_now IS NOT NULL AND (
       (pending_look IS NULL AND words_pending = 0 AND NOT EXISTS (SELECT 1 FROM narrations n WHERE n.clip_id = clips.id AND (n.mix_status = 'mixing' OR COALESCE(n.status, '') IN ('queued', 'generating'))))
       OR json_extract(redo_now, '$.at') < ?)`,
  )
    .bind(stale)
    .run();
  return Number(r.meta?.changes ?? 0);
}

/**
 * Redo now with a new cut and a new voice over: once the new cut (and its words) are in, the voice
 * over is made for it. Runs once: the flag goes before the voice over starts. True when it started.
 */
export async function voiceAfterRedo(env: Env, clipId: string): Promise<boolean> {
  const row = await env.DB.prepare("SELECT redo_now FROM clips WHERE id = ?").bind(clipId).first<{ redo_now: string | null }>();
  if (!parseJson<{ voice_after?: boolean }>(row?.redo_now ?? null, {}).voice_after) return false;
  await env.DB.prepare("UPDATE clips SET redo_now = json_remove(redo_now, '$.voice_after') WHERE id = ? AND redo_now IS NOT NULL").bind(clipId).run();
  try {
    if (!(await voiceReady(env))) return false;
    const target = await clipForScript(env, clipId);
    const script = target ? await draftScript(env, target) : "";
    const r = script ? await redoVoiceOver(env, clipId, script) : { batch: null };
    if (!r.batch) log.warn("redo_now.voice_failed");
    return !!r.batch;
  } catch {
    log.warn("redo_now.voice_failed");
    return false;
  }
}
