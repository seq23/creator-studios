// Redo now (Creator Studio rebuild, phase 3; per-studio switch "calendarQueue"): remake parts of a
// post that is already on the calendar and keep its day and time. Pure: shared by the Worker and the app.

export const REDO_PARTS = ["cut", "caption", "hashtags", "voice"] as const;
export type RedoPart = (typeof REDO_PARTS)[number];

export const REDO_PART_LABEL: Record<RedoPart, string> = {
  cut: "The cut",
  caption: "The caption",
  hashtags: "The hashtags",
  voice: "The voice over",
};

/** How long a redo may hold a post out of Buffer before the slot follows the usual rules again. */
export const REDO_HOLD_MS = 24 * 3600_000;

/** The parts she ticked, known ones only, each once, in a fixed order. */
export function cleanRedoParts(raw: unknown): RedoPart[] {
  const picked = new Set(Array.isArray(raw) ? raw.filter((x): x is RedoPart => typeof x === "string" && (REDO_PARTS as readonly string[]).includes(x)) : []);
  return REDO_PARTS.filter((p) => picked.has(p));
}

export type KeptWord = "hook" | "beats" | "voice" | "caption" | "hashtags";

/**
 * The words the next words pass must leave as they are. Without a new cut, the hook and the
 * on-screen lines are in the video already, so they stay; the voice script stays too (the voice
 * over is remade on its own). With a new cut, the new video brings new on-screen words. The
 * caption and the hashtags stay unless she asked for them.
 */
export function keptWords(parts: readonly RedoPart[]): KeptWord[] {
  const keep: KeptWord[] = parts.includes("cut") ? [] : ["hook", "beats", "voice"];
  if (!parts.includes("caption")) keep.push("caption");
  if (!parts.includes("hashtags")) keep.push("hashtags");
  return keep;
}

/** True while a redo still holds its post (not past the hold). */
export function redoHolding(redoNow: string | null | undefined, now: number): boolean {
  if (!redoNow) return false;
  try {
    const at = Date.parse((JSON.parse(redoNow) as { at?: string }).at ?? "");
    return Number.isFinite(at) && now - at < REDO_HOLD_MS;
  } catch {
    return false;
  }
}
