// Lanes by content type (Creator Studio rebuild, phase 2; per-studio switch "lanes",
// shared/upgrades.ts). Every post belongs to one lane: Long-form YouTube, YouTube Shorts, Instagram
// Reels, Instagram posts and carousels, TikTok or Clipping campaigns. Each lane has its own rules
// (longest clip, hook style, caption length, hashtag count, posts on its own or waits) that the
// owner sets on the Lanes screen. The defaults change nothing: they match what each platform already
// allows, so a studio that turns lanes on posts exactly as before until its owner changes a rule.
// Pure: shared by the Worker and the app.

export const LANE_KEYS = ["youtube_long", "youtube_shorts", "instagram_reels", "instagram_posts", "tiktok", "clipping"] as const;
export type LaneKey = (typeof LANE_KEYS)[number];

export const HOOK_STYLES = ["any", "question", "statement", "number", "bold_claim"] as const;
export type HookStyle = (typeof HOOK_STYLES)[number];
export const HOOK_STYLE_LABEL: Record<HookStyle, string> = {
  any: "Any style",
  question: "A question",
  statement: "A plain statement",
  number: "Starts with a number",
  bold_claim: "A bold claim",
};

export interface LaneRules {
  /** Posts on its own (true) or waits for the owner to put it on the calendar (false). */
  auto: boolean;
  /** Longest clip this lane takes, in seconds; null = no limit (long-form). */
  max_seconds: number | null;
  /** The style of opening line the words writer aims for. */
  hook_style: HookStyle;
  /** Longest caption, in characters, before it is held for a shorter one. */
  caption_max: number;
  /** Most hashtags; extra ones are taken off before it goes out. null = no limit. */
  hashtag_max: number | null;
}

export interface LaneInfo {
  key: LaneKey;
  label: string;
  /** What lands in this lane, in plain words. */
  holds: string;
  /** The longest any clip may be on this platform (the cap on max_seconds); null = no limit. */
  platform_max_seconds: number | null;
  platform_caption_max: number;
  defaults: LaneRules;
}

const rules = (r: Partial<LaneRules> & Pick<LaneRules, "caption_max" | "max_seconds">): LaneRules => ({ auto: true, hook_style: "any", hashtag_max: null, ...r });

export const LANES: readonly LaneInfo[] = [
  { key: "youtube_long", label: "Long-form YouTube", holds: "Full videos on your YouTube channel", platform_max_seconds: null, platform_caption_max: 5000, defaults: rules({ max_seconds: null, caption_max: 5000 }) },
  { key: "youtube_shorts", label: "YouTube Shorts", holds: "Short clips on YouTube", platform_max_seconds: 180, platform_caption_max: 5000, defaults: rules({ max_seconds: 180, caption_max: 5000 }) },
  { key: "instagram_reels", label: "Instagram Reels", holds: "Clips and photo-set videos on Instagram", platform_max_seconds: 180, platform_caption_max: 2200, defaults: rules({ max_seconds: 180, caption_max: 2200 }) },
  { key: "instagram_posts", label: "Instagram posts and carousels", holds: "Photo posts and carousels on Instagram", platform_max_seconds: null, platform_caption_max: 2200, defaults: rules({ max_seconds: null, caption_max: 2200 }) },
  { key: "tiktok", label: "TikTok", holds: "Clips and photo-set videos on TikTok", platform_max_seconds: 600, platform_caption_max: 2200, defaults: rules({ max_seconds: 600, caption_max: 2200 }) },
  { key: "clipping", label: "Clipping campaigns", holds: "Clips made for a brand's clipping campaign", platform_max_seconds: 180, platform_caption_max: 2200, defaults: rules({ max_seconds: 180, caption_max: 2200 }) },
];

export const laneInfo = (k: LaneKey): LaneInfo => LANES.find((l) => l.key === k)!;
export const isLaneKey = (v: unknown): v is LaneKey => typeof v === "string" && (LANE_KEYS as readonly string[]).includes(v);

export type AllLaneRules = Record<LaneKey, LaneRules>;

/** The lane a clip's post is in. A clip made for a campaign is always Clipping. */
export function laneOfClipPost(p: { platform: string; full_video?: number | boolean | null; campaign_id?: string | null }): LaneKey | null {
  if (p.campaign_id) return "clipping";
  if (p.platform === "youtube") return p.full_video ? "youtube_long" : "youtube_shorts";
  if (p.platform === "instagram") return "instagram_reels";
  if (p.platform === "tiktok") return "tiktok";
  return null;
}

/** The lane a photo-set post is in (Facebook and Pinterest have no lane yet: null). */
export function laneOfPhotoPost(p: { platform: string; item_kind: string }): LaneKey | null {
  if (p.platform === "instagram") return p.item_kind === "reel" ? "instagram_reels" : "instagram_posts";
  if (p.platform === "tiktok") return "tiktok";
  return null;
}

const int = (v: unknown, lo: number, hi: number): number | null => {
  const n = typeof v === "number" ? v : typeof v === "string" && v.trim() ? Number(v) : NaN;
  return Number.isFinite(n) ? Math.max(lo, Math.min(hi, Math.round(n))) : null;
};

