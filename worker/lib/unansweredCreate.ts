// A send Buffer never answered may or may not have made the post. The row remembers what was sent
// (create_unanswered, written before the send) and Buffer is read before it is ever sent again.
import type { Env } from "../env";
import type { BufferClient, CreatePostArgs } from "../services/buffer";

export const UNANSWERED = "Buffer did not answer, so we do not know if it has this post. We look in Buffer before sending it again.";

export interface SentCreate {
  channel: string;
  text: string;
  due: string;
  /** The row's own time when it was sent: a later move means the copy has the old time. */
  at: string;
}

export const sentCreate = (args: CreatePostArgs, at: string) => JSON.stringify({ channel: args.channelId, text: args.text, due: args.scheduledAt, at } satisfies SentCreate);

/** The copy Buffer holds of that send that no row of ours claims (null: none). Null overall: Buffer
 * could not be read, so nothing is known. */
export async function lookFor(env: Env, client: Pick<BufferClient, "findPosts">, stored: string): Promise<{ sent: SentCreate; id: string | null } | null> {
  const sent = JSON.parse(stored) as SentCreate;
  const ids = await client.findPosts({ channelId: sent.channel, text: sent.text, due: sent.due });
  if (!ids) return null;
  const { results } = await env.DB.prepare(
    "SELECT buffer_post_id AS id FROM posts WHERE buffer_post_id IS NOT NULL UNION SELECT external_id FROM social_posts WHERE external_id IS NOT NULL",
  ).all<{ id: string }>();
  const claimed = new Set(results.map((r) => r.id));
  return { sent, id: ids.find((id) => !claimed.has(id)) ?? null };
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
