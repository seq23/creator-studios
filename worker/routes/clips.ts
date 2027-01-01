// Review (section 9). OWNED BY: phase 5 (Review).
//
//   GET    /api/clips                 grouped by dump, best score first; ?tab=new|approved|rejected
//                                     &door=&recipe=&platform=&hidden=1
//   POST   /api/clips/:id/approve
//   POST   /api/clips/:id/reject      {reason}  (one of REJECT_REASONS, or none)
//   POST   /api/clips/:id/restore     back to "new" (draft)
//   PATCH  /api/clips/:id             {caption, hashtags, hook_text, swap_hook, platforms, paid_partnership, platform_text}
//   PATCH  /api/clips/:id/link        {link} (a web link or "" = the studio's link): allowed even after the post went out
//   DELETE /api/clips/:id             permanent: removes the clip and cover from R2
//   POST   /api/clips/bulk            {action: approve|reject|delete, ids[], reason?}
//   POST   /api/clips/:id/look        {look, layout?}  Change look: queues a re-render of this clip
//                                     (a cut job with ref "<dump>/<clip>"); the old file stays live
//   GET    /api/clips/:id/cells       what a grid cell can show: this dump's other clips, approved
//                                     clips from her library, this moment closer
//   POST   /api/clips/:id/replace     {id, key, app}  her own edit from CapCut / InShot / another
//                                     app (uploaded as kind "edit"): header checked here, then the
//                                     cut job's import mode finishes it and swaps it in
//
// Nothing reaches the Calendar without approval (worker/domain/approval.ts decides every move).
// Every decision is an event, so the learning loop reads one table.
import { cleanLooksLike, type LooksLike } from "@shared/looksLike";
import { cleanPlatformText, readPlatformText, withAd, type PlatformText } from "@shared/platformText";
import { safeLink } from "@shared/safeLink";
import { clipTypeLabel } from "@shared/clipWords";
import { Hono, type Context } from "hono";
import type { Env, Vars } from "../env";
import { requireUser } from "../lib/auth";
import { getSetting, parseJson, recordEvent } from "../lib/db";
import { fail, readJson } from "../lib/http";
import { newId, nowIso } from "../lib/ids";
import { log } from "../lib/log";
import { canTransition, type ClipStatus } from "../domain/approval";
import { PLATFORM_LABEL, PLATFORMS, RECIPES, REJECT_REASONS, WRONG_WORDS, type Platform, type Recipe } from "@shared/constants";
import { rewriteDumpWords } from "../lib/rewriteWords";
import type { ClipRow } from "@shared/types";
import { cellCount, cleanGridLayout, defaultGridLayout, editingFromStored, isGridLook, isLookId, LOOK_IDS, lookById, ZOOMS, type GridLayout, type LookId, type StoredEditing } from "../domain/looks";
import { tracksOf } from "../lib/steerStore";
import { clipForScript, draftScript, voiceReady, redoVoiceOver, removeVoiceOver } from "../lib/autoVoice";
import { remixVoiceOver } from "../jobs/cut";
import { readSound } from "./settings";
import { maxWords } from "../domain/autoVoice";
import { dispatchJob } from "../services/github";
import { parseBeats } from "../jobs/cut";
import { checkEdit, editorName, isHandoffApp, HANDOFF } from "../domain/editors";
import { editingNote, pollEditorJobs, startHandback } from "../lib/editorJobs";
import { probeR2 } from "../lib/mp4";
import { clipFileAction, FILES } from "../domain/tidy";
import { libraryTrack, UNDER_VOICE, type UnderVoice } from "@shared/sound";
import { clipCode, clipLabel, parseClipSearch } from "@shared/clipNumber";
import { cleanFixes, fixWords, type FixKey } from "@shared/fixes";
import { listVersions, restoreVersion, versionFiles } from "../lib/clipVersions";
import { stream } from "./media";
import { autoVoiceDump } from "../lib/autoVoice";
import { upgradesFor } from "../lib/upgrades";
import { FULL_VIDEO_PRIVACY, cleanTags, cleanTitle, composeDescription, studioLink, DESCRIPTION_MAX, type FullVideoDetails, type FullVideoPrivacy } from "../domain/fullVideo";
import { useVersion, type DetailsWithEdit } from "../jobs/longedit";
import type { EditState } from "@shared/longEdit";
import { getBuffer, takeBack, TAKE_BACK_REFUSED } from "../services/buffer";

export const clips = new Hono<{ Bindings: Env; Variables: Vars }>();
clips.use("*", requireUser);

// A full video for YouTube is the whole video: it is never cut, restyled, re-rendered, given
// music or a voice over (validator full-video-uncut). Those buttons don't show on its card; a
// call that asks anyway gets a plain answer, never a re-render.
const CUT_ACTIONS = new Set(["look", "music", "another", "replace", "cells", "voice-over"]);
clips.use("/:id/:action/*", fullVideoGuard);
clips.use("/:id/:action", fullVideoGuard);
async function fullVideoGuard(c: Context<{ Bindings: Env; Variables: Vars }>, next: () => Promise<void>) {
  const action = c.req.param("action");
  if (action && CUT_ACTIONS.has(action)) {
    const row = await c.env.DB.prepare("SELECT full_video FROM clips WHERE id = ?").bind(c.req.param("id")).first<{ full_video: number }>();
    if (row?.full_video) return c.json({ error: "This is your full video for YouTube: it goes up whole, so it isn't cut, restyled or voiced over. Edit its title, description, tags or thumbnail instead.", fix_guide: "review-and-approve-clips" }, 409);
  }
  await next();
}

// ---------------------------------------------------------------- pure rules (unit-tested)

export const AD_TAG = "#ad";
export const MAX_BULK = 500;
/** Partly keep in bulk makes a new version of each clip: fewer at once. */
export const MAX_PARTLY_BULK = 30;