/** One lane's rules from what was stored or sent, each field held to the platform's limits. */
export function cleanLaneRules(key: LaneKey, raw: unknown): LaneRules {
  const info = laneInfo(key);
  const d = info.defaults;
  const r = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
  const capS = info.platform_max_seconds;
  let max_seconds: number | null = d.max_seconds;
  if (r.max_seconds === null && capS === null) max_seconds = null;
  else if (r.max_seconds !== undefined) max_seconds = int(r.max_seconds, 5, capS ?? 4 * 3600) ?? d.max_seconds;
  const hashtag_max = r.hashtag_max === null ? null : r.hashtag_max === undefined ? d.hashtag_max : int(r.hashtag_max, 0, 30);
  return {
    auto: typeof r.auto === "boolean" ? r.auto : d.auto,
    max_seconds,
    hook_style: (HOOK_STYLES as readonly string[]).includes(String(r.hook_style)) ? (r.hook_style as HookStyle) : d.hook_style,
    caption_max: int(r.caption_max, 40, info.platform_caption_max) ?? d.caption_max,
    hashtag_max: hashtag_max ?? d.hashtag_max,
  };
}

/** Every lane's rules from the stored setting (missing lanes get their defaults). */
export function cleanAllLaneRules(raw: unknown): AllLaneRules {
  const r = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
  return Object.fromEntries(LANE_KEYS.map((k) => [k, cleanLaneRules(k, r[k])])) as AllLaneRules;
}

const TAG_RE = /(^|[^\p{L}\p{N}_&])#([\p{L}\p{N}_]{2,60})/gu;

/** How many hashtags the words carry (caption and tag line together). */
export function countTags(caption: string, hashtags: string): number {
  return [...`${caption}\n${hashtags}`.matchAll(TAG_RE)].length;
}

/**
 * A lane's limits on a post's words, after the posting check: hashtags past the lane's count come
 * off (the tag line's last ones first, then the caption's), and a caption still longer than the
 * lane allows holds the post with the reason. Pure.
 */
export function applyLaneLimits(input: { caption: string; hashtags: string }, r: LaneRules, laneLabel: string): { caption: string; hashtags: string; changed: boolean; hold: string | null; fixes: string[] } {
  let caption = input.caption;
  let hashtags = input.hashtags ?? "";
  const fixes: string[] = [];
  if (r.hashtag_max !== null) {
    const total = countTags(caption, hashtags);
    if (total > r.hashtag_max) {
      let keep = r.hashtag_max;
      const capTags = [...caption.matchAll(TAG_RE)].length;
      // The caption's own tags come first; the tag line gets what is left.
      const capKeep = Math.min(capTags, keep);
      keep -= capKeep;
      let seen = 0;
      caption = caption.replace(TAG_RE, (all, pre: string) => (seen++ < capKeep ? all : pre));
      seen = 0;
      hashtags = hashtags.replace(TAG_RE, (all, pre: string) => (seen++ < keep ? all : pre));
      const tidy = (t: string) => t.split("\n").map((l) => l.replace(/[ \t]{2,}/g, " ").trimEnd()).join("\n").replace(/\n{3,}/g, "\n\n").trim();
      caption = tidy(caption);
      hashtags = tidy(hashtags);
      fixes.push(`kept ${r.hashtag_max} hashtags (${laneLabel} rule)`);
    }
  }
  const length = (hashtags ? `${caption}\n\n${hashtags}` : caption).length;
  const hold = length > r.caption_max ? `its caption is ${length} characters and ${laneLabel} allows ${r.caption_max}.` : null;
  return { caption, hashtags, changed: caption !== input.caption || hashtags !== (input.hashtags ?? ""), hold, fixes };
}

/** True when a clip this long may go in this lane. */
export function fitsLane(seconds: number, r: LaneRules): boolean {
  return r.max_seconds === null || seconds <= r.max_seconds + 0.5;
}

/** The lanes one clip posts in (a clip goes to each of its platforms). */
export function lanesOfClip(c: { platforms: string[]; full_video?: number | boolean | null; campaign_id?: string | null }): LaneKey[] {
  const out: LaneKey[] = [];
  for (const p of c.platforms) {
    const l = laneOfClipPost({ platform: p, full_video: c.full_video, campaign_id: c.campaign_id });
    if (l && !out.includes(l)) out.push(l);
  }
  return out;
}

/**
 * What the words writer aims for on a clip that posts in these lanes: the first lane's hook style
 * that is not "any" (lanes in LANE_KEYS order), the shortest caption limit and the smallest hashtag
 * count among them. Pure.
 */
export function wordsGuideFor(lanes: LaneKey[], all: AllLaneRules): { hook_style: HookStyle; caption_max: number | null; hashtag_max: number | null } {
  const ordered = LANE_KEYS.filter((k) => lanes.includes(k));
  const styled = ordered.map((k) => all[k].hook_style).find((s) => s !== "any") ?? "any";
  const caps = ordered.filter((k) => all[k].caption_max < laneInfo(k).platform_caption_max).map((k) => all[k].caption_max);
  const tags = ordered.map((k) => all[k].hashtag_max).filter((n): n is number => n !== null);
  return { hook_style: styled, caption_max: caps.length ? Math.min(...caps) : null, hashtag_max: tags.length ? Math.min(...tags) : null };
}

/** The line the words writer reads for that guide; "" when the lanes ask for nothing special. */
export function wordsGuideLine(g: { hook_style: HookStyle; caption_max: number | null; hashtag_max: number | null }): string {
  const parts: string[] = [];
  if (g.hook_style === "question") parts.push("Write the hook as a question.");
  if (g.hook_style === "statement") parts.push("Write the hook as a plain statement, not a question.");
  if (g.hook_style === "number") parts.push("Start the hook with a number.");
  if (g.hook_style === "bold_claim") parts.push("Write the hook as a bold, true claim.");
  if (g.caption_max !== null) parts.push(`Keep the caption and its hashtags under ${g.caption_max} characters.`);
  if (g.hashtag_max !== null) parts.push(`Use at most ${g.hashtag_max} hashtags.`);
  return parts.join(" ");
}
