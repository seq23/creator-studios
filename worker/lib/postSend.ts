// What one post sends to Buffer (letter H, 21 Dec 2026): her own words for this platform where she wrote
// them, the shared caption where she did not, the title (YouTube), and the post's /go address.
// Built here once so the first send and the re-send say exactly the same thing.
import type { Env } from "../env";
import { readStudioRules } from "./studioRules";
import { clipPostText, type ClipForPost } from "./postText";
import { disclosedText } from "./clipping";
import { recordEvent } from "./db";
import { effectiveLink, goIdFor, goUrl } from "./postLinks";
import { overrideFor, readPlatformText, TEXT_LIMITS } from "@shared/platformText";
import type { TrackSource } from "@shared/postText";

export interface SendRow extends ClipForPost {
  id: string;
  platform: string;
  hook_text: string;
  go_id?: string | null;
  campaign_id?: string | null;
  disclosure?: string | null;
}

/** Her caption for this row's platform, read from the clip (nothing: the shared caption is sent). */
export const overrideOf = (row: SendRow) => overrideFor(readPlatformText(row.platform_text), row.platform);

export type Prepared =
  | { ok: true; title: string; text: string; link: string | null }
  | { ok: false; kind: "no_disclosure" | "too_long"; reason: string };

/**
 * `ov` is her caption for this platform AFTER the pre-send check (the check may have fixed words in it).
 * A text that does not fit the platform is refused here (held with the reason), never cut: the
 * server also refuses it when she saves it, this is the second wall for a row written some other way.
 */
export async function prepareSend(env: Env, row: SendRow, ov: { text?: string; title?: string }): Promise<Prepared> {
  const rules = await readStudioRules(env);
  const dest = effectiveLink(row.link, rules.cta_link);
  const id = dest ? await goIdFor(env, row.id, row.go_id) : null;
  const go = id ? { url: goUrl(env, id), own: row.link ?? null } : null;
  const source = row.platform as TrackSource;
  const made = await clipPostText(env, row, source, { override: ov.text, go });
  const text = row.campaign_id ? disclosedText(made.text, row.disclosure ?? "") : made.text;
  if (text == null) return { ok: false, kind: "no_disclosure", reason: "the caption could not start with the campaign's disclosure." };
  const key = row.platform === "youtube" ? "youtube_description" : (row.platform as "tiktok" | "instagram");
  const limit = TEXT_LIMITS[key];
  if ((ov.text !== undefined || go) && limit && text.length > limit) {
    return { ok: false, kind: "too_long", reason: `the ${row.platform === "youtube" ? "YouTube description" : `${row.platform === "tiktok" ? "TikTok" : "Instagram"} caption`} is ${text.length} characters with its link and notes, and the platform allows ${limit}.` };
  }
  if (ov.title !== undefined && ov.title.length > TEXT_LIMITS.youtube_title) {
    return { ok: false, kind: "too_long", reason: `the YouTube title is ${ov.title.length} characters and YouTube allows ${TEXT_LIMITS.youtube_title}.` };
  }
  return { ok: true, title: ov.title ?? row.hook_text, text, link: made.link };
}

/** A text the platform would refuse: the post is held with the reason (same wording as the check's holds), never cut. */
export async function holdTooLong(env: Env, postId: string, clipId: string, reason: string): Promise<void> {
  await env.DB.prepare("UPDATE posts SET status = 'unscheduled', buffer_post_id = NULL, error = ? WHERE id = ?").bind(`HELD_BY_CHECK: ${reason}`, postId).run();
  await recordEvent(env.DB, "post.held_by_check", postId, { clip_id: clipId, lane: undefined });
}
