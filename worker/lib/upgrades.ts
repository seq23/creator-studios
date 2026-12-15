// The rebuild's per-studio switches at run time (shared/upgrades.ts): which are on for this studio,
// the owner's Posting on switch, and the posting check applied to a clip or photo post's words.
import type { Env } from "../env";
import { getSetting, recordEvent } from "./db";
import { readStudioRules } from "./studioRules";
import { parseUpgrades, type Upgrades } from "@shared/upgrades";
import { checkPost, cleanTagList, type CheckResult, type CheckRules } from "@shared/postCheck";

export const upgradesFor = (env: Env): Upgrades => parseUpgrades(env.UPGRADES);

/** Settings keys these switches use (owner choices: written only by the owner, never by a deploy). */
export const POSTING_ON_KEY = "posting_on";
export const APPROVED_TAGS_KEY = "approved_hashtags";

/** True when this studio has the switch and the owner turned posting off. Defaults on. */
export async function postingPaused(env: Env): Promise<boolean> {
  if (!upgradesFor(env).pausePosting) return false;
  return (await getSetting<boolean>(env.DB, POSTING_ON_KEY, true)) === false;
}

export async function approvedTags(env: Env): Promise<string[]> {
  return cleanTagList(await getSetting<string[]>(env.DB, APPROVED_TAGS_KEY, []));
}

export async function checkRules(env: Env): Promise<CheckRules> {
  const rules = await readStudioRules(env);
  return { approved: await approvedTags(env), placeWords: rules.place_words ?? [], ctaPhrases: rules.cta_phrases ?? [] };
}

/**
 * Check a clip's words before it goes to Buffer. With the switch off it passes untouched. A fix is
 * saved on the clip (so every screen shows what posts); a hold takes the post off the calendar with
 * the reason, and the hourly planner fills the slot from the pool.
 */
export async function checkClipBeforePosting(
  env: Env,
  row: { id: string; clip_id: string; caption: string; hashtags: string },
  rules?: CheckRules,
): Promise<CheckResult | null> {
  if (!upgradesFor(env).postCheck) return null;
  const r = checkPost({ caption: row.caption, hashtags: row.hashtags }, rules ?? (await checkRules(env)));
  if (r.hold) {
    await env.DB.prepare("UPDATE posts SET status = 'unscheduled', buffer_post_id = NULL, error = ? WHERE id = ?").bind(`HELD_BY_CHECK: ${r.hold}`, row.id).run();
    await recordEvent(env.DB, "post.held_by_check", row.id, { clip_id: row.clip_id });
    return r;
  }
  if (r.changed) {
    await env.DB.prepare("UPDATE clips SET caption = ?, hashtags = ? WHERE id = ?").bind(r.caption, r.hashtags, row.clip_id).run();
    await recordEvent(env.DB, "post.fixed_by_check", row.id, { clip_id: row.clip_id, fixes: r.fixes.length });
  }
  return r;
}
