// A send Buffer never answered may or may not have made the post. The row remembers what was sent
// (create_unanswered, written before the send) and Buffer is read before it is ever sent again.
import type { Env } from "../env";
import type { BufferClient, CreatePostArgs } from "../services/buffer";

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

/** The copy Buffer holds of that send that no row of ours claims (null: none). Null overall: nothing
 * is known, because Buffer could not be read, or it has a post at that time with other words that no
 * row claims, which may be ours: never send a second one over it. */
export async function lookFor(env: Env, client: Pick<BufferClient, "findPosts">, stored: string): Promise<{ sent: SentCreate; id: string | null } | null> {
  const sent = JSON.parse(stored) as SentCreate;
  const held = await client.findPosts({ channelId: sent.channel, text: sent.text, due: sent.due });
  if (!held) return null;
  const { results } = await env.DB.prepare(
    "SELECT buffer_post_id AS id FROM posts WHERE buffer_post_id IS NOT NULL UNION SELECT external_id FROM social_posts WHERE external_id IS NOT NULL",
  ).all<{ id: string }>();
  const claimed = new Set(results.map((r) => r.id));
  const free = held.filter((p) => !claimed.has(p.id));
  const ours = free.find((p) => p.same);
  if (!ours && free.length) return null;
  return { sent, id: ours?.id ?? null };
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
