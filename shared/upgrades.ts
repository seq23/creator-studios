// Per-studio upgrades (studios/<slug>.json "upgrades", var UPGRADES). Every studio runs the same
// code; each new behavior from the Creator Studio rebuild sits behind one of these switches so it
// reaches a studio only when its registry turns it on. Missing, malformed or unknown = off, so a
// studio never gets a new behavior by accident and nothing an owner already chose is overwritten.
// Pure: shared by the Worker and the app.

export const UPGRADE_KEYS = [
  /** Settings "Posting on" switch: off stops everything going out, keeps every slot. */
  "pausePosting",
  /** Calendar select mode and bulk actions (take off, move, skip, edit words, hashtags, redo). */
  "bulkCalendar",
  /** The check right before anything goes to Buffer or out as a photo post (shared/postCheck.ts). */
  "postCheck",
  /** Season end dates, posted-before record and one clip per video per platform per 14 days. */
  "smartFill",
  /** One digest email on days with news; only login codes and "posting stopped" go on their own. */
  "emailDigest",
  /** Lanes by content type: a Lanes screen with each lane's queue, rules and stats (shared/lanes.ts). */
  "lanes",
  /** The Work view: every upload's stages with meters, each clip's source, scores and reasons. */
  "workView",
  /** Partly keep a clip: trim it, keep the cut with new words, or recut it keeping the caption. */
  "keepPartly",
  /** The Calendar as a queue: Redo now on a queued post (keeps its slot) and drag to move or take off. */
  "calendarQueue",
  /** Thumbs up or down with a reason on clips while an upload is still being made; it steers the rest. */
  "liveFeedback",
  /** A Brand examples page: links to videos she likes and why, read when moments and words are picked. */
  "brandExamples",
  /** Long YouTube videos edited: dead air shortened, retakes and filler out, chapters that match, best thumbnails, an intro hook. */
  "longEdit",
  /** Voice-overs only when chosen: offered in Review unless she picks "add them for me" in Settings. */
  "voiceWhenChosen",
  /** Fewer, better clips: 5 to 8 clips per upload with a higher bar, as the starting point only (registry rules and Settings win). */
  "fewerClips",
] as const;
export type UpgradeKey = (typeof UPGRADE_KEYS)[number];
export type Upgrades = Record<UpgradeKey, boolean>;

export const UPGRADES_OFF: Upgrades = Object.fromEntries(UPGRADE_KEYS.map((k) => [k, false])) as Upgrades;

/** The studio's upgrades from its var. Only a literal true turns a switch on. */
export function parseUpgrades(raw: string | undefined | null): Upgrades {
  if (!raw || !raw.trim()) return { ...UPGRADES_OFF };
  try {
    const j = JSON.parse(raw) as Record<string, unknown>;
    if (!j || typeof j !== "object") return { ...UPGRADES_OFF };
    return Object.fromEntries(UPGRADE_KEYS.map((k) => [k, j[k] === true])) as Upgrades;
  } catch {
    return { ...UPGRADES_OFF };
  }
}
