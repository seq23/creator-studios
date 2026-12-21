// Numbers the plan locks (BUILD_PLAN.md sections 1, 7, 10, 10b, 11). Read by the app,
// the Worker and the unit tests, so a change here changes all three at once.

export const PLATFORMS = ["tiktok", "instagram", "youtube"] as const;
export type Platform = (typeof PLATFORMS)[number];

export const PLATFORM_LABEL: Record<Platform, string> = {
  tiktok: "TikTok",
  instagram: "Instagram",
  youtube: "YouTube Shorts",
};

/**
 * Buffer's free plan: 10 scheduled posts per channel (Organization.limits.scheduledPosts read 10 on
 * three live free keys, 11 Dec 2026). The cap is NOT ours (owner, 11 Dec 2026: "others should be able
 * to do more than 10 if they pay for buffer"): each studio's ceiling per channel per week is what its
 * own Buffer plan allows, read on every Buffer check (shared/bufferPlan.ts). This number is used ONLY
 * while that plan can't be read, with a logged note.
 */
export const BUFFER_FREE_PLAN_POSTS_PER_CHANNEL = 10;

/** Launch defaults from the research baseline (section 10b): her pacing, editable in Settings up to the Buffer plan. */
export const DEFAULT_WEEKLY_CAPS: Record<Platform, number> = {
  tiktok: 10,
  instagram: 7,
  youtube: 5,
};

/** Runway email threshold: under this many weeks of approved, unposted clips. */
export const DEFAULT_RUNWAY_THRESHOLD_WEEKS = 2;
/** "Time to dump" waits at least N days, and goes again only after a dump since the last one. */
export const TIME_TO_DUMP_REPEAT_DAYS = 3;

/** Recycle door: never repost the same source to the same platform inside this window. */
export const DEFAULT_RECYCLE_COOLDOWN_DAYS = 90;

/**
 * Her original files (the videos and photos she dumps) are cleared this many days after their clips
 * are ready (owner, 20 Nov 2026: clean up creator files after N days and tell the creator). The ONE
 * value; she is emailed 14 and 3 days ahead with a one-tap Download all, and a note when it is done;
 * a dump she kept, or one still being cut, is never cleared (worker/lib/retention.ts).
 */
export const RAW_RETENTION_DAYS = 30;
/** The warning emails go out this many days before the clear date (largest first). */
export const RAW_WARN_DAYS = [14, 3] as const;
/** Plain words for the rule, used in every message that names it. */
export const RAW_CLEARED_WORDS = `cleared ${RAW_RETENTION_DAYS} days after its clips were ready`;
/** Posted clips' public links expire this long after posting. */
export const CLIP_RETENTION_AFTER_POST_DAYS = 30;

/**
 * Home stays one phone screen however much piles up (day 358, docs/reviews/2026-09-26-day-358.md):
 * each Home list shows at most this many, with "See all (N)". The Worker cuts every list with
 * capSection (worker/routes/home.ts), and tests/unit/day-358.test.ts loads a year of data and checks every section.
 */
export const HOME_CAPS = {
  notices: 1,
  recentDumps: 2,
  followups: 2,
  health: 2,
} as const;

/** Buffer only ever holds the next N days; how many it holds per channel is the plan's (shared/bufferPlan.ts). */
export const BUFFER_WINDOW_DAYS = 7;
export const BUFFER_MAX_RETRIES = 2;

/** Upload chunking: 10 MB parts (R2 minimum is 5 MB except the last). */
export const UPLOAD_PART_SIZE = 10 * 1024 * 1024;

/** Clip length bounds per recipe (section 8). */
export const RECIPES = {
  talking_head: { label: "Tight talking-head", minS: 20, maxS: 45 },
  hook_first: { label: "Hook-first", minS: 15, maxS: 60 },
  story: { label: "Story", minS: 45, maxS: 90 },
  montage: { label: "Montage", minS: 15, maxS: 45 },
  recycle: { label: "Recycled", minS: 15, maxS: 90 },
} as const;
export type Recipe = keyof typeof RECIPES;

/** Quality bar (0..100, the scale every score is stored on): clips scoring under this are hidden by default in Review. A studio's own bar (studio_rules.bar) wins for the clip engine's results. */
export const QUALITY_BAR = 45;