/** Paid partnership: a clear #ad disclosure at the end of the caption (FTC), added once, removed cleanly. */
export function withDisclosure(caption: string, paid: boolean): string {
  const stripped = caption.replace(/(\s*#ad\b)+\s*$/i, "").trimEnd();
  if (!paid) return stripped;
  return stripped ? `${stripped} ${AD_TAG}` : AD_TAG;
}

export type ReviewTab = "new" | "approved" | "rejected";

export function tabStatus(tab: string | undefined): ClipStatus {
  return tab === "approved" ? "approved" : tab === "rejected" ? "rejected" : "draft";
}

export function normalizeReason(reason: unknown): string | null {
  if (typeof reason !== "string" || !reason.trim()) return null;
  const r = reason.trim().toLowerCase();
  return (REJECT_REASONS as readonly string[]).includes(r) ? r : "other";
}

/** Platforms she ticks: only real platforms, in the fixed order, at least one. */
export function cleanPlatforms(v: unknown): Platform[] | null {
  if (!Array.isArray(v)) return null;
  const out = PLATFORMS.filter((p) => v.includes(p));
  return out.length ? out : null;
}

// ---------------------------------------------------------------- list

export interface ReviewClip extends ClipRow {
  /** A final photo she added (Review: Add a final photo): the clip ends on it. */
  final_photo: boolean;
  /** The short lines shown after the hook, before the end card (clips.text_beats). */
  text_beats: string[];
  reviewed_at: string | null;
  /** The Look it is rendered in, and its name; null for clips made before Looks. */
  look: string | null;
  look_name: string | null;
  /** Grid Looks: which moment is in each cell and whose sound plays. */
  layout: GridLayout | null;
  /** A re-render in progress ("Re-rendering, about a minute"); the old file plays meanwhile. */
  pending_look: string | null;
  pending_look_name: string | null;
  /** The plain sentence when the last re-render failed. */
  rerender_error: string | null;
  /** False once the original upload was cleared (worker/lib/retention.ts): its look can no longer change. */
  source_available: boolean;
  /** Made in another editor (her own edit uploaded back, or a connected editor). */
  edited_with: string | null;
  /** Its name, for "Edited in CapCut". */
  edited_with_name: string | null;
  /** Another editor is working on it right now ("Finishing your edit from CapCut, about a minute"). */
  editing_note: string | null;
  /** Her voice over on this clip: being added, in it (the video plays with it), or it did not work. */
  voice_over: "mixing" | "ready" | "failed" | null;
  /** What she chose to play under her voice over: the camera's sound "off" (music instead) or "keep"; null = Settings → Sound. */
  voice_camera: UnderVoice | null;
  /** The song under it (her upload's id), and a Change music in progress ("none" or a song id). */
  music_id: string | null;
  pending_music: string | null;
  /** A built-in track under it (the studio's own music), by name; null for her songs or none. */
  music_library: string | null;
  /** Cut with the camera sound off: music (and a voice over) instead of what the camera heard. */
  muted: boolean;
  /** What she asked to change the last time she tapped Try another version. */
  again_notes: string | null;
  /** Studio intelligence: the story shape, the service it shows (null = not sure), and why the studio hid it. */
  shape: string | null;
  service: string | null;
  hidden_reason: string | null;
  /** Her voice over's script (Edit the script in Review) and whether it was made automatically. */
  voice_script: string | null;
  voice_auto: boolean;
  /** The full-video door: its YouTube details, thumbnail links, and where it is (worker/domain/fullVideo.ts). */
  full_video: FullVideoView | null;
  /** Day 358: the video file was cleared 30 days after posting (the cover, numbers and post link stay). */
  file_cleared: boolean;
  /** An unapproved draft whose file is cleared on this date unless she approves it or taps Keep. */
  clears_on: string | null;
  // ---- studio fix (23 Oct 2026) ----
  /** Its number in the dump's own sequence and its version (5, 5b): "Oct 22 · Clip 5b". */
  number: number | null;
  version: number;
  code: string;
  label: string;
  /** The engine's clip type (from the library), its 0..100 score and the plain reasons. */
  clip_type: string | null;
  /** Its label from the clip-type library (jobs/playbook.json), "From your editor" for an import. */
  clip_type_label: string | null;
  score_100: number;
  score_reasons: string[];
  /** Its words are still being written: shown, and Approve waits. */
  words_pending: boolean;
  /** It uses a picture with no camera EXIF (its caption says Made with AI where the studio asks). */
  uses_ai_images: boolean;
  /** Other looks of the same cut: options of this clip, never separate clips. */
  styles: StyleOption[];
  /** Earlier versions kept to compare (Compare versions). */
  versions: number;
  /** Her one-tap fixes asked last time (shared/fixes.ts keys). */
  fixes: string[];
  /** The posts' sends and saves so far (from her stats), when posted. */
  sends: number | null;
  saves: number | null;
}
export interface StyleOption {
  id: string;
  look: string | null;
  look_name: string | null;
  media_url: string;
  cover_url: string | null;
  score_100: number;
}
export interface FullVideoView extends Omit<FullVideoDetails, "thumbnails"> {
  thumbnails: { url: string; t: number }[];
  file_deleted: boolean;
  /** Its YouTube post: planned / in Buffer / posted (with the link) / failed, and YouTube Studio's page for it. */
  post: { status: string; url: string | null; scheduled_at: string } | null;
  studio_url: string;
  /**
   * Connect YouTube (full videos): "on" = it goes to her channel directly (thumbnail and tags
   * included, no Finish in YouTube Studio), "broken" = it needs Reconnect YouTube (meanwhile Upload
   * it yourself), "off" = the older path. upload: where it stands on her channel.
   */
  direct: { mode: "on" | "broken" | "off"; upload: { status: string; video_id: string | null; note: string | null; thumbnail: string | null; publish_at: string | null; privacy: string | null; url: string | null } | null };
  /**
   * Long-form editing (upgrade "longEdit", rebuild phase 4): the edited version's state and which
   * version she posts. null = no edit was made for this video (the whole video is the only one).
   */
  versions: { status: EditState["status"]; pick: "edited" | "whole"; removed_s: number; reasons: EditState["reasons"]; hook: boolean; edited_s: number; whole_s: number; note: string | null } | null;
}
export interface ReviewGroup {
  /** held_note: "Looks like someone else's video" (worker/domain/sourceCheck.ts), or null. */
  dump: { id: string; door: "new" | "recycle" | "youtube"; created_at: string; ready_at: string | null; status: string; held_note: string | null; looks_like: LooksLike | null };
  clips: ReviewClip[];
}
export interface ReviewList {
  tab: ReviewTab;
  groups: ReviewGroup[];
  counts: { new: number; approved: number; rejected: number; hidden: number };
  /** Day 358: a page at a time. `total` = clips matching this tab + filters + search (true count). */
  total: number;
  limit: number;
  offset: number;
  q: string;
  /** Settings → Sound: what plays under a voice over she adds unless she picks otherwise (default "off", music instead). */
  under_voice: UnderVoice;
}

/** Clips per page in Review (each is a video player: a year of approved clips was 466 phone screens). */
export const REVIEW_PAGE = 12;

interface ClipDb {
  final_photo_key?: string | null;
  text_beats?: string | null;
  id: string;
  asset_id: string;
  dump_id: string;
  start_s: number;
  end_s: number;
  recipe: Recipe;
  hook_text: string;
  hook_alt: string | null;
  caption: string;
  hashtags: string;
  platforms: string;
  score: number;
  status: ClipStatus;
  reject_reason: string | null;
  paid_partnership: number;
  /** Letter H: her own text per platform (JSON) and the link her post points to. */
  platform_text: string | null;
  link: string | null;
  hidden: number;
  created_at: string;
  reviewed_at: string | null;
  media_token: string | null;
  cover_r2_key: string | null;
  source_file: string;
  door: "new" | "recycle";
  dump_created_at: string;
  dump_ready_at: string | null;
  dump_looks_like: string | null;
  dump_status: string;
  source_owner: string | null;
  source_note: string | null;
  look: string | null;
  layout: string | null;
  pending_look: string | null;
  rerender_error: string | null;
  media_version: number;
  edited_with: string | null;
  raw_deleted_at: string | null;
  busy_editor: string | null;
  busy_capability: string | null;
  voice_mix: string | null;
  voice_nid: string | null;
  music: string | null;
  pending_music: string | null;
  muted: number;
  again_notes: string | null;
  shape: string | null;
  service: string | null;
  hidden_reason: string | null;
  voice_script: string | null;
  voice_auto: number | null;
  voice_camera: string | null;
  full_video: number;
  youtube: string | null;
  file_deleted_at: string | null;
  yt_post: string | null;
  yt_upload: string | null;
  yt_conn: string | null;
  keep_until: string | null;
  delete_warned_at: string | null;
  number: number | null;
  version: number;
  clip_type: string | null;
  score_reasons: string | null;
  words_pending: number;
  uses_ai_images: number;
  styles: string | null;
  versions: number;
  again_fixes: string | null;
  sends: number | null;
  saves: number | null;
}

/** "?v=<file version>.<voice over>": changes when the file is swapped or a voice over is mixed in. */
export function mediaVersion(r: { media_version: number; voice_mix: string | null; voice_nid: string | null }): string {
  const parts = [r.media_version ? String(r.media_version) : "", r.voice_mix === "ready" && r.voice_nid ? r.voice_nid : ""].filter(Boolean);
  return parts.length ? `?v=${parts.join(".")}` : "";
}

function toView(r: ClipDb): ReviewClip {
  return {
    final_photo: !!r.final_photo_key,
    text_beats: parseBeats(r.text_beats ?? null),
    id: r.id,
    asset_id: r.asset_id,
    dump_id: r.dump_id,
    start_s: r.start_s,
    end_s: r.end_s,
    recipe: r.recipe,
    hook_text: r.hook_text,
    hook_alt: r.hook_alt,
    caption: r.caption,
    hashtags: r.hashtags,
    platforms: parseJson<Platform[]>(r.platforms, []),
    score: r.score,
    status: r.status,
    reject_reason: r.reject_reason,
    paid_partnership: !!r.paid_partnership,
    platform_text: readPlatformText(r.platform_text),
    link: r.link ?? null,
    hidden: !!r.hidden,
    created_at: r.created_at,
    // ?v= changes whenever the file is swapped (a new look, her edit) or a voice over is mixed in,
    // so a player never keeps an old version cached.
    media_url: r.media_token ? `/media/${r.media_token}${mediaVersion(r)}` : "",
    // The public link expires 30 days after posting; her own screens still show the cover.
    cover_url: r.media_token && r.cover_r2_key ? `/media/${r.media_token}?cover=1${r.media_version ? `&v=${r.media_version}` : ""}` : r.cover_r2_key ? `/api/clips/${r.id}/cover` : null,
    source_file: r.source_file,
    door: r.door,
    reviewed_at: r.reviewed_at,
    look: r.look,
    look_name: lookById(r.look)?.name ?? null,
    layout: parseJson<GridLayout | null>(r.layout, null),
    pending_look: r.pending_look,
    pending_look_name: lookById(r.pending_look)?.name ?? null,
    rerender_error: r.rerender_error,
    source_available: !r.raw_deleted_at,
    edited_with: r.edited_with,
    edited_with_name: editorName(r.edited_with),
    editing_note: editingNote(r.busy_editor, r.busy_capability),
    voice_over: r.voice_mix === "mixing" || r.voice_mix === "ready" || r.voice_mix === "failed" ? r.voice_mix : null,
    music_id: r.music?.startsWith("music/") ? r.music.slice("music/".length) : null,
    pending_music: r.pending_music,
    music_library: libraryTrack(r.music)?.title ?? null,
    muted: !!r.muted,
    again_notes: r.again_notes,
    shape: r.shape,
    service: r.service,
    hidden_reason: r.hidden_reason,
    voice_script: r.voice_script,
    voice_auto: !!r.voice_auto,
    voice_camera: r.voice_camera === "off" || r.voice_camera === "keep" ? r.voice_camera : null,
    full_video: r.full_video ? fullVideoView(r) : null,
    file_cleared: !r.full_video && !!r.file_deleted_at,
    clears_on: clearsOn(r),
    number: r.number,
    version: r.version ?? 1,
    code: clipCode(r.number, r.version ?? 1),
    label: clipLabel(r.dump_created_at, r.number, r.version ?? 1, TZ.zone),
    clip_type: r.clip_type,
    score_100: Math.round(Number(r.score) || 0),
    clip_type_label: clipTypeLabel(r.clip_type),
    score_reasons: parseJson<string[]>(r.score_reasons, []),
    words_pending: !!r.words_pending,
    uses_ai_images: !!r.uses_ai_images,
    styles: parseJson<{ id: string; look: string | null; token: string | null; cover: string | null; mv: number; score: number }[]>(r.styles, [])
      .filter((x) => x && x.id)
      .map((x) => ({
        id: x.id,
        look: x.look,
        look_name: lookById(x.look)?.name ?? null,
        media_url: x.token ? `/media/${x.token}${x.mv ? `?v=${x.mv}` : ""}` : "",
        cover_url: x.token && x.cover ? `/media/${x.token}?cover=1${x.mv ? `&v=${x.mv}` : ""}` : null,
        score_100: Math.round(Number(x.score) || 0),
      })),
    versions: Number(r.versions) || 0,
    fixes: parseJson<string[]>(r.again_fixes, []),
    sends: r.sends ?? null,
    saves: r.saves ?? null,
  };
}

/** The audience's time zone for clip labels ("Oct 22"), set per request. */
const TZ = { zone: "America/New_York" };

/** A draft in its warning window: the date its file goes (worker/domain/tidy.ts clipFileAction). */
function clearsOn(r: ClipDb): string | null {
  if (r.full_video || r.status !== "draft" || r.file_deleted_at) return null;
  const a = clipFileAction({ status: r.status, full_video: 0, created_at: r.created_at, file_deleted_at: null, last_posted_at: null, waiting_post: false, in_kit: false, keep_until: r.keep_until, delete_warned_at: r.delete_warned_at }, new Date());
  return a.do === "warn" ? a.deleteOn : null;
}

function fullVideoView(r: ClipDb): FullVideoView {
  const d = parseJson<FullVideoDetails | null>(r.youtube, null);
  const post = parseJson<{ status: string; url: string | null; scheduled_at: string } | null>(r.yt_post, null);
  const up = parseJson<{ status: string; video_id: string | null; note: string | null; thumbnail: string | null; publish_at: string | null; privacy: string | null } | null>(r.yt_upload, null);
  const { edit, whole, ...rest } = (d ?? {}) as DetailsWithEdit;
  const base = d ? (rest as FullVideoDetails) : ({ title: r.hook_text, description: r.caption, chapters: [], tags: [], thumbnails: [], thumb_pick: 0, privacy: "public", width: 0, height: 0, duration_s: r.end_s, size_bytes: 0, studio_done_at: null, handoff: false } as FullVideoDetails);
  return {
    ...base,
    thumbnails: base.thumbnails.map((t, i) => ({ url: r.media_token ? `/media/${r.media_token}?thumb=${i + 1}` : "", t: t.t })),
    file_deleted: !!r.file_deleted_at,
    post,
    studio_url: studioLink(post?.url ?? null),
    direct: { mode: r.yt_conn === "ok" ? "on" : r.yt_conn === "error" ? "broken" : "off", upload: up ? { ...up, url: up.video_id ? `https://www.youtube.com/watch?v=${up.video_id}` : null } : null },
    versions: edit && whole ? { status: edit.status, pick: edit.pick, removed_s: edit.removed_s, reasons: edit.reasons, hook: edit.hook, edited_s: edit.duration_s, whole_s: whole.duration_s, note: edit.note } : null,
  };
}

const CLIP_SELECT = `SELECT c.id, c.asset_id, c.dump_id, c.start_s, c.end_s, c.recipe, c.hook_text, c.hook_alt, c.caption, c.hashtags,
  c.platforms, c.score, c.status, c.reject_reason, c.paid_partnership, c.platform_text, c.link, c.hidden, c.created_at, c.reviewed_at, c.media_token, c.cover_r2_key,
  c.look, c.layout, c.pending_look, c.rerender_error, c.media_version, c.edited_with, c.music, c.pending_music, c.muted, c.final_photo_key, c.text_beats, c.again_notes, c.shape, c.service, c.hidden_reason, a.raw_deleted_at,
  (SELECT e.editor FROM editor_jobs e WHERE e.clip_id = c.id AND e.status IN ('submitted', 'importing') ORDER BY e.created_at DESC LIMIT 1) AS busy_editor,
  (SELECT e.capability FROM editor_jobs e WHERE e.clip_id = c.id AND e.status IN ('submitted', 'importing') ORDER BY e.created_at DESC LIMIT 1) AS busy_capability,
  a.file_name AS source_file, a.source_owner, a.source_note,
  (SELECT n.mix_status FROM narrations n WHERE n.clip_id = c.id AND n.mix_status IS NOT NULL ORDER BY n.created_at DESC LIMIT 1) AS voice_mix,
  (SELECT n.id FROM narrations n WHERE n.clip_id = c.id AND n.mix_status IS NOT NULL ORDER BY n.created_at DESC LIMIT 1) AS voice_nid,
  COALESCE((SELECT n.script FROM narrations n WHERE n.clip_id = c.id AND n.mix_status IS NOT NULL ORDER BY n.created_at DESC LIMIT 1), c.voice_script) AS voice_script,
  (SELECT n.auto FROM narrations n WHERE n.clip_id = c.id AND n.mix_status IS NOT NULL ORDER BY n.created_at DESC LIMIT 1) AS voice_auto,
  (SELECT n.camera_under FROM narrations n WHERE n.clip_id = c.id AND n.mix_status IS NOT NULL ORDER BY n.created_at DESC LIMIT 1) AS voice_camera,
  c.full_video, c.youtube, c.file_deleted_at, c.keep_until, c.delete_warned_at,
  c.number, c.version, c.clip_type, c.score_reasons, c.words_pending, c.uses_ai_images, c.again_fixes,
  (SELECT json_group_array(json_object('id', s.id, 'look', s.look, 'token', s.media_token, 'cover', s.cover_r2_key, 'mv', s.media_version, 'score', s.score)) FROM clips s WHERE s.style_of = c.id AND s.status != 'deleted') AS styles,
  (SELECT COUNT(*) FROM clip_versions v WHERE v.clip_id = c.id) AS versions,
  (SELECT SUM(m.shares) FROM posts p JOIN metrics m ON m.post_id = p.id AND m.captured_at = (SELECT MAX(m2.captured_at) FROM metrics m2 WHERE m2.post_id = p.id) WHERE p.clip_id = c.id) AS sends,
  (SELECT SUM(m.saves) FROM posts p JOIN metrics m ON m.post_id = p.id AND m.captured_at = (SELECT MAX(m2.captured_at) FROM metrics m2 WHERE m2.post_id = p.id) WHERE p.clip_id = c.id) AS saves,
  (SELECT json_object('status', p.status, 'url', p.url, 'scheduled_at', p.scheduled_at) FROM posts p WHERE p.clip_id = c.id AND c.full_video = 1 ORDER BY p.created_at DESC LIMIT 1) AS yt_post,
  (SELECT json_object('status', u.status, 'video_id', u.video_id, 'note', u.note, 'thumbnail', u.thumbnail, 'publish_at', u.publish_at, 'privacy', u.privacy) FROM youtube_uploads u WHERE u.clip_id = c.id AND c.full_video = 1) AS yt_upload,
  (SELECT cn.status FROM connections cn WHERE cn.service = 'youtube') AS yt_conn,
  CASE WHEN d.kind = 'full_video' THEN 'youtube' ELSE d.door END AS door, d.created_at AS dump_created_at, d.ready_at AS dump_ready_at, d.status AS dump_status, d.looks_like AS dump_looks_like
  FROM clips c JOIN assets a ON a.id = c.asset_id JOIN dumps d ON d.id = c.dump_id`;

clips.get("/", async (c) => {
  // While Review is open it asks connected editors about the clips they are working on.
  try {
    c.executionCtx.waitUntil(pollEditorJobs(c.env).catch(() => undefined));
  } catch {
    // no execution context (unit tests): the hourly lane polls
  }
  const tab = (["new", "approved", "rejected"].includes(c.req.query("tab") ?? "") ? c.req.query("tab") : "new") as ReviewTab;
  const status = tabStatus(tab);
  const door = c.req.query("door");
  const recipe = c.req.query("recipe");
  const platform = c.req.query("platform");
  const showHidden = c.req.query("hidden") === "1";

  TZ.zone = c.env.AUDIENCE_TIMEZONE || "America/New_York";
  // Styles are options inside their clip's card, never a card of their own. Campaign clips live on
  // Clipping only (their approve re-checks rights and disclosure), never in normal Review.
  const where = ["c.status = ?", "c.style_of IS NULL", "c.campaign_id IS NULL"];
  const binds: unknown[] = [status];
  if (door === "new" || door === "recycle") {
    where.push("d.door = ?");
    binds.push(door);
  }
  if (recipe && recipe in RECIPES) {
    where.push("c.recipe = ?");
    binds.push(recipe);
  }
  if (platform && (PLATFORMS as readonly string[]).includes(platform)) {
    where.push("EXISTS (SELECT 1 FROM json_each(c.platforms) j WHERE j.value = ?)");
    binds.push(platform);
  }
  // Under the quality bar stays tucked away in "new" unless she asks; decided clips always show.
  if (status === "draft" && !showHidden) where.push("c.hidden = 0");
  const q = (c.req.query("q") ?? "").trim().slice(0, 80);
  // "5", "clip 5", "5b": a clip number (shared/clipNumber.ts); any other words search the text.
  const num = q ? parseClipSearch(q) : null;
  if (num) {
    where.push(num.version ? "(c.number = ? AND c.version = ?)" : "c.number = ?");
    binds.push(num.n, ...(num.version ? [num.version] : []));
  } else if (q) {
    where.push("(c.hook_text LIKE ? OR c.caption LIKE ? OR c.hashtags LIKE ?)");
    binds.push(`%${q}%`, `%${q}%`, `%${q}%`);
  }
  const limit = Math.min(100, Math.max(1, Number(c.req.query("limit") ?? REVIEW_PAGE) || REVIEW_PAGE));
  const offset = Math.max(0, Number(c.req.query("offset") ?? 0) || 0);

  const { results } = await c.env.DB.prepare(`${CLIP_SELECT} WHERE ${where.join(" AND ")} ORDER BY d.created_at DESC, c.hidden ASC, c.score DESC LIMIT ? OFFSET ?`)
    .bind(...binds, limit, offset)
    .all<ClipDb>();
  const total = (await c.env.DB.prepare(`SELECT COUNT(*) AS n FROM clips c JOIN assets a ON a.id = c.asset_id JOIN dumps d ON d.id = c.dump_id WHERE ${where.join(" AND ")}`).bind(...binds).first<{ n: number }>())?.n ?? 0;

  const groups: ReviewGroup[] = [];
  const byDump = new Map<string, ReviewGroup>();
  for (const r of results) {
    let g = byDump.get(r.dump_id);
    if (!g) {
      g = { dump: { id: r.dump_id, door: r.door, created_at: r.dump_created_at, ready_at: r.dump_ready_at, status: r.dump_status, held_note: null, looks_like: cleanLooksLike(parseJson(r.dump_looks_like, null)) }, clips: [] };
      byDump.set(r.dump_id, g);
      groups.push(g);
    }
    if (r.source_owner === "other" && !g.dump.held_note) g.dump.held_note = r.source_note;
    g.clips.push(toView(r));
  }

  const counts = await c.env.DB.prepare(
    `SELECT
       SUM(CASE WHEN status = 'draft' AND hidden = 0 THEN 1 ELSE 0 END) AS new,
       SUM(CASE WHEN status = 'approved' THEN 1 ELSE 0 END) AS approved,
       SUM(CASE WHEN status = 'rejected' THEN 1 ELSE 0 END) AS rejected,
       SUM(CASE WHEN status = 'draft' AND hidden = 1 THEN 1 ELSE 0 END) AS hidden
     FROM clips WHERE style_of IS NULL AND campaign_id IS NULL`,
  ).first<{ new: number | null; approved: number | null; rejected: number | null; hidden: number | null }>();

  const out: ReviewList = {
    tab,
    groups,
    counts: { new: counts?.new ?? 0, approved: counts?.approved ?? 0, rejected: counts?.rejected ?? 0, hidden: counts?.hidden ?? 0 },
    total,
    limit,
    offset,
    q,
    under_voice: (await readSound(c.env)).under_voice,
  };
  return c.json(out);
});

/** Her own screens show a clip's cover even after its public link expired (day 358). */
clips.get("/:id/cover", async (c) => {
  const row = await c.env.DB.prepare("SELECT cover_r2_key FROM clips WHERE id = ?").bind(c.req.param("id")).first<{ cover_r2_key: string | null }>();
  const obj = row?.cover_r2_key ? await c.env.FILES.get(row.cover_r2_key) : null;
  if (!obj) return fail(c, 404, "No cover for that clip.");
  const headers = new Headers();
  obj.writeHttpMetadata(headers);
  if (!headers.get("content-type")) headers.set("content-type", "image/jpeg");
  headers.set("cache-control", "private, max-age=86400");
  return new Response(obj.body, { headers });
});

/**
 * Keep: drafts in their warning window (or the ones named) are kept 60 more days and their
 * warning starts over (worker/domain/tidy.ts FILES.keepDays).
 */
clips.post("/keep", async (c) => {
  const body = await readJson<{ ids?: string[] }>(c);
  const until = new Date(Date.now() + FILES.keepDays * 86400_000).toISOString();
  const ids = Array.isArray(body?.ids) ? body!.ids.filter((x) => typeof x === "string").slice(0, MAX_BULK) : null;
  const r = ids
    ? await c.env.DB.prepare(`UPDATE clips SET keep_until = ?, delete_warned_at = NULL WHERE status = 'draft' AND id IN (SELECT value FROM json_each(?))`).bind(until, JSON.stringify(ids)).run()
    : await c.env.DB.prepare("UPDATE clips SET keep_until = ?, delete_warned_at = NULL WHERE status = 'draft' AND file_deleted_at IS NULL AND delete_warned_at IS NOT NULL").bind(until).run();
  const kept = Number(r.meta?.changes ?? 0);
  await recordEvent(c.env.DB, "clips.kept", null, { kept }, c.get("user").email);
  log.info("clips.kept", { kept });
  return c.json({ ok: true, kept, until });
});

// ---------------------------------------------------------------- decisions

/** The normal approve route's named stop for a campaign clip (CAMPAIGN_CLIP_ELSEWHERE). */
export const CAMPAIGN_CLIP_WORDS = "This is a clipping campaign's clip. Approve it on Clipping, where its rights and #ad are checked again before it posts.";

interface Decision {
  ok: boolean;
  status?: number;
  stop?: string;
  error?: string;
  /** "Wrong words": the post was not rejected; its words are being written again. */
  rewriting?: boolean;
}

/** How long a "Wrong words" tap may wait on the new words; what is not written by then comes in the hourly pass. */
const WRONG_WORDS_BUDGET_MS = 20_000;

/**
 * "Wrong words" on a New post: its words are written again (the same path as the host's
 * rewrite-words, worker/lib/rewriteWords.ts), it stays in New, and the line she turned down is kept
 * for learning (event clip.words_rejected, read by worker/domain/studioMemory.ts). False when the
 * words can't be rewritten for this one (an edited clip, a dump still cutting): then it is a plain no.
 */
async function rewriteWrongWords(env: Env, clip: { id: string; dump_id: string }, actor: string): Promise<boolean> {
  const row = await env.DB.prepare("SELECT number, hook_text FROM clips WHERE id = ? AND status = 'draft' AND style_of IS NULL").bind(clip.id).first<{ number: number | null; hook_text: string }>();
  if (!row || row.number === null) return false;
  const r = await rewriteDumpWords(env, clip.dump_id, [row.number], false, false, WRONG_WORDS_BUDGET_MS);
  if (!r || r.cleared < 1) return false;
  await recordEvent(env.DB, "clip.words_rejected", clip.id, { hook: row.hook_text.replace(/\s+/g, " ").trim().slice(0, 80) }, actor);
  await recordEvent(env.DB, "dump.rewrite_words", clip.dump_id, { ...r, by: "wrong words" }, actor);
  return true;
}

/** Posts already handed to Buffer keep their file; she can change them only from the Calendar. */
async function lockedByBuffer(env: Env, id: string): Promise<boolean> {
  const row = await env.DB.prepare("SELECT 1 AS x FROM posts WHERE clip_id = ? AND status = 'in_buffer' LIMIT 1").bind(id).first();
  return !!row;
}

/** A dump is "reviewed" once no visible draft clip is left; back to "ready" if one returns. */
export async function syncDumpStatus(env: Env, dumpIds: Iterable<string>) {
  for (const dumpId of new Set(dumpIds)) {
    const left = await env.DB.prepare("SELECT COUNT(*) AS n FROM clips WHERE dump_id = ? AND status = 'draft' AND hidden = 0 AND style_of IS NULL").bind(dumpId).first<{ n: number }>();
    if ((left?.n ?? 0) === 0) await env.DB.prepare("UPDATE dumps SET status = 'reviewed' WHERE id = ? AND status = 'ready'").bind(dumpId).run();
    else await env.DB.prepare("UPDATE dumps SET status = 'ready' WHERE id = ? AND status = 'reviewed'").bind(dumpId).run();
  }
}

async function removeFiles(env: Env, keys: (string | null)[]) {
  const list = keys.filter((k): k is string => !!k);
  if (list.length) await env.FILES.delete(list);
}

export async function decide(env: Env, id: string, to: ClipStatus, actor: string, reason: string | null, touched: Set<string>): Promise<Decision> {
  const clip = await env.DB.prepare("SELECT id, dump_id, status, recipe, score, r2_key, cover_r2_key, hidden, words_pending, campaign_id FROM clips WHERE id = ?").bind(id).first<{
    campaign_id: string | null;
    words_pending: number;
    id: string;
    dump_id: string;
    status: ClipStatus;
    recipe: string;
    score: number;
    r2_key: string;
    cover_r2_key: string | null;
    hidden: number;
  }>();
  if (!clip || clip.status === "deleted") return { ok: false, status: 404, error: "That clip is gone." };
  if (clip.status === to) return { ok: true };
  if (!canTransition(clip.status, to)) return { ok: false, status: 409, error: "That clip can't be changed that way." };
  // A campaign clip is approved only on Clipping, where its rights and disclosure are checked again
  // and today's room is counted: approving it here would post it with none of that (named stop).
  if (to === "approved" && clip.campaign_id) return { ok: false, status: 409, stop: "CAMPAIGN_CLIP_ELSEWHERE", error: CAMPAIGN_CLIP_WORDS };
  if ((to === "rejected" || to === "deleted" || to === "draft") && (await lockedByBuffer(env, id)))
    return { ok: false, status: 409, error: "This clip is already loaded into Buffer. Remove it from the Calendar first." };

  // Its words are still being written: approving now would post a half caption.
  if (to === "approved" && clip.words_pending) return { ok: false, status: 409, error: "This clip's words are still being written. It can be approved as soon as they are in, usually within the hour." };

  if (to === "rejected" && reason === WRONG_WORDS && clip.status === "draft" && (await rewriteWrongWords(env, clip, actor))) {
    touched.add(clip.dump_id);
    return { ok: true, rewriting: true };
  }

  const now = nowIso();
  if (to === "rejected" || to === "deleted") {
    // Its other looks (styles) go with it: they are options of this clip, not clips of their own.
    const { results: styles } = await env.DB.prepare("SELECT id, r2_key, cover_r2_key FROM clips WHERE style_of = ? AND status = 'draft'").bind(id).all<{ id: string; r2_key: string; cover_r2_key: string | null }>();
    for (const st of styles) {
      if (to === "deleted") await removeFiles(env, [st.r2_key, st.cover_r2_key, ...(await versionFiles(env, st.id))]);
      await env.DB.prepare(`UPDATE clips SET status = ?, ${to === "deleted" ? "media_token = NULL, " : ""}reviewed_at = ? WHERE id = ?`).bind(to, now, st.id).run();
    }
  }
  if (to === "deleted") {
    await removeFiles(env, [clip.r2_key, clip.cover_r2_key, ...(await versionFiles(env, id))]);
    await env.DB.batch([
      // "Delete for good" removes the file, never what was learned: a rejected post keeps its reason
      // (a no with no reason becomes "other"), its words and the day she said no, so Studio Memory
      // still reads it (worker/domain/studioMemory.ts loadMemory).
      env.DB.prepare(
        "UPDATE clips SET media_token = NULL, reject_reason = CASE WHEN status = 'rejected' THEN COALESCE(reject_reason, 'other') ELSE NULL END, reviewed_at = CASE WHEN status = 'rejected' THEN COALESCE(reviewed_at, ?) ELSE ? END, status = 'deleted' WHERE id = ?",
      ).bind(now, now, id),
      env.DB.prepare("UPDATE posts SET status = 'unscheduled' WHERE clip_id = ? AND status = 'planned'").bind(id),
    ]);
  } else if (to === "rejected") {
    await env.DB.batch([
      env.DB.prepare("UPDATE clips SET status = 'rejected', reject_reason = ?, reviewed_at = ? WHERE id = ?").bind(reason, now, id),
      env.DB.prepare("UPDATE posts SET status = 'unscheduled' WHERE clip_id = ? AND status = 'planned'").bind(id),
    ]);
  } else if (to === "approved") {
    // Approving a hidden clip means she wants it: it stops being hidden.
    await env.DB.prepare("UPDATE clips SET status = 'approved', reject_reason = NULL, hidden = 0, reviewed_at = ? WHERE id = ?").bind(now, id).run();
  } else {
    await env.DB.batch([
      env.DB.prepare("UPDATE clips SET status = 'draft', reject_reason = NULL, reviewed_at = NULL WHERE id = ?").bind(id),
      env.DB.prepare("UPDATE posts SET status = 'unscheduled' WHERE clip_id = ? AND status = 'planned'").bind(id),
    ]);
  }
  const kind = to === "draft" ? "clip.restored" : `clip.${to}`;
  await recordEvent(env.DB, kind, id, { recipe: clip.recipe, score: clip.score, from: clip.status, ...(reason ? { reason } : {}) }, actor);
  touched.add(clip.dump_id);
  return { ok: true };
}

async function single(c: Context<{ Bindings: Env; Variables: Vars }>, to: ClipStatus, reason: string | null = null) {
  const touched = new Set<string>();
  const r = await decide(c.env, c.req.param("id") ?? "", to, c.get("user").email, reason, touched);
  if (!r.ok && r.stop) return c.json({ error: r.error, stop: r.stop }, (r.status ?? 409) as 404 | 409);
  if (!r.ok) return fail(c, (r.status ?? 409) as 404 | 409, r.error ?? "That did not work.", "review-and-approve-clips");
  await syncDumpStatus(c.env, touched);
  log.info("clip.decide", { to, rewriting: !!r.rewriting });
  return c.json({ ok: true, rewriting: !!r.rewriting });
}

clips.post("/:id/approve", (c) => single(c, "approved"));
clips.post("/:id/restore", (c) => single(c, "draft"));
clips.post("/:id/reject", async (c) => {
  const body = await readJson<{ reason?: string }>(c);
  return single(c, "rejected", normalizeReason(body?.reason));
});
clips.delete("/:id", (c) => single(c, "deleted"));

clips.post("/bulk", async (c) => {
  const body = await readJson<{ action?: string; ids?: unknown; reason?: string; cut_start_s?: unknown; cut_end_s?: unknown }>(c);
  const action = body?.action;
  const ids = Array.isArray(body?.ids) ? [...new Set(body!.ids.filter((x): x is string => typeof x === "string"))] : [];
  // Partly keep in bulk (switch "keepPartly"): the same trim, new words, or recut keeping each caption.
  if (PARTLY_MODES.includes(action as PartlyMode)) {
    if (!upgradesFor(c.env).keepPartly) return fail(c, 422, "This studio doesn't have partly keep yet.");
    if (!ids.length) return fail(c, 400, "Pick at least one clip.");
    if (ids.length > MAX_PARTLY_BULK) return fail(c, 413, `That's more than ${MAX_PARTLY_BULK} clips at once for a new version. Pick fewer.`);
    const rows = (await Promise.all(ids.map((id) => partlyRow(c.env, id)))).filter((r): r is PartlyRow => !!r);
    const actor = c.get("user").email;
    let done = 0;
    let skipped = ids.length - rows.length;
    if (action === "redo_words") {
      const r = await redoWords(c.env, rows, actor);
      done = r.done;
      skipped += r.skipped;
    } else {
      const extra = body as { cut_start_s?: unknown; cut_end_s?: unknown };
      for (const row of rows) {
        const r = await partlyOne(c.env, row, action as "trim" | "recut_keep_words", extra, actor);
        if (r.ok) done++;
        else skipped++;
      }
    }
    log.info("clip.bulk", { action, done, skipped, rewriting: 0 });
    return c.json({ ok: true, done, skipped, rewriting: action === "redo_words" ? done : 0 });
  }
  if (action !== "approve" && action !== "reject" && action !== "delete") return fail(c, 400, "Pick approve, reject or delete.");
  if (!ids.length) return fail(c, 400, "Pick at least one clip.");
  if (ids.length > MAX_BULK) return fail(c, 413, `That's more than ${MAX_BULK} clips at once. Filter the list and try again.`);
  const to: ClipStatus = action === "approve" ? "approved" : action === "reject" ? "rejected" : "deleted";
  const reason = action === "reject" ? normalizeReason(body?.reason) : null;
  const touched = new Set<string>();
  let done = 0;
  let skipped = 0;
  let rewriting = 0;
  for (const id of ids) {
    const r = await decide(c.env, id, to, c.get("user").email, reason, touched);
    if (r.ok) done++;
    else skipped++;
    if (r.rewriting) rewriting++;
  }
  await syncDumpStatus(c.env, touched);
  log.info("clip.bulk", { action, done, skipped, rewriting });
  return c.json({ ok: true, done, skipped, rewriting });
});

// ---------------------------------------------------------------- edit

clips.patch("/:id", async (c) => {
  const id = c.req.param("id");
  const body = await readJson<{ caption?: string; hashtags?: string; hook_text?: string; swap_hook?: boolean; platforms?: unknown; paid_partnership?: boolean; platform_text?: unknown }>(c);
  if (!body) return fail(c, 400, "Nothing to save.");
  const clip = await c.env.DB.prepare("SELECT id, status, caption, hashtags, hook_text, hook_alt, platforms, paid_partnership, platform_text FROM clips WHERE id = ?").bind(id).first<{
    id: string;
    status: ClipStatus;
    caption: string;
    hashtags: string;
    hook_text: string;
    hook_alt: string | null;
    platforms: string;
    paid_partnership: number;
    platform_text: string | null;
  }>();
  if (!clip || clip.status === "deleted") return fail(c, 404, "That clip is gone.");
  if (await lockedByBuffer(c.env, id)) return fail(c, 409, "This clip is already loaded into Buffer. Remove it from the Calendar first, then edit.", "move-or-remove-a-post");

  let caption = body.caption !== undefined ? String(body.caption).slice(0, 2200) : clip.caption;
  let hook = body.hook_text !== undefined ? String(body.hook_text).trim().slice(0, 200) : clip.hook_text;
  let hookAlt = clip.hook_alt;
  if (body.swap_hook) {
    if (!clip.hook_alt) return fail(c, 409, "This clip has no other hook to swap in.");
    [hook, hookAlt] = [clip.hook_alt, clip.hook_text];
  }
  if (!hook) return fail(c, 422, "The on-screen hook can't be empty.", "edit-a-caption");
  const hashtags = body.hashtags !== undefined ? String(body.hashtags).slice(0, 500) : clip.hashtags;
  let platforms = parseJson<Platform[]>(clip.platforms, []);
  if (body.platforms !== undefined) {
    const p = cleanPlatforms(body.platforms);
    if (!p) return fail(c, 422, "Leave at least one platform ticked, or reject the clip instead.", "review-and-approve-clips");
    platforms = p;
  }
  const paid = body.paid_partnership !== undefined ? !!body.paid_partnership : !!clip.paid_partnership;
  if (body.paid_partnership !== undefined || body.caption !== undefined) caption = withDisclosure(caption, paid);

  // Letter H: her own caption per platform. Checked on the server (the screen's counter is only a help):
  // too long for its platform, or not text, is refused, never cut. A paid partnership keeps its #ad on each.
  let platformText: PlatformText | null = readPlatformText(clip.platform_text);
  if (body.platform_text !== undefined) {
    const t = cleanPlatformText(body.platform_text);
    if (!t.ok) return fail(c, 422, t.error, "edit-a-caption");
    platformText = t.value;
  }
  if (platformText && (body.platform_text !== undefined || body.paid_partnership !== undefined)) {
    platformText = { ...platformText };
    for (const k of ["tiktok", "instagram", "youtube_description"] as const) if (platformText[k]) platformText[k] = withAd(platformText[k]!, paid);
  }
  const platformTextJson = platformText && Object.keys(platformText).length ? JSON.stringify(platformText) : null;

  // A platform being unticked may already be waiting in Buffer: take it back first, or change nothing
  // and say it is still going.
  if (body.platforms !== undefined) {
    const { results: held } = await c.env.DB.prepare("SELECT id, platform, buffer_post_id, scheduled_at FROM posts WHERE clip_id = ? AND status = 'in_buffer' AND buffer_post_id IS NOT NULL").bind(id).all<{ id: string; platform: Platform; buffer_post_id: string; scheduled_at: string }>();
    const leaving = held.filter((p) => !platforms.includes(p.platform));
    const client = leaving.length ? await getBuffer(c.env) : null;
    for (const p of leaving) {
      const taken = await takeBack(client!, p.buffer_post_id, p.scheduled_at);
      if (taken === "kept") return fail(c, 502, `The ${PLATFORM_LABEL[p.platform]} post is still set to go out, so the platforms were not changed. ${TAKE_BACK_REFUSED}`, "review-and-approve-clips");
      if (taken === "out") await c.env.DB.prepare("UPDATE posts SET status = 'unscheduled', buffer_post_id = NULL, error = NULL WHERE id = ? AND buffer_post_id IS ?").bind(p.id, p.buffer_post_id).run();
    }
  }

  await c.env.DB.prepare("UPDATE clips SET caption = ?, hashtags = ?, hook_text = ?, hook_alt = ?, platforms = ?, paid_partnership = ?, platform_text = ? WHERE id = ?")
    .bind(caption, hashtags, hook, hookAlt, JSON.stringify(platforms), paid ? 1 : 0, platformTextJson, id)
    .run();
  // Unticked platforms leave the Calendar too.
  const dropped = PLATFORMS.filter((p) => !platforms.includes(p));
  for (const p of dropped) await c.env.DB.prepare("UPDATE posts SET status = 'unscheduled' WHERE clip_id = ? AND platform = ? AND status = 'planned'").bind(id, p).run();

  const fields = Object.keys(body).filter((k) => ["caption", "hashtags", "hook_text", "swap_hook", "platforms", "paid_partnership", "platform_text"].includes(k));
  await recordEvent(c.env.DB, "clip.edited", id, { fields, paid }, c.get("user").email);
  log.info("clip.edit", { fields: fields.length });
  const row = await c.env.DB.prepare(`${CLIP_SELECT} WHERE c.id = ?`).bind(id).first<ClipDb>();
  return c.json(row ? toView(row) : { ok: true });
});

// ---------------------------------------------------------------- the link her post points to (letter H)

/**
 * The link on this clip's posts: what /go/<id> sends a visitor to. Allowed any time, even after the
 * posts went out (the text in the app already says /go/<id>, so changing or taking the link away
 * works at once). "" = no link of its own: the studio's link from Settings is used, or none.
 */
clips.patch("/:id/link", async (c) => {
  const id = c.req.param("id");
  const body = await readJson<{ link?: unknown }>(c);
  if (!body || body.link === undefined) return fail(c, 400, "Nothing to save.");
  const clip = await c.env.DB.prepare("SELECT id, status FROM clips WHERE id = ?").bind(id).first<{ id: string; status: ClipStatus }>();
  if (!clip || clip.status === "deleted") return fail(c, 404, "That clip is gone.");
  let link: string | null = null;
  if (body.link !== null && String(body.link).trim() !== "") {
    const ok = safeLink(body.link);
    if (!ok.ok) return fail(c, 422, ok.reason, "edit-a-caption");
    link = ok.url;
  }
  await c.env.DB.prepare("UPDATE clips SET link = ? WHERE id = ?").bind(link, id).run();
  await recordEvent(c.env.DB, "clip.link_set", id, { has_link: !!link }, c.get("user").email);
  return c.json({ ok: true, link });
});

// ---------------------------------------------------------------- a full video for YouTube

async function fullRow(env: Env, id: string) {
  return env.DB.prepare("SELECT id, status, youtube, full_video FROM clips WHERE id = ?").bind(id).first<{ id: string; status: ClipStatus; youtube: string | null; full_video: number }>();
}

/**
 * Her edits to a full video: title, description body, tags, which of the three thumbnails, and
 * the privacy (Public / Unlisted / Private; Buffer sends it to YouTube). The description YouTube
 * gets is rebuilt with the chapters and hashtags (composeDescription).
 */
clips.patch("/:id/youtube", async (c) => {
  const id = c.req.param("id");
  const body = await readJson<{ title?: string; description?: string; tags?: unknown; thumb_pick?: number; privacy?: string; chapters?: unknown; version?: string }>(c);
  const row = await fullRow(c.env, id);
  if (!row || row.status === "deleted" || !row.full_video) return fail(c, 404, "That video is gone.");
  if (await lockedByBuffer(c.env, id)) return fail(c, 409, "This video is already loaded into Buffer. Remove it from the Calendar first, then edit.", "move-or-remove-a-post");
  // Already on her channel (Connect YouTube): words and thumbnail live on YouTube now.
  const up = await c.env.DB.prepare("SELECT status FROM youtube_uploads WHERE clip_id = ? AND (video_id IS NOT NULL OR status = 'uploading')").bind(id).first<{ status: string }>();
  if (up) return fail(c, 409, up.status === "uploading" ? "This video is uploading to your channel right now. Change it in YouTube Studio once it's up." : "This video is already on your YouTube channel. Change its words or thumbnail in YouTube Studio; move it on the Calendar to change its time.", "post-a-full-video");
  let d = parseJson<DetailsWithEdit | null>(row.youtube, null);
  if (!d) return fail(c, 404, "That video is gone.");
  // Edited or whole (long-form editing): the file, length, size and chapters follow her pick.
  let key: string | null = null;
  if (body?.version !== undefined) {
    if (body.version !== "edited" && body.version !== "whole") return fail(c, 422, "Pick the edited version or the whole video.", "post-a-full-video");
    if (!d.whole) return fail(c, 409, "This video has only one version.", "post-a-full-video");
    const v = useVersion(d, body.version);
    if (!v) return fail(c, 409, d.edit?.status === "failed" ? "The edited version didn't finish, so the whole video is the one to post." : "The edited version is still being made. Try again in a few minutes.", "post-a-full-video");
    d = v.details;
    key = v.key;
  }
  if (body?.title !== undefined) {
    if (!String(body.title).trim()) return fail(c, 422, "The title can't be empty.", "review-and-approve-clips");
    d.title = cleanTitle(body.title, d.title);
  }
  if (body?.description !== undefined) d.description = String(body.description).slice(0, DESCRIPTION_MAX - 1500);
  if (body?.tags !== undefined) d.tags = cleanTags(body.tags);
  if (body?.thumb_pick !== undefined) {
    const n = Number(body.thumb_pick);
    if (!Number.isInteger(n) || n < 0 || n >= d.thumbnails.length) return fail(c, 422, "Pick one of the three thumbnails.");
    d.thumb_pick = n;
  }
  if (body?.privacy !== undefined) {
    if (!(FULL_VIDEO_PRIVACY as readonly string[]).includes(String(body.privacy))) return fail(c, 422, "Pick Public, Unlisted or Private.");
    d.privacy = body.privacy as FullVideoPrivacy;
  }
  if (Array.isArray(body?.chapters)) {
    d.chapters = (body!.chapters as { t?: unknown; title?: unknown }[])
      .map((x) => ({ t: Math.max(0, Math.floor(Number(x.t) || 0)), title: String(x.title ?? "").replace(/\s+/g, " ").trim().slice(0, 80) }))
      .filter((x) => x.title)
      .sort((a, b) => a.t - b.t)
      .slice(0, 30);
    // Her chapters stay with the version she edited them on.
    if (d.edit && d.whole) {
      if (d.edit.pick === "edited") d.edit = { ...d.edit, chapters: d.chapters };
      else d.whole = { ...d.whole, chapters: d.chapters };
    }
  }
  const cover = d.thumbnails[d.thumb_pick]?.key ?? null;
  await c.env.DB.prepare("UPDATE clips SET youtube = ?, hook_text = ?, caption = ?, cover_r2_key = COALESCE(?, cover_r2_key), r2_key = COALESCE(?, r2_key), end_s = ? WHERE id = ?")
    .bind(JSON.stringify(d), d.title, composeDescription(d.description, d.chapters, d.tags), cover, key, d.duration_s, id)
    .run();
  await recordEvent(c.env.DB, "fullvideo.edited", id, { fields: Object.keys(body ?? {}) }, c.get("user").email);
  const r = await c.env.DB.prepare(`${CLIP_SELECT} WHERE c.id = ?`).bind(id).first<ClipDb>();
  return c.json(r ? toView(r) : { ok: true });
});

/** "Finish in YouTube Studio": she set the thumbnail and tags there (Buffer can't); the Home card goes away. */
clips.post("/:id/youtube/studio-done", async (c) => {
  const id = c.req.param("id");
  const row = await fullRow(c.env, id);
  if (!row?.full_video) return fail(c, 404, "That video is gone.");
  const d = parseJson<FullVideoDetails>(row.youtube, {} as FullVideoDetails);
  d.studio_done_at = nowIso();
  await c.env.DB.prepare("UPDATE clips SET youtube = ? WHERE id = ?").bind(JSON.stringify(d), id).run();
  await recordEvent(c.env.DB, "fullvideo.studio_done", id, {}, c.get("user").email);
  return c.json({ ok: true });
});

/**
 * The last resort, when Buffer won't take it: she uploads it herself ("Download for YouTube",
 * then YouTube Studio) and pastes the link here; without a link, the daily public-stats read
 * finds it by its title and marks it posted.
 */
clips.post("/:id/youtube/posted", async (c) => {
  const id = c.req.param("id");
  const body = await readJson<{ url?: string }>(c);
  const url = String(body?.url ?? "").trim();
  const vid = url.match(/(?:v=|youtu\.be\/|shorts\/|studio\.youtube\.com\/video\/)([\w-]{11})/)?.[1];
  if (!vid) return fail(c, 422, "Paste the video's YouTube link (it has watch?v= or youtu.be in it).", "move-or-remove-a-post");
  const row = await fullRow(c.env, id);
  if (!row?.full_video) return fail(c, 404, "That video is gone.");
  const link = `https://www.youtube.com/watch?v=${vid}`;
  const post = await c.env.DB.prepare("SELECT id FROM posts WHERE clip_id = ? AND platform = 'youtube' ORDER BY created_at DESC LIMIT 1").bind(id).first<{ id: string }>();
  if (post) await c.env.DB.prepare("UPDATE posts SET status = 'posted', url = ?, posted_at = ?, error = NULL WHERE id = ?").bind(link, nowIso(), post.id).run();
  else await c.env.DB.prepare("INSERT INTO posts (id, clip_id, platform, scheduled_at, status, url, posted_at) VALUES (?, ?, 'youtube', ?, 'posted', ?, ?)").bind(newId("pst"), id, nowIso(), link, nowIso()).run();
  await recordEvent(c.env.DB, "fullvideo.posted_by_hand", id, {}, c.get("user").email);
  return c.json({ ok: true, url: link });
});

// ---------------------------------------------------------------- Change look (re-render one clip)

export interface LookChangeState {
  status: ClipStatus;
  look: string | null;
  pending_look: string | null;
  raw_deleted_at: string | null;
  in_buffer: boolean;
}

/**
 * Why a clip's look can't change right now, as the sentence she sees, or null when it can.
 * Pure (unit-tested): the route only loads the state and acts on the answer.
 */
export function lookChangeRefusal(clip: LookChangeState | null, look: unknown, sameLayout: boolean, sameLookOk = false): { status: 404 | 409 | 422; error: string } | null {
  if (!clip || clip.status === "deleted") return { status: 404, error: "That clip is gone." };
  if (!isLookId(look)) return { status: 422, error: "Pick one of the looks in the list." };
  if (clip.in_buffer) return { status: 409, error: "This clip is already loaded into Buffer. Remove it from the Calendar first, then change its look." };
  if (clip.pending_look) return { status: 409, error: "This clip is already getting a new look. It will be ready in about a minute." };
  if (clip.raw_deleted_at) return { status: 409, error: "The original video for this clip was cleared to save space, so its look can't change. Dump that video again to get new looks." };
  // Change music keeps the look on purpose (sameLookOk); a Change look to the same look is refused.
  if (!sameLookOk && clip.look === look && (!isGridLook(look) || sameLayout)) return { status: 409, error: "It already has that look. Pick a different one." };
  return null;
}

/** Why Try another version with notes can't start now, in her words; null when it can. Pure. */
export function againRefusal(clip: Omit<LookChangeState, "look"> & { look?: string | null } | null): { status: 404 | 409; error: string } | null {
  if (!clip || clip.status === "deleted") return { status: 404, error: "That clip is gone." };
  if (clip.in_buffer) return { status: 409, error: "This clip is already loaded into Buffer. Remove it from the Calendar first, then try another version." };
  if (clip.pending_look) return { status: 409, error: "A new version of this clip is already on its way. It will be ready in a few minutes." };
  if (clip.raw_deleted_at) return { status: 409, error: "The original video for this clip was cleared to save space, so it can't be cut again. Dump that video again to get new versions." };
  return null;
}

interface CellClipDb {
  id: string;
  dump_id: string;
  hook_text: string;
  start_s: number;
  end_s: number;
  look: string | null;
  media_token: string | null;
  cover_r2_key: string | null;
  media_version: number;
  status: ClipStatus;
}

export interface CellOption {
  id: string;
  hook_text: string;
  seconds: number;
  look_name: string | null;
  cover_url: string | null;
}

function cellOption(r: CellClipDb): CellOption {
  return {
    id: r.id,
    hook_text: r.hook_text,
    seconds: Math.round((r.end_s - r.start_s) * 10) / 10,
    look_name: lookById(r.look)?.name ?? null,
    // The public link expires 30 days after posting; her own screens still show the cover.
    cover_url: r.media_token && r.cover_r2_key ? `/media/${r.media_token}?cover=1${r.media_version ? `&v=${r.media_version}` : ""}` : r.cover_r2_key ? `/api/clips/${r.id}/cover` : null,
  };
}

const CELL_SELECT = "SELECT id, dump_id, hook_text, start_s, end_s, look, media_token, cover_r2_key, media_version, status FROM clips";

/** What a grid cell can show: this dump's other clips, approved clips from her library, this moment closer. */
clips.get("/:id/cells", async (c) => {
  const clip = await c.env.DB.prepare(`${CELL_SELECT} WHERE id = ?`).bind(c.req.param("id")).first<CellClipDb>();
  if (!clip || clip.status === "deleted") return fail(c, 404, "That clip is gone.");
  const { results: same } = await c.env.DB.prepare(`${CELL_SELECT} WHERE dump_id = ? AND id != ? AND status != 'deleted' ORDER BY score DESC LIMIT 40`).bind(clip.dump_id, clip.id).all<CellClipDb>();
  const { results: library } = await c.env.DB.prepare(`${CELL_SELECT} WHERE dump_id != ? AND status = 'approved' ORDER BY reviewed_at DESC LIMIT 40`).bind(clip.dump_id).all<CellClipDb>();
  return c.json({ self: cellOption(clip), dump: same.map(cellOption), library: library.map(cellOption), zooms: ZOOMS });
});

type Ctx = Context<{ Bindings: Env; Variables: Vars }>;

export interface RerenderRow {
  id: string;
  dump_id: string;
  status: ClipStatus;
  look: string | null;
  layout: string | null;
  pending_look: string | null;
  raw_deleted_at: string | null;
  edited_with: string | null;
}

export async function rerenderRow(env: Env, id: string): Promise<RerenderRow | null> {
  return env.DB.prepare("SELECT c.id, c.dump_id, c.status, c.look, c.layout, c.pending_look, c.edited_with, a.raw_deleted_at FROM clips c JOIN assets a ON a.id = c.asset_id WHERE c.id = ?")
    .bind(id)
    .first<RerenderRow>();
}

clips.post("/:id/look", async (c) => {
  const body = await readJson<{ look?: string; layout?: unknown }>(c);
  return rerender(c, c.req.param("id"), body?.look, body?.layout, {});
});

/** Change music: none, or one of her songs; the clip keeps its look. Her own edit (CapCut) keeps its music. */
clips.post("/:id/music", async (c) => {
  const id = c.req.param("id");
  const body = await readJson<{ music?: string }>(c);
  const row = await rerenderRow(c.env, id);
  if (row?.edited_with) return fail(c, 409, "This clip is your own edit, so its music stays as you made it. Change it in your editing app and upload it again.", "looks-and-styles");
  const tracks = await tracksOf(c.env);
  const music = body?.music === "none" ? "none" : tracks.find((t) => t.id === body?.music)?.id;
  if (!music) return fail(c, 422, "Pick No music or one of your songs.", "looks-and-styles");
  return rerender(c, id, row?.look ?? "clean", undefined, { music, sameLookOk: true });
});

/** A final photo (owner, 7 Nov 2026): JPEG, PNG or WebP, up to this size. */
export const FINAL_PHOTO_TYPES: Record<string, string> = { "image/jpeg": "jpg", "image/png": "png", "image/webp": "webp" };
export const FINAL_PHOTO_MAX_BYTES = 15 * 1024 * 1024;

/**
 * Add a final photo (owner, 7 Nov 2026: a clip that shows the room half done "must END on the finished
 * product"). The photo is stored in the clip's folder and the clip is made again in its look, ending on
 * the photo (held with a gentle push-in, under the end card). The current version stays until then.
 */
clips.post("/:id/final-photo", async (c) => {
  const id = c.req.param("id");
  const row = await rerenderRow(c.env, id);
  if (!row || row.status === "deleted") return fail(c, 404, "That clip is gone.", "review-and-approve-clips");
  if (row.edited_with) return fail(c, 409, "This clip is your own edit. Add the photo in your editing app and upload it again.", "looks-and-styles");
  const type = (c.req.header("content-type") ?? "").split(";")[0].trim().toLowerCase();
  const ext = FINAL_PHOTO_TYPES[type];
  if (!ext) return fail(c, 422, "Pick a JPEG, PNG or WebP photo.", "review-and-approve-clips");
  const bytes = new Uint8Array(await c.req.arrayBuffer());
  if (!bytes.length) return fail(c, 422, "The photo was empty. Pick it again.", "review-and-approve-clips");
  if (bytes.length > FINAL_PHOTO_MAX_BYTES) return fail(c, 413, "That photo is over 15 MB. Pick a smaller copy.", "review-and-approve-clips");
  const key = `clips/${row.dump_id}/${id}-final-${Date.now().toString(36)}.${ext}`;
  await c.env.FILES.put(key, bytes, { httpMetadata: { contentType: type } });
  await c.env.DB.prepare("UPDATE clips SET final_photo_key = ? WHERE id = ?").bind(key, id).run();
  await recordEvent(c.env.DB, "clip.final_photo", id, { bytes: bytes.length }, c.get("user").email);
  return rerender(c, id, row.look ?? "clean", undefined, { sameLookOk: true });
});

/** Take the final photo off: the clip is made again without it. */
clips.delete("/:id/final-photo", async (c) => {
  const id = c.req.param("id");
  const row = await rerenderRow(c.env, id);
  if (!row || row.status === "deleted") return fail(c, 404, "That clip is gone.", "review-and-approve-clips");
  await c.env.DB.prepare("UPDATE clips SET final_photo_key = NULL WHERE id = ?").bind(id).run();
  return rerender(c, id, row.look ?? "clean", undefined, { sameLookOk: true });
});

/**
 * Try another version. With notes ("what to change"): the clip's video is cut again, steered by them
 * (moment, hook, pace, look), away from the moment she has; the current clip stays until the new one
 * replaces it. Without notes: a different look, picked at random from the ones in her mix.
 */
clips.post("/:id/another", async (c) => {
  const id = c.req.param("id");
  const body = await readJson<{ notes?: string }>(c);
  const notes = String(body?.notes ?? "").replace(/\s+/g, " ").trim().slice(0, 1000);
  const row = await rerenderRow(c.env, id);
  if (notes) return againWithNotes(c, id, row, notes);
  const editing = editingFromStored(await getSetting<StoredEditing>(c.env.DB, "editing", {}));
  const pool = editing.looks.filter((l) => l !== row?.look);
  const pick = (pool.length ? pool : LOOK_IDS.filter((l) => l !== row?.look))[crypto.getRandomValues(new Uint32Array(1))[0] % Math.max(1, pool.length || LOOK_IDS.length - 1)];
  return rerender(c, id, pick, undefined, {});
});

/**
 * One-tap fixes (shared/fixes.ts): "End on the finished room", "Less blur", "Different opening",
 * "Shorter", "Use a photo ending". Each re-plans the clip through Try another version, with the
 * keys for the engine and the same words in the notes. The current version is kept to compare.
 */
clips.post("/:id/fix", async (c) => {
  const id = c.req.param("id");
  const body = await readJson<{ fixes?: unknown; notes?: string }>(c);
  const fixes = cleanFixes(body?.fixes);
  if (!fixes.length) return fail(c, 422, "Pick what to fix.", "review-and-approve-clips");
  const notes = String(body?.notes ?? "").replace(/\s+/g, " ").trim().slice(0, 600);
  return againWithNotes(c, id, await rerenderRow(c.env, id), notes, fixes);
});

/** Compare versions: the earlier versions of this clip, each playable. */
clips.get("/:id/versions", async (c) => c.json({ versions: await listVersions(c.env, c.req.param("id")) }));

/** One earlier version's video (or its cover with ?cover=1), for her own screens. */
clips.get("/:id/versions/:vid/media", async (c) => {
  const v = await c.env.DB.prepare("SELECT r2_key, cover_r2_key FROM clip_versions WHERE id = ? AND clip_id = ?").bind(c.req.param("vid"), c.req.param("id")).first<{ r2_key: string; cover_r2_key: string | null }>();
  const key = c.req.query("cover") ? v?.cover_r2_key : v?.r2_key;
  if (!key) return c.text("Not found", 404);
  return stream(c, c.env.FILES, key, c.req.query("cover") ? "image/jpeg" : "video/mp4");
});

/** "Keep this one": an earlier version goes back on the clip; the one it replaces is kept to compare. */
clips.post("/:id/versions/:vid/keep", async (c) => {
  const id = c.req.param("id");
  const row = await c.env.DB.prepare("SELECT dump_id, status, pending_look FROM clips WHERE id = ?").bind(id).first<{ dump_id: string; status: ClipStatus; pending_look: string | null }>();
  if (!row || row.status === "deleted") return fail(c, 404, "That clip is gone.", "review-and-approve-clips");
  if (row.pending_look) return fail(c, 409, "A new version is still being made. Wait for it, then compare.", "review-and-approve-clips");
  if (await lockedByBuffer(c.env, id)) return fail(c, 409, "This clip is already loaded into Buffer. Remove it from the Calendar first.", "review-and-approve-clips");
  if (!(await restoreVersion(c.env, id, c.req.param("vid")))) return fail(c, 404, "That version is gone.", "review-and-approve-clips");
  // A voice over made for the other version no longer fits.
  await removeVoiceOver(c.env, id);
  await autoVoiceDump(c.env, row.dump_id);
  await recordEvent(c.env.DB, "clip.version_kept", id, {}, c.get("user").email);
  const updated = await c.env.DB.prepare(`${CLIP_SELECT} WHERE c.id = ?`).bind(id).first<ClipDb>();
  return c.json({ clip: updated ? toView(updated) : null });
});

/** Pick another style (look) of the same cut as this clip's main one; the old main becomes a style. */
clips.post("/:id/style", async (c) => {
  const id = c.req.param("id");
  const body = await readJson<{ style_id?: string }>(c);
  const main = await c.env.DB.prepare("SELECT id, status FROM clips WHERE id = ? AND style_of IS NULL").bind(id).first<{ id: string; status: ClipStatus }>();
  const pick = body?.style_id ? await c.env.DB.prepare("SELECT id, status FROM clips WHERE id = ? AND style_of = ?").bind(body.style_id, id).first<{ id: string; status: ClipStatus }>() : null;
  if (!main || !pick) return fail(c, 404, "That style is gone.", "looks-and-styles");
  if (main.status !== "draft") return fail(c, 409, "Pick a style before you approve the clip. Move it back to New first.", "looks-and-styles");
  await c.env.DB.batch([
    c.env.DB.prepare("UPDATE clips SET style_of = ? WHERE style_of = ? AND id != ?").bind(pick.id, id, pick.id),
    c.env.DB.prepare("UPDATE clips SET style_of = NULL, hidden = 0 WHERE id = ?").bind(pick.id),
    c.env.DB.prepare("UPDATE clips SET style_of = ? WHERE id = ?").bind(pick.id, id),
  ]);
  await recordEvent(c.env.DB, "clip.style_picked", pick.id, {}, c.get("user").email);
  const updated = await c.env.DB.prepare(`${CLIP_SELECT} WHERE c.id = ?`).bind(pick.id).first<ClipDb>();
  return c.json({ clip: updated ? toView(updated) : null });
});

/** Try another version with her notes: one new cut of this clip's video, swapped in when ready (worker/jobs/cut.ts applyAgain). */
async function againWithNotes(c: Ctx, id: string, row: RerenderRow | null, notes: string, fixes: FixKey[] = []) {
  const r = await startAgain(c.env, id, row, notes, fixes, c.get("user").email);
  if (!r.ok) return fail(c, r.status, r.error, r.guide);
  const updated = await c.env.DB.prepare(`${CLIP_SELECT} WHERE c.id = ?`).bind(id).first<ClipDb>();
  return c.json({ jobId: r.jobId, clip: updated ? toView(updated) : null });
}

type Started = { ok: true; jobId: string } | { ok: false; status: 404 | 409 | 422 | 502; error: string; guide: string };

/** Start Try another version with notes; the sentence she sees when it can't start. Shared by the clip and partly-keep routes. */
export async function startAgain(env: Env, id: string, row: RerenderRow | null, notes: string, fixes: FixKey[], actor: string): Promise<Started> {
  const refused = againRefusal(row ? { ...row, in_buffer: await lockedByBuffer(env, id) } : null);
  if (refused) return { ok: false, ...refused, guide: "review-and-approve-clips" };
  // pending_look keeps its current look: Review shows "working on it" and the buttons wait.
  // One-tap fixes ride as keys (again_fixes → spec.fixes) and as words in the notes (change_request).
  await env.DB.prepare("UPDATE clips SET again_notes = ?, again_fixes = ?, pending_look = ?, pending_layout = NULL, pending_music = NULL, rerender_error = NULL WHERE id = ?").bind(fixWords(fixes, notes), JSON.stringify(fixes), row!.look ?? "clean", id).run();
  const job = await dispatchJob(env, "cut", `${row!.dump_id}/${id}/again`);
  if (!job.dispatched) {
    await env.DB.prepare("UPDATE clips SET pending_look = NULL, keep_words_on_again = 0, rerender_error = ? WHERE id = ?").bind("We couldn't start the new version. Try again in a minute.", id).run();
    return { ok: false, status: 502, error: "We couldn't start the new version. Try again in a minute.", guide: "reconnect-github" };
  }
  await env.DB.prepare("UPDATE clips SET rerender_job_id = ? WHERE id = ?").bind(job.jobId, id).run();
  await recordEvent(env.DB, "clip.again_requested", id, { words: notes ? notes.split(" ").length : 0, fixes }, actor);
  log.info("clip.again", {});
  return { ok: true, jobId: job.jobId };
}

/** Queue a re-render of one clip (a new look, new cells, or new music); the old file plays until it is ready. */
async function rerender(c: Ctx, id: string, look: unknown, layoutInput: unknown, opts: { music?: string; sameLookOk?: boolean }) {
  const row = await rerenderRow(c.env, id);
  let layout: GridLayout | null = null;
  if (row && isLookId(look) && isGridLook(look)) {
    if (layoutInput !== undefined) {
      // The clip's own shots ("part" cells) and its hero ending must be files of this clip's dump.
      const { results: own } = await c.env.DB.prepare("SELECT id FROM assets WHERE dump_id = ?").bind(row.dump_id).all<{ id: string }>();
      layout = cleanGridLayout(look, layoutInput, new Set(own.map((a) => a.id)));
      if (!layout) return fail(c, 422, `Pick something for all ${cellCount(look)} cells, with this clip in at least one of them.`, "looks-and-styles");
      // Her new picks keep the hero ending the engine gave the grid (every clip ends on its hero).
      const saved = parseJson<GridLayout | null>(row.layout, null);
      if (!layout.ending && saved?.ending) layout = { ...layout, ending: saved.ending };
      for (const cell of layout.cells) {
        if (cell.kind !== "clip") continue;
        const other = await c.env.DB.prepare("SELECT dump_id, status FROM clips WHERE id = ?").bind(cell.clip_id).first<{ dump_id: string; status: ClipStatus }>();
        if (!other || other.status === "deleted" || (other.dump_id !== row.dump_id && other.status !== "approved"))
          return fail(c, 422, "One of the cells points at a clip that is gone. Pick it again.", "looks-and-styles");
      }
    } else if (opts.sameLookOk && row.look === look && row.layout) {
      layout = parseJson<GridLayout | null>(row.layout, null);
    } else {
      const { results } = await c.env.DB.prepare("SELECT id FROM clips WHERE dump_id = ? AND id != ? AND status != 'deleted' ORDER BY score DESC LIMIT 8").bind(row.dump_id, row.id).all<{ id: string }>();
      layout = defaultGridLayout(look, results.map((r) => r.id));
    }
  }
  const state = row ? { ...row, in_buffer: await lockedByBuffer(c.env, id) } : null;
  const sameLayout = !!row && JSON.stringify(parseJson(row.layout, null)) === JSON.stringify(layout);
  const refused = lookChangeRefusal(state, look, sameLayout, !!opts.sameLookOk);
  if (refused) return fail(c, refused.status, refused.error, "looks-and-styles");
  // The old file stays live; the job writes <clip>-v<n+1>.mp4 and applyRerender swaps it in.
  await c.env.DB.prepare("UPDATE clips SET pending_look = ?, pending_layout = ?, pending_music = ?, rerender_error = NULL WHERE id = ?")
    .bind(look as LookId, layout ? JSON.stringify(layout) : null, opts.music ?? null, id)
    .run();
  const job = await dispatchJob(c.env, "cut", `${row!.dump_id}/${id}`);
  if (!job.dispatched) {
    await c.env.DB.prepare("UPDATE clips SET pending_look = NULL, pending_layout = NULL, pending_music = NULL, rerender_error = ? WHERE id = ?").bind("We couldn't start the new look. Try again in a minute.", id).run();
    return fail(c, 502, "We couldn't start the new look. Try again in a minute.", "reconnect-github");
  }
  await c.env.DB.prepare("UPDATE clips SET rerender_job_id = ? WHERE id = ?").bind(job.jobId, id).run();
  await recordEvent(c.env.DB, opts.music ? "clip.music_requested" : "clip.look_requested", id, { look, from: row!.look, music: opts.music ? (opts.music === "none" ? "none" : "song") : undefined }, c.get("user").email);
  log.info("clip.look", { grid: !!layout });
  const updated = await c.env.DB.prepare(`${CLIP_SELECT} WHERE c.id = ?`).bind(id).first<ClipDb>();
  return c.json({ jobId: job.jobId, clip: updated ? toView(updated) : null });
}

// ---------------------------------------------------------------- partly keep (phase 2, switch "keepPartly")

/** The shortest a trimmed clip may be, in seconds. */
export const TRIM_MIN_SECONDS = 3;
export const PARTLY_MODES = ["trim", "redo_words", "recut_keep_words"] as const;
export type PartlyMode = (typeof PARTLY_MODES)[number];

interface PartlyRow extends RerenderRow {
  number: number | null;
  start_s: number;
  end_s: number;
  parts: string | null;
  full_video: number;
}

/**
 * Where a trim lands: the clip's own stretch with `cutStart` seconds off the start and `cutEnd` off
 * the end, or the sentence she sees when it can't. Pure (unit-tested).
 */
export function trimTarget(clip: { start_s: number; end_s: number; parts: string | null }, cutStart: unknown, cutEnd: unknown): { ok: true; start_s: number; end_s: number } | { ok: false; error: string } {
  const parts = parseJson<unknown>(clip.parts, null);
  if (Array.isArray(parts) && parts.length > 1) return { ok: false, error: "This clip joins more than one moment, so it can't be trimmed. Try another version instead." };
  const a = Number(cutStart ?? 0);
  const b = Number(cutEnd ?? 0);
  if (!Number.isFinite(a) || !Number.isFinite(b) || a < 0 || b < 0) return { ok: false, error: "Say how many seconds to take off the start and the end." };
  if (a === 0 && b === 0) return { ok: false, error: "Take at least a little off the start or the end." };
  const start = Math.round((clip.start_s + a) * 100) / 100;
  const end = Math.round((clip.end_s - b) * 100) / 100;
  if (end - start < TRIM_MIN_SECONDS) return { ok: false, error: `That leaves less than ${TRIM_MIN_SECONDS} seconds. Take off less.` };
  return { ok: true, start_s: start, end_s: end };
}

async function partlyRow(env: Env, id: string): Promise<PartlyRow | null> {
  return env.DB.prepare("SELECT c.id, c.dump_id, c.status, c.look, c.layout, c.pending_look, c.edited_with, c.number, c.start_s, c.end_s, c.parts, c.full_video, a.raw_deleted_at FROM clips c JOIN assets a ON a.id = c.asset_id WHERE c.id = ?")
    .bind(id)
    .first<PartlyRow>();
}

type PartlyDone = { ok: true; jobId: string | null } | { ok: false; status: 404 | 409 | 422 | 502; error: string; guide: string };

/** Trim the start or end (same look, same words) or recut keeping the caption, for one clip. */
async function partlyOne(env: Env, row: PartlyRow | null, mode: "trim" | "recut_keep_words", body: { cut_start_s?: unknown; cut_end_s?: unknown }, actor: string): Promise<PartlyDone> {
  if (!row || row.status === "deleted") return { ok: false, status: 404, error: "That clip is gone.", guide: "review-and-approve-clips" };
  if (row.full_video) return { ok: false, status: 409, error: "This is your full video for YouTube: it goes up whole, so it isn't trimmed or recut.", guide: "review-and-approve-clips" };
  if (mode === "recut_keep_words") {
    await env.DB.prepare("UPDATE clips SET keep_words_on_again = 1 WHERE id = ? AND pending_look IS NULL").bind(row.id).run();
    const r = await startAgain(env, row.id, row, "", [], actor);
    if (!r.ok) {
      await env.DB.prepare("UPDATE clips SET keep_words_on_again = 0 WHERE id = ? AND pending_look IS NULL").bind(row.id).run();
      return r;
    }
    return r;
  }
  const refused = againRefusal({ ...row, in_buffer: await lockedByBuffer(env, row.id) });
  if (refused) return { ok: false, ...refused, error: refused.error.replace("try another version", "trim it").replace("cut again", "trimmed"), guide: "review-and-approve-clips" };
  if (row.look && isLookId(row.look) && isGridLook(row.look)) return { ok: false, status: 409, error: "This clip is a grid of moments, so it can't be trimmed. Try another version instead.", guide: "looks-and-styles" };
  const t = trimTarget(row, body.cut_start_s, body.cut_end_s);
  if (!t.ok) return { ok: false, status: 422, error: t.error, guide: "review-and-approve-clips" };
  // Same look, same words: only the stretch changes (worker/jobs/cut.ts buildRerenderSpec/applyRerender).
  await env.DB.prepare("UPDATE clips SET pending_trim = ?, pending_look = ?, pending_layout = NULL, pending_music = NULL, rerender_error = NULL WHERE id = ?").bind(JSON.stringify([t.start_s, t.end_s]), row.look ?? "clean", row.id).run();
  const job = await dispatchJob(env, "cut", `${row.dump_id}/${row.id}`);
  if (!job.dispatched) {
    await env.DB.prepare("UPDATE clips SET pending_look = NULL, pending_trim = NULL, rerender_error = ? WHERE id = ?").bind("We couldn't start the trim. Try again in a minute.", row.id).run();
    return { ok: false, status: 502, error: "We couldn't start the trim. Try again in a minute.", guide: "reconnect-github" };
  }
  await env.DB.prepare("UPDATE clips SET rerender_job_id = ? WHERE id = ?").bind(job.jobId, row.id).run();
  await recordEvent(env.DB, "clip.trim_requested", row.id, { seconds: Math.round((t.end_s - t.start_s) * 10) / 10 }, actor);
  return { ok: true, jobId: job.jobId };
}

/** Keep the cut, redo the words: new caption, hashtags and hook for drafts in one upload (one words pass). */
async function redoWords(env: Env, rows: PartlyRow[], actor: string): Promise<{ done: number; skipped: number; first: PartlyDone | null }> {
  let skipped = 0;
  let first: PartlyDone | null = null;
  const byDump = new Map<string, number[]>();
  for (const r of rows) {
    const why: string | null = r.status === "deleted" ? "That clip is gone." : r.full_video ? "This is your full video for YouTube: edit its title and description instead." : r.status !== "draft" ? "Only clips still in New can get new words. Move it back to New first." : r.edited_with ? "This clip has your own edit in it, so its words stay. Edit the caption instead." : r.pending_look ? "A new version of this clip is already on its way. It will be ready in a few minutes." : r.number === null ? "This clip can't get new words. Edit the caption instead." : null;
    if (why) {
      skipped++;
      first ??= { ok: false, status: r.status === "deleted" ? 404 : 409, error: why, guide: "edit-a-caption" };
      continue;
    }
    byDump.set(r.dump_id, [...(byDump.get(r.dump_id) ?? []), r.number!]);
  }
  let done = 0;
  for (const [dumpId, numbers] of byDump) {
    const r = await rewriteDumpWords(env, dumpId, numbers);
    if (!r) {
      skipped += numbers.length;
      first ??= { ok: false, status: 409, error: "That upload is still being worked on. Try again once its clips are ready.", guide: "edit-a-caption" };
      continue;
    }
    done += numbers.length;
    await recordEvent(env.DB, "dump.rewrite_words", dumpId, { ...r, by: "partly keep" }, actor);
  }
  return { done, skipped, first: done ? { ok: true, jobId: null } : first };
}

/**
 * Partly keep one clip (switch "keepPartly"): trim the start or end, keep the cut and redo the
 * words, or recut and keep the caption. The clip plays its current file until the new one is in.
 */
clips.post("/:id/partly", async (c) => {
  if (!upgradesFor(c.env).keepPartly) return fail(c, 422, "This studio doesn't have partly keep yet.");
  const id = c.req.param("id");
  const body = await readJson<{ mode?: string; cut_start_s?: unknown; cut_end_s?: unknown }>(c);
  const mode = body?.mode;
  if (!PARTLY_MODES.includes(mode as PartlyMode)) return fail(c, 400, "Pick trim, redo the words, or recut and keep the caption.");
  const row = await partlyRow(c.env, id);
  const r = mode === "redo_words" ? (row ? (await redoWords(c.env, [row], c.get("user").email)).first! : ({ ok: false, status: 404, error: "That clip is gone.", guide: "review-and-approve-clips" } as const)) : await partlyOne(c.env, row, mode as "trim" | "recut_keep_words", body ?? {}, c.get("user").email);
  if (!r.ok) return fail(c, r.status, r.error, r.guide);
  log.info("clip.partly", { mode });
  const updated = await c.env.DB.prepare(`${CLIP_SELECT} WHERE c.id = ?`).bind(id).first<ClipDb>();
  return c.json({ jobId: r.jobId, clip: updated ? toView(updated) : null });
});

// ---------------------------------------------------------------- her own edit (hand-back)

/**
 * "Replace with my edit": her finished video from CapCut, InShot or another app, already uploaded
 * (kind "edit", key edits/<clip>/<upload>). The header is read here so a wrong shape or length is
 * refused at once, in words that say what to change in the app; the cut job then measures it
 * again, levels the loudness, makes the cover and swaps it in (the current file plays meanwhile).
 */
clips.post("/:id/replace", async (c) => {
  const id = c.req.param("id");
  const body = await readJson<{ id?: string; key?: string; app?: string }>(c);
  const app = isHandoffApp(body?.app) ? body!.app! : "other";
  const appName = app === "other" ? "your editing app" : HANDOFF[app as keyof typeof HANDOFF].name;
  const clip = await c.env.DB.prepare("SELECT id, dump_id, status, platforms FROM clips WHERE id = ?").bind(id).first<{ id: string; dump_id: string; status: ClipStatus; platforms: string }>();
  if (!clip || clip.status === "deleted") return fail(c, 404, "That clip is gone.");
  const key = String(body?.key ?? "");
  if (!/^upl_[a-z0-9]{8,40}$/.test(String(body?.id ?? "")) || key !== `edits/${id}/${body!.id}`) return fail(c, 400, "That upload is not an edit of this clip.", "edit-in-capcut");
  if (await lockedByBuffer(c.env, id)) {
    await c.env.FILES.delete(key);
    return fail(c, 409, "This clip is already loaded into Buffer. Remove it from the Calendar first, then replace it.", "move-or-remove-a-post");
  }
  const probe = await probeR2(c.env.FILES, key);
  const ok = checkEdit(probe, parseJson<Platform[]>(clip.platforms, [...PLATFORMS]), appName);
  if (!ok.ok) {
    await c.env.FILES.delete(key);
    return fail(c, 422, ok.error, "edit-in-capcut");
  }
  const started = await startHandback(c.env, clip, app, key);
  if (!started.ok) return fail(c, 409, started.error, "edit-in-capcut");
  await c.env.DB.prepare("UPDATE clips SET rerender_error = NULL WHERE id = ?").bind(id).run();
  await recordEvent(c.env.DB, "clip.edit_uploaded", id, { app, seconds: Math.round(probe!.duration_s) }, c.get("user").email);
  log.info("clip.handback", { app });
  const row = await c.env.DB.prepare(`${CLIP_SELECT} WHERE c.id = ?`).bind(id).first<ClipDb>();
  return c.json({ jobId: started.jobId, clip: row ? toView(row) : null, measured: probe });
});

// ---------------------------------------------------------------- her voice over on a clip (Review)

/** Remove: the clip goes back to its own sound (the voice over and its mixed file are deleted). */
clips.post("/:id/voice-over/remove", async (c) => {
  const id = c.req.param("id");
  if (await lockedByBuffer(c.env, id)) return fail(c, 409, "This clip is already loaded into Buffer. Remove it from the Calendar first.", "move-or-remove-a-post");
  const n = await removeVoiceOver(c.env, id);
  if (!n) return fail(c, 404, "This clip has no voice over.", "record-your-voice");
  await recordEvent(c.env.DB, "voice.removed", id, {}, c.get("user").email);
  const row = await c.env.DB.prepare(`${CLIP_SELECT} WHERE c.id = ?`).bind(id).first<ClipDb>();
  return c.json({ ok: true, clip: row ? toView(row) : null });
});

/**
 * Camera sound under her voice over (Review): "keep" turns the camera's sound back on, quietly, under
 * the voice; "off" plays music under it instead. Only the mix is redone: the same voice, the same words.
 */
clips.post("/:id/voice-over/camera", async (c) => {
  const id = c.req.param("id");
  const body = await readJson<{ camera?: string }>(c);
  if (!(UNDER_VOICE as readonly string[]).includes(String(body?.camera))) return fail(c, 422, "Pick Off or Keep for the camera sound under the voice over.", "record-your-voice");
  const camera = body!.camera as UnderVoice;
  const n = await c.env.DB.prepare("SELECT id, status, mix_status FROM narrations WHERE clip_id = ? AND mix_status IS NOT NULL ORDER BY created_at DESC LIMIT 1").bind(id).first<{ id: string; status: string; mix_status: string }>();
  if (!n) return fail(c, 404, "This clip has no voice over.", "record-your-voice");
  if (n.mix_status === "mixing") return fail(c, 409, "The voice over is still being added. Try again once it shows on the clip.", "record-your-voice");
  if (await lockedByBuffer(c.env, id)) return fail(c, 409, "This clip is already loaded into Buffer. Remove it from the Calendar first.", "move-or-remove-a-post");
  await c.env.DB.prepare("UPDATE narrations SET camera_under = ? WHERE clip_id = ? AND mix_status IS NOT NULL").bind(camera, id).run();
  const started = n.status === "ready" ? await remixVoiceOver(c.env, id) : 0;
  await recordEvent(c.env.DB, "voice.camera", id, { camera }, c.get("user").email);
  const row = await c.env.DB.prepare(`${CLIP_SELECT} WHERE c.id = ?`).bind(id).first<ClipDb>();
  return c.json({ ok: true, remixing: started > 0, clip: row ? toView(row) : null });
});

/** Add voice over (Review): a script to start from, fitted to the clip, and whether her voice is saved yet. */
clips.post("/:id/voice-over/draft", async (c) => {
  // The clip's shots and the dump's notes for the voice reach the script (Follow-on V).
  const clip = await clipForScript(c.env, c.req.param("id"));
  if (!clip) return fail(c, 404, "That clip is gone.");
  return c.json({ script: await draftScript(c.env, clip), has_voice: await voiceReady(c.env) });
});

/** Add, or Redo with her own words: the script she wrote is voiced and mixed into just this clip. */
clips.post("/:id/voice-over", async (c) => {
  const id = c.req.param("id");
  const body = await readJson<{ script?: string; camera?: string }>(c);
  const script = String(body?.script ?? "").replace(/\s+/g, " ").trim();
  // What plays under it, picked in the Add voice over box (omitted: her last pick on this clip, else Settings → Sound).
  const camera = body?.camera === undefined ? undefined : (UNDER_VOICE as readonly string[]).includes(String(body.camera)) ? (body.camera as UnderVoice) : null;
  if (camera === null) return fail(c, 422, "Pick Off or Keep for the camera sound under the voice over.", "record-your-voice");
  const clip = await c.env.DB.prepare("SELECT start_s, end_s, status FROM clips WHERE id = ?").bind(id).first<{ start_s: number; end_s: number; status: ClipStatus }>();
  if (!clip || clip.status === "deleted") return fail(c, 404, "That clip is gone.");
  if (script.length < 10) return fail(c, 422, "Write a sentence or two for the voice over.", "record-your-voice");
  const seconds = clip.end_s - clip.start_s;
  const words = script.split(" ").length;
  if (words > maxWords(seconds)) return fail(c, 422, `That's ${words} words; this ${Math.round(seconds)}-second clip has room for about ${maxWords(seconds)}. Shorten it a little.`, "record-your-voice");
  if (!(await voiceReady(c.env))) return fail(c, 409, "Record your voice first, on Voice overs, or pick a stock voice in Settings → Sound.", "record-your-voice");
  if (await lockedByBuffer(c.env, id)) return fail(c, 409, "This clip is already loaded into Buffer. Remove it from the Calendar first.", "move-or-remove-a-post");
  const r = await redoVoiceOver(c.env, id, script, camera);
  if (!r.batch) return fail(c, 502, "The voice over could not start. Try again in a minute.", "reconnect-github");
  await recordEvent(c.env.DB, "voice.redo", id, { words }, c.get("user").email);
  const row = await c.env.DB.prepare(`${CLIP_SELECT} WHERE c.id = ?`).bind(id).first<ClipDb>();
  return c.json({ ok: true, clip: row ? toView(row) : null });
});
