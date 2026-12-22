// A caption of her own per platform (letter H, 21 Dec 2026). Pure: the worker, the Review screen and
// the tests all use this one file, so the limits cannot drift apart.
//
// Where a platform has no text of its own, it gets the shared caption, exactly as before.
// Lengths are counted in UTF-16 units (String.length), the same way the lane limits count: an emoji
// is two, so a caption that is too long for a platform is never let through because of emoji.
//   TikTok caption 2200 · Instagram caption 2200 (the lane limits, shared/lanes.ts)
//   YouTube description 5000 · YouTube title 100
//   (https://developers.google.com/youtube/v3/docs/videos#snippet.title: a title is at most 100 characters)

export const TEXT_LIMITS = { tiktok: 2200, instagram: 2200, youtube_title: 100, youtube_description: 5000 } as const;
export type PlatformTextKey = keyof typeof TEXT_LIMITS;
export const PLATFORM_TEXT_KEYS = Object.keys(TEXT_LIMITS) as PlatformTextKey[];
export type PlatformText = Partial<Record<PlatformTextKey, string>>;

const LABEL: Record<PlatformTextKey, string> = {
  tiktok: "TikTok caption",
  instagram: "Instagram caption",
  youtube_title: "YouTube title",
  youtube_description: "YouTube description",
};

export type CleanResult = { ok: true; value: PlatformText | null } | { ok: false; error: string };

/**
 * What she typed, made safe. null / {} / all blank = no overrides (every platform uses the shared caption).
 * Anything that is not a string, or is over its platform's limit, is refused with the platform's name.
 */
export function cleanPlatformText(raw: unknown): CleanResult {
  if (raw === null || raw === undefined) return { ok: true, value: null };
  if (typeof raw !== "object" || Array.isArray(raw)) return { ok: false, error: "The per-platform captions were not understood." };
  const out: PlatformText = {};
  for (const key of PLATFORM_TEXT_KEYS) {
    const v = (raw as Record<string, unknown>)[key];
    if (v === undefined || v === null) continue;
    if (typeof v !== "string") return { ok: false, error: `The ${LABEL[key]} was not text.` };
    const t = v.replace(/\r/g, "").trim();
    if (!t) continue;
    if (key === "youtube_title" && /\n/.test(t)) return { ok: false, error: "A YouTube title is one line." };
    if (t.length > TEXT_LIMITS[key]) return { ok: false, error: `The ${LABEL[key]} is ${t.length} characters and ${key.startsWith("youtube") ? "YouTube" : key === "tiktok" ? "TikTok" : "Instagram"} allows ${TEXT_LIMITS[key]}.` };
    out[key] = t;
  }
  return { ok: true, value: Object.keys(out).length ? out : null };
}

/** The stored JSON (or null) read back; anything broken reads as "no overrides". */
export function readPlatformText(json: string | null | undefined): PlatformText | null {
  if (!json) return null;
  try {
    const r = cleanPlatformText(JSON.parse(json));
    return r.ok ? r.value : null;
  } catch {
    return null;
  }
}

/** What one platform sends instead of the shared caption: its own caption (TikTok, Instagram) or its title and description (YouTube). */
export function overrideFor(pt: PlatformText | null, platform: string): { text?: string; title?: string } {
  if (!pt) return {};
  if (platform === "tiktok" || platform === "instagram") return pt[platform] ? { text: pt[platform] } : {};
  if (platform === "youtube") return { ...(pt.youtube_description ? { text: pt.youtube_description } : {}), ...(pt.youtube_title ? { title: pt.youtube_title } : {}) };
  return {};
}

const AD_END = /(\s*#ad\b)+\s*$/i;
/** #ad at the end of a caption she wrote for a paid partnership, once; taken off again when it is not paid. */
export function withAd(text: string, paid: boolean): string {
  const stripped = text.replace(AD_END, "").trimEnd();
  if (!paid) return stripped;
  return stripped ? `${stripped} #ad` : "#ad";
}
