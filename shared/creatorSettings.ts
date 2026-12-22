// The creator-side settings of a studio (21 Dec 2026, hostile review of a creator who does a little
// of everything). Stored as plain keys in the studio's own settings table, so no migration. Pure.

/** How brands pay her, printed on her invoices. The server cap; longer is refused, never cut. */
export const PAY_HOW_KEY = "pay_how";
export const PAY_HOW_MAX = 600;

/** Keep my originals: on by default; her own storage is never cleared while on (worker/lib/retention.ts). */
export const KEEP_ORIGINALS_KEY = "keep_originals";
export const KEEP_ORIGINALS_DEFAULT = true;

/** Wording: the business words (today's) or creator words on Start and the nav. */
export const WORDING_KEY = "wording";
export const WORDINGS = ["business", "creator"] as const;
export type Wording = (typeof WORDINGS)[number];
export const WORDING_DEFAULT: Wording = "business";

/**
 * The YouTube category her videos go out under. YouTube's own ids for the categories a video can
 * be given (the Data API's videoCategories list); 26 (Howto & Style) is what every studio sent
 * before this was a choice, so it stays the default.
 */
export const YOUTUBE_CATEGORY_KEY = "youtube_category";
export const YOUTUBE_CATEGORY_DEFAULT = "26";
export const YOUTUBE_CATEGORIES: ReadonlyArray<{ id: string; name: string }> = [
  { id: "26", name: "How-to and style" },
  { id: "22", name: "People and blogs" },
  { id: "24", name: "Entertainment" },
  { id: "27", name: "Education" },
  { id: "23", name: "Comedy" },
  { id: "10", name: "Music" },
  { id: "17", name: "Sports" },
  { id: "19", name: "Travel and events" },
  { id: "20", name: "Gaming" },
  { id: "15", name: "Pets and animals" },
  { id: "2", name: "Cars and vehicles" },
  { id: "1", name: "Film and animation" },
  { id: "28", name: "Science and tech" },
  { id: "25", name: "News and politics" },
  { id: "29", name: "Causes and nonprofits" },
];

export function cleanYoutubeCategory(input: unknown): string {
  const s = typeof input === "string" ? input : typeof input === "number" ? String(input) : "";
  return YOUTUBE_CATEGORIES.some((c) => c.id === s) ? s : YOUTUBE_CATEGORY_DEFAULT;
}
export function isYoutubeCategory(input: unknown): boolean {
  return YOUTUBE_CATEGORIES.some((c) => c.id === (typeof input === "number" ? String(input) : input));
}

export function cleanWording(input: unknown): Wording {
  return input === "creator" ? "creator" : WORDING_DEFAULT;
}

/** What is saved as her payment text: trimmed, line breaks kept, never longer than the cap. */
export function cleanPayHow(input: unknown): string {
  return typeof input === "string" ? input.replace(/\r\n?/g, "\n").trim().slice(0, PAY_HOW_MAX) : "";
}

/** The three phrases the "Words I use" switch changes (Start's step title and its price-list line, and the Client Brain nav label). Nothing else. */
export function wordsFor(w: unknown): { facts: string; priceList: string; brain: string } {
  return cleanWording(w) === "creator"
    ? { facts: "A few facts about you", priceList: "rate card", brain: "Brand Brain" }
    : { facts: "A few facts about your business", priceList: "price list", brain: "Client Brain" };
}
