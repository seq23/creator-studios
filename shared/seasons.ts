// Seasons (Creator Studio rebuild, phase 1; per-studio switch "smartFill", shared/upgrades.ts).
// A clip about a holiday posts only inside that holiday's window, worked out from its own words;
// last year's Christmas clip comes back next November instead of posting in January, and evergreen
// clips fill the calendar meanwhile. Pure: no I/O, dates as local "YYYY-MM-DD".

export type SeasonKey = "christmas" | "new_year" | "valentines" | "easter" | "mothers_day" | "graduation" | "fathers_day" | "july_4" | "back_to_school" | "halloween" | "fall" | "thanksgiving";

/** Words that tie a clip to a season, checked in order (the first match wins). */
const WORDS: [SeasonKey, RegExp][] = [
  ["thanksgiving", /\b(thanksgiving|friendsgiving|turkey day)\b/],
  ["christmas", /\b(christmas|xmas|santa|ornaments?|stockings?|merry|noel|elf on the shelf|holiday (party|parties|season|decor|tablescape|setup|vibes)|winter wonderland|gingerbread|mistletoe|nutcracker)\b/],
  ["new_year", /\b(new year'?s?( eve)?|nye)\b/],
  ["valentines", /\b(valentine'?s?|galentine'?s?)\b/],
  ["easter", /\b(easter|egg hunt)\b/],
  ["mothers_day", /\bmother'?s day\b/],
  ["fathers_day", /\bfather'?s day\b/],
  ["graduation", /\b(graduation|grad party|class of 20\d\d|graduate'?s?)\b/],
  ["july_4", /\b(4th of july|fourth of july|july 4(th)?|independence day)\b/],
  ["back_to_school", /\bback to school\b/],
  ["halloween", /\b(halloween|spooky|trick or treat|boo bash)\b/],
  ["fall", /\b(autumn|fall (decor|vibes|season|setup|theme|colors|party|wedding|tablescape|festival))\b/],
];

/** The season a clip's words tie it to, or null for an evergreen clip. Pure. */
export function seasonOf(text: string): SeasonKey | null {
  const t = String(text ?? "").toLowerCase().replace(/[’]/g, "'");
  for (const [k, re] of WORDS) if (re.test(t)) return k;
  return null;
}

const iso = (y: number, m: number, d: number) => `${y}-${String(m).padStart(2, "0")}-${String(d).padStart(2, "0")}`;
const addDays = (date: string, n: number) => new Date(Date.parse(`${date}T12:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);
/** The nth weekday (0 = Sunday) of a month. */
function nthWeekday(y: number, m: number, weekday: number, n: number): string {
  const first = new Date(Date.UTC(y, m - 1, 1)).getUTCDay();
  return iso(y, m, 1 + ((weekday - first + 7) % 7) + (n - 1) * 7);
}
/** Easter Sunday (anonymous Gregorian algorithm). */
function easter(y: number): string {
  const a = y % 19, b = Math.floor(y / 100), c = y % 100, d = Math.floor(b / 4), e = b % 4, f = Math.floor((b + 8) / 25), g = Math.floor((b - f + 1) / 3);
  const h = (19 * a + b - d - g + 15) % 30, i = Math.floor(c / 4), k = c % 4, l = (32 + 2 * e + 2 * i - h - k) % 7, m = Math.floor((a + 11 * h + 22 * l) / 451);
  return iso(y, Math.floor((h + l - 7 * m + 114) / 31), ((h + l - 7 * m + 114) % 31) + 1);
}

/** The season's window in a given year: [first day, last day], both inclusive. Pure. */
export function seasonWindow(key: SeasonKey, y: number): [string, string] {
  switch (key) {
    case "christmas": return [iso(y, 11, 1), iso(y, 12, 26)];
    case "new_year": return [iso(y, 12, 1), iso(y + 1, 1, 2)];
    case "valentines": return [iso(y, 1, 15), iso(y, 2, 15)];
    case "easter": { const e = easter(y); return [addDays(e, -30), addDays(e, 1)]; }
    case "mothers_day": { const d = nthWeekday(y, 5, 0, 2); return [addDays(d, -25), addDays(d, 1)]; }
    case "fathers_day": { const d = nthWeekday(y, 6, 0, 3); return [addDays(d, -25), addDays(d, 1)]; }
    case "graduation": return [iso(y, 4, 1), iso(y, 7, 1)];
    case "july_4": return [iso(y, 6, 10), iso(y, 7, 5)];
    case "back_to_school": return [iso(y, 7, 15), iso(y, 9, 15)];
    case "halloween": return [iso(y, 9, 15), iso(y, 11, 1)];
    case "fall": return [iso(y, 9, 1), iso(y, 12, 1)];
    case "thanksgiving": { const d = nthWeekday(y, 11, 4, 4); return [addDays(d, -30), addDays(d, 1)]; }
  }
}

/** True when a local date falls inside the season's window (this year's, or a window that began last year). Pure. */
export function inSeason(key: SeasonKey, localDate: string): boolean {
  const y = Number(localDate.slice(0, 4));
  for (const yr of [y - 1, y]) {
    const [a, b] = seasonWindow(key, yr);
    if (localDate >= a && localDate <= b) return true;
  }
  return false;
}

/** Plain words for the digest and the calendar: "Christmas", "the Fourth of July". */
export const SEASON_LABEL: Record<SeasonKey, string> = {
  christmas: "Christmas", new_year: "New Year's", valentines: "Valentine's Day", easter: "Easter", mothers_day: "Mother's Day",
  graduation: "graduation season", fathers_day: "Father's Day", july_4: "the Fourth of July", back_to_school: "back to school",
  halloween: "Halloween", fall: "fall", thanksgiving: "Thanksgiving",
};

/** Words of two hooks, compared for a near-duplicate (posted-before record). Pure. */
export function hookTokens(text: string): Set<string> {
  return new Set(String(text ?? "").toLowerCase().replace(/[^\p{L}\p{N}\s]/gu, " ").split(/\s+/).filter((w) => w.length > 2));
}
export function nearDuplicate(a: Set<string>, b: Set<string>, threshold = 0.8): boolean {
  if (!a.size || !b.size) return false;
  let both = 0;
  for (const w of a) if (b.has(w)) both++;
  return both / (a.size + b.size - both) >= threshold;
}
