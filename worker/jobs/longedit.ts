// Long-form YouTube editing's render job (jobs/longedit.py), Creator Studio rebuild phase 4, behind
// the per-studio upgrade "longEdit". NEVER the cutter, never 9:16 (validator `full-video-uncut`).
//
// The full-video job returns a plan (which stretches to keep, an optional hook). applyFullResult
// keeps the whole copy as the Review item and calls startEdit, which splits the plan into parts of
// at most PART_MAX_S of kept video and dispatches one `longedit` job per part (ref
// "<dumpId>/p<n>"), so no single job holds a long video's whole render. With more than one part, a
// last job joins them (ref "<dumpId>/join"). When the edited file is in storage, the Review item
// plays and posts it, unless she picked the whole video; she can switch either way in Review.
// The whole copy is never deleted here: it goes with the clip (worker/lib/fullVideo.ts retention).
import type { JobHandler } from "./registry";
import type { Env } from "../env";
import { log } from "../lib/log";
import { parseJson, recordEvent } from "../lib/db";
import { unb64 } from "../lib/crypto";
import { dispatchJob } from "../services/github";
import { bufferCanTake, composeDescription, draftChapters, type FullVideoDetails, type Segment } from "../domain/fullVideo";
import { playOrder, retime, splitParts, total, type EditPlan, type EditState, type Range, type WholeState } from "@shared/longEdit";
import { FAKE_MP4_B64 } from "./cut";
import { fullClipId, fullVideoKey } from "./fullvideo";

export const editKey = (dumpId: string, clipId: string) => `full/${dumpId}/${clipId}-edit.mp4`;
export const partKey = (dumpId: string, clipId: string, n: number) => `full/${dumpId}/${clipId}-p${n}.mp4`;

/** Full-video details with the edit's state (clips.youtube). */
export type DetailsWithEdit = FullVideoDetails & { edit?: EditState; whole?: WholeState };

/** "<dumpId>/p3" or "<dumpId>/join". */
export function parseRef(ref: string | null): { dumpId: string; part: number | null } | null {
  const m = /^([A-Za-z0-9_]{1,64})\/(?:p(\d{1,3})|(join))$/.exec(ref ?? "");
  if (!m) return null;
  return { dumpId: m[1], part: m[3] ? null : Number(m[2]) };
}

async function row(env: Env, dumpId: string) {
  const id = fullClipId(dumpId);
  const r = await env.DB.prepare("SELECT id, status, youtube, r2_key FROM clips WHERE id = ? AND full_video = 1").bind(id).first<{ id: string; status: string; youtube: string | null; r2_key: string }>();
  return r ? { ...r, details: parseJson<DetailsWithEdit | null>(r.youtube, null) } : null;
}

/**
 * Called by applyFullResult with the checked plan: the edit's state on the Review item and one job
 * per part. Chapters for the edited timeline are made now, from what she said, moved to match the cuts.
 */
export async function startEdit(env: Env, dumpId: string, plan: EditPlan, withHook: boolean, segments: Segment[]): Promise<{ parts: number }> {
  const r = await row(env, dumpId);
  if (!r?.details) return { parts: 0 };
  const clipId = r.id;
  const ranges = playOrder(plan, withHook);
  const hook = withHook ? plan.hook : null;
  const planned = total(ranges);
  const parts = splitParts(ranges);
  const final = editKey(dumpId, clipId);
  const edit: EditState = {
    status: "rendering",
    pick: "edited",
    ranges,
    hook: !!hook,
    removed_s: plan.removed_s,
    reasons: plan.reasons,
    parts: parts.map((p, i) => ({ ranges: p, key: parts.length === 1 ? final : partKey(dumpId, clipId, i), done: 0 })),
    key: final,
    duration_s: Math.round(planned * 100) / 100,
    size_bytes: 0,
    chapters: draftChapters(retime(segments, ranges, hook), planned),
    note: null,
  };
  const d: DetailsWithEdit = { ...r.details, edit, whole: { key: fullVideoKey(dumpId, clipId), duration_s: r.details.duration_s, size_bytes: r.details.size_bytes, chapters: r.details.chapters } };
  await env.DB.prepare("UPDATE clips SET youtube = ? WHERE id = ?").bind(JSON.stringify(d), clipId).run();
  for (let i = 0; i < parts.length; i++) await dispatchJob(env, "longedit", `${dumpId}/p${i}`);
  await recordEvent(env.DB, "longedit.started", dumpId, { parts: parts.length, stretches: ranges.length, removed: Math.round(plan.removed_s), hook: !!hook });
  log.info("longedit.start", { parts: parts.length, stretches: ranges.length });
  return { parts: parts.length };
}

