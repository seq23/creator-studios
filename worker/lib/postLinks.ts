// The link on a post (letter H, 21 Dec 2026). The words Buffer gets carry <studio>/go/<id>, a short id
// that belongs to ONE post, so a click can be counted for that post and nothing else is kept:
// no IP address, no user agent, no cookie (post_clicks holds a number per post per day).
// The place /go sends a visitor is the post's own link (clips.link), else the studio's link from
// Settings, with the same tracking tags as before (shared/postText.ts trackedLink).
import type { Env } from "../env";
import { safeLink } from "@shared/safeLink";

// No 0/O/1/l/I: an id read aloud or typed from a screenshot is not misread.
const ALPHABET = "abcdefghjkmnpqrstuvwxyz23456789";
export const GO_ID_LENGTH = 8;
export const GO_ID_RE = /^[a-hj-km-np-z2-9]{8}$/;

export function newGoId(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(GO_ID_LENGTH));
  return Array.from(bytes, (b) => ALPHABET[b % ALPHABET.length]).join("");
}

export const goUrl = (env: Env, id: string): string => `${env.PUBLIC_BASE_URL.replace(/\/$/, "")}/go/${id}`;

/** The link this post points to: its own, else the studio's. Only a link safeLink accepts counts; otherwise null. */
export function effectiveLink(own: string | null | undefined, studio: string | null | undefined): string | null {
  for (const l of [own, studio]) {
    if (!l) continue;
    const s = safeLink(l);
    if (s.ok) return s.url;
  }
  return null;
}

/** The post's short id, made the first time it is needed and kept after (a re-send says the same one). Null when D1 cannot say. */
export async function goIdFor(env: Env, postId: string, known?: string | null): Promise<string | null> {
  if (known) return known;
  try {
    for (let i = 0; i < 5; i++) {
      const id = newGoId();
      try {
        await env.DB.prepare("UPDATE posts SET go_id = ? WHERE id = ? AND go_id IS NULL").bind(id, postId).run();
      } catch {
        continue; // the id was taken (unique index): draw another
      }
      const row = await env.DB.prepare("SELECT go_id FROM posts WHERE id = ?").bind(postId).first<{ go_id: string | null }>();
      if (row?.go_id) return row.go_id;
    }
  } catch {
    return null;
  }
  return null;
}

/**
 * SQL for the two numbers Stats shows beside a post's views. `p` is the posts row. Clicks are null (never a
 * fake 0) for a post that has no /go link, so "no link" and "0 clicks" read differently.
 */
export const POST_CLICKS_SQL = `CASE WHEN p.go_id IS NULL THEN NULL ELSE COALESCE((SELECT SUM(k.clicks) FROM post_clicks k WHERE k.post_id = p.id), 0) END`;
/** Deals she won (agreed or later) whose deliverables name this clip on this platform. */
export const POST_DEALS_WON_SQL = `(SELECT COUNT(DISTINCT d.id) FROM deals d, json_each(d.deliverables) j
    WHERE d.stage IN ('agreed','delivering','invoiced','paid','done')
      AND json_extract(j.value, '$.clip_id') = p.clip_id AND json_extract(j.value, '$.platform') = p.platform)`;