/** Launch posting slots (section 10b), in the audience's local time. day: 0 = Sunday. */
export interface Slot {
  day: number;
  hour: number;
  minute: number;
}
export const LAUNCH_SLOTS: Record<Platform, Slot[]> = {
  tiktok: [
    { day: 1, hour: 15, minute: 0 },
    { day: 2, hour: 16, minute: 0 },
    { day: 2, hour: 20, minute: 0 },
    { day: 3, hour: 17, minute: 0 },
    { day: 3, hour: 20, minute: 0 },
    { day: 4, hour: 15, minute: 0 },
    { day: 4, hour: 20, minute: 0 },
    { day: 5, hour: 16, minute: 0 },
    { day: 6, hour: 19, minute: 0 },
    { day: 0, hour: 9, minute: 0 },
  ],
  instagram: [
    { day: 1, hour: 19, minute: 0 },
    { day: 2, hour: 13, minute: 0 },
    { day: 2, hour: 19, minute: 0 },
    { day: 3, hour: 12, minute: 0 },
    { day: 3, hour: 20, minute: 0 },
    { day: 4, hour: 9, minute: 0 },
    { day: 0, hour: 21, minute: 0 },
  ],
  youtube: [
    { day: 2, hour: 16, minute: 0 },
    { day: 3, hour: 16, minute: 0 },
    { day: 4, hour: 17, minute: 0 },
    { day: 5, hour: 16, minute: 0 },
    { day: 6, hour: 17, minute: 0 },
  ],
};

export const REJECT_REASONS = ["too long", "not on brand", "bad hook", "bad cut", "wrong words", "other"] as const;
/**
 * "Wrong words" is not a no to the post (owner, 13 Nov 2026): picking it has the words written
 * again for that post, which stays in New (worker/routes/clips.ts decide); the old line is kept
 * as one she turned down (worker/domain/studioMemory.ts).
 */
export const WRONG_WORDS = "wrong words";
export const REJECT_REASON_LABEL: Partial<Record<(typeof REJECT_REASONS)[number], string>> = { "wrong words": "Wrong words (write new ones)" };

/**
 * The deal pipeline a talent manager runs (docs/reviews/agency-pov.md), in order, then the two
 * closed-without-money outcomes. Transitions live in worker/domain/deals.ts `canMove`; the
 * database CHECK in migrations/0009 lists the same words.
 */
export const DEAL_STAGES = ["find_contact", "pitch", "follow_up", "negotiating", "agreed", "delivering", "invoiced", "paid", "done", "declined", "lost"] as const;
export type DealStage = (typeof DEAL_STAGES)[number];
/** What she sees for each stage: plain words, what is happening now. */
export const DEAL_STAGE_LABEL: Record<DealStage, string> = {
  find_contact: "Find a contact",
  pitch: "Ready to pitch",
  follow_up: "Waiting on a reply",
  negotiating: "Talking terms",
  agreed: "Agreed",
  delivering: "Making the content",
  invoiced: "Invoiced",
  paid: "Paid",
  done: "Done",
  declined: "You said no",
  lost: "Didn't happen",
};

/** Brand Profile fixed sections (section 5). */
export const BRAND_PROFILE_SECTIONS = [
  { key: "who", label: "Who she is" },
  { key: "audience", label: "Audience" },
  { key: "goals", label: "Goals (90-day and 1-year)" },
  { key: "voice", label: "Voice and tone" },
  { key: "themes", label: "Content themes (3–5)" },
  { key: "do_dont", label: "Do / Don't" },
  { key: "off_limits", label: "Off-limits topics" },
  { key: "deal_fit", label: "Brand-deal fit" },
  { key: "ctas", label: "Calls to action" },
  // Studio intelligence layer 1 (owner's plan 22 Oct 2026): the shot sheet and the planner read these.
  // One line per service, "Service: what it looks like" (and what its before looks like).
  { key: "service_looks", label: "What each service looks like" },
  // "Service: before and after, walk-through" lines (best first); "All: close-ups" for every service.
  { key: "video_shapes", label: "Which video shapes fit" },
  // Learn from my past videos (owner's plan 23 Oct 2026): written by the pastvideos job from her old
  // finished videos (hooks, pacing, length, captions, music, talking to camera, formats); she can edit it.
  { key: "video_feel", label: "How my videos feel" },
] as const;

/** Learn from my past videos: how many of her old finished videos the studio watches. */
export const PAST_VIDEOS_MIN = 3;
export const PAST_VIDEOS_MAX = 10;
export type BrandProfileKey = (typeof BRAND_PROFILE_SECTIONS)[number]["key"];

export const ACCEPTED_VIDEO_TYPES = ["video/mp4", "video/quicktime", "video/x-m4v", "video/webm", "video/3gpp"];
export const ACCEPTED_DOC_TYPES = [
  "application/pdf",
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  "text/markdown",
  "text/plain",
];

/**
 * Settings → Features, every one ON by default (owner, 26 Sep 2026: "nothing should be hidden -
 * she can use it if she chooses, nothing switched off"). She can turn any of them off herself;
 * no switch ever hides a screen, a nav item or a button.
 */
export const DEFAULT_FEATURES = { voice: true, deeper_research: true, weekly_recap: true, help_ask: true } as const;
