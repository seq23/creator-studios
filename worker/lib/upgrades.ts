// The rebuild's per-studio switches at run time (shared/upgrades.ts): which are on for this studio,
// the owner's Posting on switch, and the posting check applied to a clip or photo post's words.
import type { Env } from "../env";
import { getSetting, recordEvent } from "./db";
import { readStudioRules } from "./studioRules";
import { localDate } from "../domain/sync";
import { bossSwitch, slideHeld, type Window } from "./bossSwitch";
import { log } from "./log";
import { parseUpgrades, type Upgrades } from "@shared/upgrades";
import { checkPost, cleanTagList, type CheckResult, type CheckRules } from "@shared/postCheck";
import { cleanLongEdit, LONG_EDIT_KEY, type LongEditChoice } from "@shared/longEdit";
import { cleanVoiceMode, VOICE_MODE_DEFAULT, VOICE_MODE_KEY, type VoiceMode } from "@shared/voiceMode";
import { applyLaneLimits, cleanAllLaneRules, laneInfo, laneOfClipPost, type AllLaneRules } from "@shared/lanes";

export const upgradesFor = (env: Env): Upgrades => parseUpgrades(env.UPGRADES);

/** Settings keys these switches use (owner choices: written only by the owner, never by a deploy). */
export const POSTING_ON_KEY = "posting_on";
/** The day a pause ends by itself ("YYYY-MM-DD", the studio's own days). Any tap of the switch clears it. */
export const POSTING_BACK_ON_KEY = "posting_back_on";
export const APPROVED_TAGS_KEY = "approved_hashtags";

/** The studio's own Posting switch: off until its return day, if it has one. A return day that cannot be read leaves it off. */
export async function ownPosting(env: Env): Promise<{ on: boolean; backOn: string | null }> {
  if (!upgradesFor(env).pausePosting || (await getSetting<boolean>(env.DB, POSTING_ON_KEY, true)) !== false) return { on: true, backOn: null };
  const day = await getSetting<unknown>(env.DB, POSTING_BACK_ON_KEY, null);
  if (typeof day !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(day)) return { on: false, backOn: null };
  return localDate(new Date().toISOString(), env.AUDIENCE_TIMEZONE) >= day ? { on: true, backOn: null } : { on: false, backOn: day };
}

/**
 * What stands between a waiting post and the world, read without changing anything: "off" = the
 * studio's own Posting switch; "held" / "unreadable" = the owner's stop in Boss OS (her studios only;
 * an answer that cannot be read holds).
 */
export async function readStop(env: Env): Promise<{ state: "on" | "off" | "held" | "unreadable"; held: Window[] }> {
  if (!(await ownPosting(env)).on) return { state: "off", held: [] };
  return bossSwitch(env);
}

/** readStop, for a run that is about to send: a stop that has ended first moves what waited through it. */
export async function postingStop(env: Env): Promise<"on" | "off" | "held" | "unreadable"> {
  const { state, held } = await readStop(env);
  if (state !== "on") return state;
  try {
    await slideHeld(env.DB, held);
  } catch {
    log.warn("switch.slide_failed");
    return "unreadable";
  }
  return "on";
}

/** True when nothing new may go out. */
export async function postingPaused(env: Env): Promise<boolean> {
  return (await postingStop(env)) !== "on";
}

export async function approvedTags(env: Env): Promise<string[]> {
  return cleanTagList(await getSetting<string[]>(env.DB, APPROVED_TAGS_KEY, []));
}

export async function checkRules(env: Env): Promise<CheckRules> {
  const rules = await readStudioRules(env);
  return { approved: await approvedTags(env), placeWords: rules.place_words ?? [], ctaPhrases: rules.cta_phrases ?? [] };
}

/**
 * Check a clip's words before it goes to Buffer. With both switches off it passes untouched. A
 * posting-check fix is saved on the clip (so every screen shows what posts); a lane's hashtag limit
 * changes only this post's words (the clip keeps its full set for its other lanes). A hold takes the
 * post off the calendar with the reason, and the hourly planner fills the slot from the pool.
 */
export async function checkClipBeforePosting(
  env: Env,
  row: { id: string; clip_id: string; caption: string; hashtags: string; platform?: string; full_video?: number | null; campaign_id?: string | null },
  rules?: CheckRules,
  lanes?: AllLaneRules | null,
  /** Letter H: her own caption for this platform. It is checked in place of the shared caption and never written back to the clip. */
  override?: string,
): Promise<CheckResult | null> {
  const up = upgradesFor(env);
  if (!up.postCheck && !up.lanes) return null;
  const caption = override ?? row.caption;
  const hashtags = override !== undefined ? "" : row.hashtags;
  let r: CheckResult = { caption, hashtags, changed: false, hold: null, fixes: [] };
  if (up.postCheck) {
    r = checkPost({ caption, hashtags }, rules ?? (await checkRules(env)));
    if (!r.hold && r.changed && override === undefined) {
      await env.DB.prepare("UPDATE clips SET caption = ?, hashtags = ? WHERE id = ?").bind(r.caption, r.hashtags, row.clip_id).run();
      await recordEvent(env.DB, "post.fixed_by_check", row.id, { clip_id: row.clip_id, fixes: r.fixes.length });
    }
  }
  // The lane's own rules (switch "lanes"): its hashtag count and caption length for this post.
  const lane = up.lanes && !r.hold && row.platform ? laneOfClipPost({ platform: row.platform, full_video: row.full_video, campaign_id: row.campaign_id }) : null;
  const all = lane ? (lanes === undefined ? cleanAllLaneRules(await getSetting<unknown>(env.DB, "lane_rules", {})) : lanes) : null;
  if (lane && all) {
    const l = applyLaneLimits({ caption: r.caption, hashtags: r.hashtags }, all[lane], laneInfo(lane).label);
    r = { caption: l.caption, hashtags: l.hashtags, changed: r.changed || l.changed, hold: l.hold, fixes: [...r.fixes, ...l.fixes] };
  }
  if (r.hold) {
    await env.DB.prepare("UPDATE posts SET status = 'unscheduled', buffer_post_id = NULL, error = ? WHERE id = ?").bind(`HELD_BY_CHECK: ${r.hold}`, row.id).run();
    await recordEvent(env.DB, "post.held_by_check", row.id, { clip_id: row.clip_id, lane: lane ?? undefined });
  }
  return r;
}

/** Long YouTube videos: edited or whole, and the hook. The default only where she never chose. */
export async function readLongEdit(env: Env): Promise<LongEditChoice> {
  return cleanLongEdit(await getSetting<unknown>(env.DB, LONG_EDIT_KEY, null));
}

/**
 * Voice-overs added on their own ("auto") or offered in Review ("offer"), in every studio (owner,
 * 15 Dec 2026: voice overs only when she picks them). Where she never chose: "offer", whatever the
 * studio's upgrades or registry camera sound. "auto" only when she picked it in Settings.
 */
export async function readVoiceMode(env: Env): Promise<VoiceMode> {
  return cleanVoiceMode(await getSetting<unknown>(env.DB, VOICE_MODE_KEY, null), VOICE_MODE_DEFAULT);
}
