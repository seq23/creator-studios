// The text a clip's post carries when it goes to a platform (studio fix, 23 Oct 2026): the engine's
// final caption (shared/postText.ts layout), "Made with AI" where this studio asks for it, and the
// studio's link swapped for this platform's tracking link (utm_source=<platform>, utm_medium=social,
// utm_campaign=<studio slug>, utm_content=<clip tag>). The link used is recorded on the post.
import type { Env } from "../env";
import { readStudioRules } from "./studioRules";
import { AI_NOTE_TAIL, postText, swapLink, trackedLink, type TrackSource } from "@shared/postText";
import { clipTag } from "@shared/clipNumber";
import { studioSlug } from "../env";

export interface ClipForPost {
  caption: string;
  hashtags: string;
  ai_voice: number;
  uses_ai_images?: number | null;
  number?: number | null;
  version?: number | null;
  dump_created_at?: string | null;
  /** The engine's clip type: set (and not "imported") = the caption is final, sent as written. */
  clip_type?: string | null;
  /** Letter H: her own text per platform (JSON) and her link for this clip. */
  platform_text?: string | null;
  link?: string | null;
}

/** SQL columns the post loaders add so clipPostText has what it needs (c = clips). */
export const POST_TEXT_COLUMNS = "c.platform_text, c.link, c.clip_type, c.uses_ai_images, c.number, c.version, (SELECT d.created_at FROM dumps d WHERE d.id = c.dump_id) AS dump_created_at";

/** What a platform gets on top of the shared caption (letter H). */
export interface SendOptions {
  /** Her own caption for this platform: sent as written (no hashtags added), with the AI note and #ad rules as ever. */
  override?: string;
  /** The post's own link and its /go/<id> address: the link in the text becomes the address. */
  go?: { url: string; own: string | null } | null;
}

export async function clipPostText(env: Env, row: ClipForPost, source: TrackSource, opts: SendOptions = {}): Promise<{ text: string; link: string | null; aiMade: boolean }> {
  const rules = await readStudioRules(env);
  const aiMade = row.ai_voice > 0 || rules.ai_note === "all" || !!row.uses_ai_images;
  const tag = clipTag(row.dump_created_at ?? "", row.number ?? null, row.version ?? 1, env.AUDIENCE_TIMEZONE);
  const campaign = studioSlug(env);
  const mine = opts.override !== undefined;
  const final = mine || (!!row.clip_type && row.clip_type !== "imported");
  // With a /go address the link is swapped for it below; the tracking tags are put on at the click (worker/routes/go.ts).
  const text0 = postText({ caption: mine ? opts.override! : row.caption, hashtags: mine ? "" : row.hashtags, aiMade, link: opts.go ? "" : rules.cta_link, source, campaign, tag, final });
  const text = opts.go ? withGoLink(text0, opts.go.url, [rules.cta_link, opts.go.own]) : text0;
  const dest = opts.go ? (opts.go.own || rules.cta_link) : rules.cta_link;
  return { text, link: dest ? trackedLink(dest, source, campaign, tag) : null, aiMade };
}

/** Every place her link (or the studio's) is written becomes the /go address; with none written, the address goes before the AI note. Pure. */
export function withGoLink(text: string, url: string, links: (string | null | undefined)[]): string {
  let out = text;
  for (const l of links) if (l) out = swapLink(out, l, url);
  if (out.includes(url)) return out;
  if (out.endsWith(AI_NOTE_TAIL)) return `${out.slice(0, -AI_NOTE_TAIL.length)}\n\n${url}${AI_NOTE_TAIL}`;
  return out ? `${out}\n\n${url}` : url;
}