export async function buildEditSpec(env: Env, jobId: string, ref: string | null) {
  const p = parseRef(ref);
  if (!p) throw new Error("not a long edit job");
  const r = await row(env, p.dumpId);
  const edit = r?.details?.edit;
  if (!r || !edit) throw new Error("the edit is gone");
  if (p.part === null) return { job_id: jobId, type: "longedit", mode: "join", dump_id: p.dumpId, part_keys: edit.parts.map((x) => x.key), output_key: edit.key };
  const part = edit.parts[p.part];
  if (!part) throw new Error("no such part");
  return { job_id: jobId, type: "longedit", mode: "part", dump_id: p.dumpId, source_key: fullVideoKey(p.dumpId, r.id), ranges: part.ranges, output_key: part.key };
}

/** The job's answer, checked: its own file, a real size and length. */
export function parseEditResult(result: unknown, expectKey: string): { width: number; height: number; duration: number; size: number } {
  const e = ((result ?? {}) as { edited?: { key?: string; width?: number; height?: number; duration_s?: number; size_bytes?: number } }).edited;
  if (e?.key !== expectKey) throw new Error("edit result is not for this part");
  const out = { width: Number(e.width), height: Number(e.height), duration: Number(e.duration_s), size: Number(e.size_bytes) };
  if (!(out.width > 0 && out.height > 0 && out.duration > 0 && out.size > 0)) throw new Error("edit result has no size");
  return out;
}

/** Switch the Review item to a version: its file, length, size, chapters and description. Pure on details. */
export function useVersion(d: DetailsWithEdit, version: "edited" | "whole"): { details: DetailsWithEdit; key: string } | null {
  if (!d.whole) return null;
  if (version === "edited" && d.edit?.status !== "ready") return null;
  const v = version === "edited" ? d.edit! : d.whole;
  const details: DetailsWithEdit = {
    ...d,
    duration_s: v.duration_s,
    size_bytes: v.size_bytes,
    chapters: v.chapters,
    handoff: !bufferCanTake({ width: d.width, height: d.height, duration_s: v.duration_s }),
    edit: d.edit ? { ...d.edit, pick: version } : d.edit,
  };
  return { details, key: v.key };
}

async function finish(env: Env, dumpId: string, m: { width: number; height: number; duration: number; size: number }): Promise<void> {
  const r = await row(env, dumpId);
  const d = r?.details;
  if (!r || !d?.edit) return;
  if (m.width !== d.width || m.height !== d.height) throw new Error("the edit changed the video's size");
  const planned = d.edit.duration_s;
  // Chapters were planned on the planned length; a measured length a few seconds off moves them in proportion.
  const k = planned > 0 ? m.duration / planned : 1;
  const chapters = Math.abs(m.duration - planned) > 2 ? d.edit.chapters.map((c) => ({ ...c, t: Math.floor(c.t * k) })) : d.edit.chapters;
  const edit: EditState = { ...d.edit, status: "ready", duration_s: Math.round(m.duration * 100) / 100, size_bytes: m.size, chapters };
  let next: DetailsWithEdit = { ...d, edit };
  let key = r.r2_key;
  // Her pick wins: the edited version is used only if she hasn't picked the whole video, and only
  // while the video is still hers to change (not loaded or posted).
  const locked = await env.DB.prepare("SELECT 1 FROM posts WHERE clip_id = ? AND status IN ('in_buffer', 'posted')").bind(r.id).first();
  const uploading = await env.DB.prepare("SELECT 1 FROM youtube_uploads WHERE clip_id = ? AND (video_id IS NOT NULL OR status = 'uploading')").bind(r.id).first();
  if (d.edit.pick === "edited" && !locked && !uploading) {
    const v = useVersion(next, "edited");
    if (v) {
      next = v.details;
      key = v.key;
    }
  } else if (d.edit.pick === "edited") next = { ...next, edit: { ...edit, pick: "whole", note: "Your video was already on its way with the whole version, so it stays whole." } };
  await env.DB.prepare("UPDATE clips SET youtube = ?, r2_key = ?, end_s = ?, caption = ? WHERE id = ?")
    .bind(JSON.stringify(next), key, next.duration_s, composeDescription(next.description, next.chapters, next.tags), r.id)
    .run();
  // The parts are joined: their files go.
  if (edit.parts.length > 1) for (const p of edit.parts) await env.FILES.delete(p.key);
  await recordEvent(env.DB, "longedit.ready", dumpId, { seconds: Math.round(m.duration), removed: Math.round(edit.removed_s), used: next.edit?.pick === "edited" });
  log.info("longedit.ready", { seconds: Math.round(m.duration) });
}

