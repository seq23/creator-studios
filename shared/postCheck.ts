// The check right before anything goes out (Creator Studio rebuild, phase 1; per-studio switch
// "postCheck", shared/upgrades.ts). It runs on a clip's words before Buffer gets them and on a
// photo post's caption before it is sent. It fixes what it can on its own (drops generic tags,
// keeps only the brand's approved hashtags, tops the tags up from that list) and holds the post
// with a plain reason only when the words themselves are stock filler, so the slot is refilled
// from the pool instead of posting filler. Pure: no I/O.

/** Tags that say nothing about the brand: never posted (the engine's fallbacks among them). */
export const GENERIC_TAGS = [
  "creator", "contentcreator", "behindthescenes", "bts", "fyp", "foryou", "foryoupage", "fy", "viral", "trending",
  "explore", "explorepage", "reels", "reel", "reelsinstagram", "instagood", "instadaily", "tiktok", "shorts", "vlog",
  "dayinmylife", "realtalk", "storytime", "motivation", "mindset", "tips", "lifehacks",
];

/**
 * Captions the studio writes when no real words could be made: the engine's neutral lines
 * (jobs/plan.py NEUTRAL), the photo-post starters (worker/domain/photoPosts.ts starterCaptions)
 * and practice-mode words. Compared after the call to action, links and the AI note are removed.
 */
const STOCK_LINES = [
  "from start to finish", "a slow look at the finished result", "a closer look", "a quick word", "have a look",
  "swipe through the details", "another version", "take a look", "here's a look", "look at this", "from today", "a quick look",
];
const STOCK_PATTERNS = [/^fresh from .{1,60} this week$/, /^made with care by .{1,60}$/, /: watch it come together, clip \d+$/, /^fresh from today$/];

export interface CheckRules {
  /** The brand's approved hashtags (Settings). Empty = any tag that is not generic. */
  approved: string[];
  /** The studio's place words (studioRules.place_words): a bare place tag alone is the old fallback. */
  placeWords: string[];
  /** The studio's call-to-action phrases (removed before the stock test). */
  ctaPhrases: string[];
}

export interface CheckResult {
  caption: string;
  hashtags: string;
  /** True when the words were changed and should be saved back. */
  changed: boolean;
  /** Set when the post cannot go out as it is: the reason, in plain words. */
  hold: string | null;
  /** What was fixed, in plain words (for the event log and the digest). */
  fixes: string[];
}

const norm = (t: string): string => t.toLowerCase().replace(/^#/, "").replace(/[^\p{L}\p{N}_]/gu, "");
const TAG_RE = /(^|[^\p{L}\p{N}_&])#([\p{L}\p{N}_]{2,60})/gu;

/** The approved list, cleaned: "#Party Rentals, memphisevents" -> ["#PartyRentals", "#memphisevents"]. */
export function cleanTagList(raw: unknown): string[] {
  const items = Array.isArray(raw) ? raw.map(String) : String(raw ?? "").split(/[\s,]+/);
  const out: string[] = [];
  for (const it of items) {
    const n = it.replace(/^#+/, "").replace(/[^\p{L}\p{N}_]/gu, "");
    if (n.length < 2 || n.length > 60) continue;
    if (!out.some((o) => norm(o) === norm(n))) out.push(`#${n}`);
  }
  return out.slice(0, 40);
}

function tagAllowed(tag: string, rules: CheckRules): boolean {
  const n = norm(tag);
  if (rules.approved.length) return rules.approved.some((a) => norm(a) === n);
  if (GENERIC_TAGS.includes(n)) return false;
  return !rules.placeWords.some((p) => norm(p) === n);
}

/** Drop every tag that may not go out; returns the text and the tags dropped. */
function dropTags(text: string, rules: CheckRules): { text: string; dropped: string[]; kept: string[] } {
  const dropped: string[] = [];
  const kept: string[] = [];
  const out = text.replace(TAG_RE, (all, pre: string, tag: string) => {
    if (tagAllowed(tag, rules) && !kept.some((k) => norm(k) === norm(tag))) {
      kept.push(`#${tag}`);
      return all;
    }
    if (!tagAllowed(tag, rules)) dropped.push(`#${tag}`);
    return pre;
  });
  const tidy = out
    .split("\n")
    .map((l) => l.replace(/[ \t]{2,}/g, " ").replace(/^[ \t]+(?=#)/, "").trimEnd())
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
  return { text: tidy, dropped, kept };
}

/** The caption's own words: no tags, links, call to action, AI note or divider. */
export function captionBody(caption: string, ctaPhrases: string[]): string {
  let t = caption.replace(/\r/g, "");
  t = t.split(/\n\n—\n/)[0]!;
  t = t.replace(TAG_RE, "$1").replace(/https?:\/\/\S+/g, " ").replace(/made with ai/gi, " ");
  for (const p of ctaPhrases) if (p.trim()) t = t.replace(new RegExp(p.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "gi"), " ");
  return t.replace(/\s+/g, " ").replace(/[\s.:!,–-]+$/g, "").trim();
}

/** True when the caption is one of the studio's stock filler lines (or empty). Pure. */
export function isStockCaption(caption: string, ctaPhrases: string[]): boolean {
  const body = captionBody(caption, ctaPhrases).toLowerCase().replace(/[.!]+$/g, "").trim();
  if (!body) return true;
  return STOCK_LINES.includes(body) || STOCK_PATTERNS.some((re) => re.test(body));
}

/** Check one post's words. Pure. */
export function checkPost(input: { caption: string; hashtags: string }, rules: CheckRules): CheckResult {
  const fixes: string[] = [];
  if (isStockCaption(input.caption, rules.ctaPhrases)) {
    return { caption: input.caption, hashtags: input.hashtags, changed: false, hold: "its caption is stock filler, not words written for this post.", fixes };
  }
  const cap = dropTags(input.caption, rules);
  const tags = dropTags(input.hashtags ?? "", rules);
  const dropped = [...new Set([...cap.dropped, ...tags.dropped])];
  if (dropped.length) fixes.push(`took off ${dropped.join(" ")}`);
  let hashtags = tags.text;
  let caption = cap.text;
  // No tag left anywhere and the brand has a list: add up to three of its own, in the tag line.
  const anyLeft = cap.kept.length + tags.kept.length > 0;
  if (!anyLeft && rules.approved.length && (dropped.length || !hashtags)) {
    const add = rules.approved.slice(0, 3).join(" ");
    const finalLayout = /\n\n—\n/.test(caption) || cap.dropped.length > 0;
    if (finalLayout) {
      const [head, tail] = caption.split(/\n\n—\n/);
      caption = `${head!.trim()}\n\n${add}${tail !== undefined ? `\n\n—\n${tail}` : ""}`;
    } else hashtags = add;
    fixes.push(`added ${add}`);
  }
  const changed = caption !== input.caption || hashtags !== (input.hashtags ?? "");
  return { caption, hashtags, changed, hold: null, fixes };
}
