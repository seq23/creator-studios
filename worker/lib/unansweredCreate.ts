// A send Buffer never answered may or may not have made the post. The row remembers what was sent
// (create_unanswered, written before the send) and Buffer is read before it is ever sent again.
import type { Env } from "../env";
import type { BufferClient, CreatePostArgs, FoundPost } from "../services/buffer";
import type { BufferLook } from "@shared/posts";

export const UNANSWERED = "Buffer did not answer, so we do not know if it has this post. We look in Buffer before sending it again.";

export const UNSURE_LOCK = "Buffer did not answer when we sent this, so it may already have it. Wait for the next hourly check, or remove it from the Calendar first.";

/** A post of this clip was sent and Buffer never answered: its words and video stay as sent until
 * the hourly run settles it, or an edit would be saved while the old copy goes out. */
export const unsureSend = async (db: D1Database, clipId: string): Promise<boolean> =>
  !!(await db.prepare("SELECT 1 AS x FROM posts WHERE clip_id = ? AND status = 'planned' AND create_unanswered IS NOT NULL LIMIT 1").bind(clipId).first());

/** A post row (alias p) may be sent only while no send of its clip to its platform is unsettled: a
 * second row for them (added again after a take-off, or planned by a fill) would be a second copy. */
export const NO_UNSURE_SEND = "NOT EXISTS (SELECT 1 FROM posts x WHERE x.clip_id = p.clip_id AND x.platform = p.platform AND x.create_unanswered IS NOT NULL)";

export const unsureOnPlatform = async (db: D1Database, clipId: string, platform: string): Promise<boolean> =>
  !!(await db.prepare("SELECT 1 AS x FROM posts WHERE clip_id = ? AND platform = ? AND create_unanswered IS NOT NULL LIMIT 1").bind(clipId, platform).first());

export const UNSURE_AGAIN = "Buffer did not answer when we sent this there, so it may already have it. You can add it again once the hourly check has settled it.";

export const UNSURE_PHOTO = "Buffer did not answer when we sent this, so it may already have it. Press Retry and wait for the next hourly check before changing its words.";

export interface SentCreate {
  channel: string;
  text: string;
  due: string;
  /** The row's own time when it was sent: a later move means the copy has the old time. */
  at: string;
}

export const sentCreate = (args: CreatePostArgs, at: string) => JSON.stringify({ channel: args.channelId, text: args.text, due: args.scheduledAt, at } satisfies SentCreate);

/** What Buffer holds at the minute of that send that no row of ours claims; null: could not be read. */
async function unclaimed(env: Env, client: Pick<BufferClient, "findPosts">, stored: string): Promise<{ sent: SentCreate; free: FoundPost[] } | null> {
  const sent = JSON.parse(stored) as SentCreate;
  const held = await client.findPosts({ channelId: sent.channel, text: sent.text, due: sent.due });
  if (!held) return null;
  const { results } = await env.DB.prepare(
    "SELECT buffer_post_id AS id FROM posts WHERE buffer_post_id IS NOT NULL UNION SELECT external_id FROM social_posts WHERE external_id IS NOT NULL",
  ).all<{ id: string }>();
  const claimed = new Set(results.map((r) => r.id));
  return { sent, free: held.filter((p) => !claimed.has(p.id)) };
}

/** The copy Buffer holds of that send that no row of ours claims (null: none). Null overall: nothing
 * is known, because Buffer could not be read, or it has a post at that time with other words that no
 * row claims, which may be ours: never send a second one over it without her word. */
export async function lookFor(env: Env, client: Pick<BufferClient, "findPosts">, stored: string): Promise<{ sent: SentCreate; id: string | null } | null> {
  const seen = await unclaimed(env, client, stored);
  if (!seen) return null;
  const ours = seen.free.find((p) => p.same);
  if (!ours && seen.free.length) return null;
  return { sent: seen.sent, id: ours?.id ?? null };
}

/** The same search told to her, for a send that is still held: "ours" has our words, "other" does
 * not (only she can say whether it is hers with the words changed). */
export async function lookForHer(env: Env, client: Pick<BufferClient, "findPosts">, stored: string): Promise<BufferLook> {
  const seen = await unclaimed(env, client, stored);
  if (!seen) return { result: "unreadable" };
  if (seen.free.some((p) => p.same)) return { result: "ours" };
  if (!seen.free.length) return { result: "none" };
  return { result: "other", posts: seen.free.map(({ id, text, due }) => ({ id, text, due })) };
}

/** A send that Buffer never answered and that has not been settled. A clip row says so in its error
 * only once its send has gone unanswered, and a photo row only once it has stopped: a send still in
 * flight is neither, and is never released. */
export const isHeldClip = (mark: string | null, error: string | null): boolean => !!mark && error === UNANSWERED;
export const isHeldPhoto = (mark: string | null, status: string): boolean => !!mark && status === "failed";

export async function heldSend(db: D1Database, id: string): Promise<{ source: "clip" | "photo"; mark: string; status: string } | null> {
  const clip = await db.prepare("SELECT status, error, create_unanswered AS mark FROM posts WHERE id = ?").bind(id).first<{ status: string; error: string | null; mark: string | null }>();
  if (clip) return isHeldClip(clip.mark, clip.error) ? { source: "clip", mark: clip.mark!, status: clip.status } : null;
  const photo = await db.prepare("SELECT status, create_unanswered AS mark FROM social_posts WHERE id = ? AND deleted_at IS NULL").bind(id).first<{ status: string; mark: string | null }>();
  return photo && isHeldPhoto(photo.mark, photo.status) ? { source: "photo", mark: photo.mark!, status: photo.status } : null;
}

/** One photo post to Buffer, never twice: an earlier send that went unanswered is looked for first. */
export async function sendPhotoOnce(env: Env, client: Pick<BufferClient, "createPost" | "findPosts">, rowId: string, args: CreatePostArgs): Promise<{ ok: boolean; id: string | null; error: string | null }> {
  const mark = (value: string | null) => env.DB.prepare("UPDATE social_posts SET create_unanswered = ? WHERE id = ?").bind(value, rowId).run();
  const prior = await env.DB.prepare("SELECT create_unanswered AS sent, scheduled_at AS at FROM social_posts WHERE id = ?").bind(rowId).first<{ sent: string | null; at: string }>();
  if (prior?.sent) {
    const found = await lookFor(env, client, prior.sent);
    if (!found) return { ok: false, id: null, error: UNANSWERED };
    if (found.id) {
      await mark(null);
      return { ok: true, id: found.id, error: null };
    }
  }
  await mark(sentCreate(args, prior?.at ?? args.scheduledAt));
  const r = await client.createPost(args);
  if (r.unanswered) return { ok: false, id: null, error: UNANSWERED };
  await mark(null);
  return r;
}