export async function applyEditResult(env: Env, jobId: string, ref: string | null, result: unknown): Promise<void> {
  const p = parseRef(ref);
  if (!p) throw new Error("not a long edit job");
  const r = await row(env, p.dumpId);
  const edit = r?.details?.edit;
  if (!r || !edit) throw new Error("the edit is gone");
  const want = p.part === null ? edit.key : edit.parts[p.part]?.key;
  if (!want) throw new Error("no such part");
  const m = parseEditResult(result, want);
  if (!(await env.FILES.head(want))) throw new Error("the edited file is not in storage");
  if (p.part === null || edit.parts.length === 1) return finish(env, p.dumpId, m);
  // One of several parts: mark it done in one statement (parts finish at the same time), then
  // exactly one caller moves the edit to "joining" and starts the join.
  await env.DB.prepare(`UPDATE clips SET youtube = json_set(youtube, '$.edit.parts[${p.part}].done', 1) WHERE id = ?`).bind(r.id).run();
  const moved = await env.DB.prepare(
    `UPDATE clips SET youtube = json_set(youtube, '$.edit.status', 'joining') WHERE id = ? AND json_extract(youtube, '$.edit.status') = 'rendering'
       AND NOT EXISTS (SELECT 1 FROM json_each(clips.youtube, '$.edit.parts') WHERE json_extract(value, '$.done') != 1)`,
  )
    .bind(r.id)
    .run();
  if ((moved.meta?.changes ?? 0) === 1) {
    await dispatchJob(env, "longedit", `${p.dumpId}/join`);
    log.info("longedit.join", { parts: edit.parts.length });
  }
  await recordEvent(env.DB, "longedit.part", p.dumpId, { job: jobId, part: p.part });
}

export const longEditJob: JobHandler = {
  async buildSpec(env, jobId, refId) {
    return buildEditSpec(env, jobId, refId);
  },
  async applyResult(env, jobId, refId, result) {
    await applyEditResult(env, jobId, refId, result);
  },
  /** The edit didn't finish: the whole video stays the Review item, and Review says so. */
  async onFailure(env, jobId, refId) {
    const p = parseRef(refId);
    if (!p) return;
    const r = await row(env, p.dumpId);
    if (!r?.details?.edit || r.details.edit.status === "ready") return;
    const next: DetailsWithEdit = { ...r.details, edit: { ...r.details.edit, status: "failed", pick: "whole", note: "The edited version didn't finish, so your whole video is the one in Review." } };
    await env.DB.prepare("UPDATE clips SET youtube = ? WHERE id = ?").bind(JSON.stringify(next), r.id).run();
    await recordEvent(env.DB, "longedit.failed", p.dumpId, { job: jobId });
    log.warn("longedit.failed", {});
  },
  /** FAKE_SERVICES: a tiny real MP4 where the real job writes it, measured at the planned length. */
  async fakeRun(env, jobId, refId) {
    const spec = await buildEditSpec(env, jobId, refId);
    const mp4 = unb64(FAKE_MP4_B64);
    await env.FILES.put(spec.output_key, mp4, { httpMetadata: { contentType: "video/mp4" } });
    const r = await row(env, parseRef(refId)!.dumpId);
    const ranges: Range[] = spec.mode === "part" ? (spec as { ranges: Range[] }).ranges : (r?.details?.edit?.ranges ?? []);
    return { edited: { key: spec.output_key, width: r?.details?.width ?? 1920, height: r?.details?.height ?? 1080, duration_s: Math.round(total(ranges) * 100) / 100, size_bytes: mp4.byteLength } };
  },
};
