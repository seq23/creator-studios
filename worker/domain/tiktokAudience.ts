// Audience numbers from TikTok Studio's follower files (letter H, 21 Dec 2026).
//
// UNVERIFIED FORMAT: we have only ever seen TikTok's Content.csv (worker/domain/tiktokImport.ts). The follower
// files are read by their header words, not by a fixed layout: a file whose first column says gender, age or
// country/territory/city/region, with a share in the second column ("52%", "0.52" or "52"). Anything else in the
// zip is ignored. When nothing is recognised the caller gets null and her typed numbers stay the way in; no
// number is ever guessed or filled in.
import { AGE_BANDS, type AgeBand } from "./kit";
import { parseCsv } from "./tiktokImport";

export interface TikTokAudience {
  ageBand: AgeBand | null;
  femalePct: number | null;
  malePct: number | null;
  places: string[];
  /** The day we read the file (set by the caller from the clock, never from the file). */
  asOf: string;
}

const norm = (s: string) => s.toLowerCase().replace(/[^a-z0-9+]/g, "");

/** "52%", "52", "0.52" -> 52; anything else -> null. A share is only a plain number. */
function share(v: string | undefined): number | null {
  if (!v) return null;
  const t = v.trim().replace(/%$/, "").trim();
  if (!/^\d+(\.\d+)?$/.test(t)) return null;
  const n = Number(t);
  if (v.includes("%") || n > 1) return n >= 0 && n <= 100 ? Math.round(n) : null;
  return Math.round(n * 100);
}

function band(label: string): AgeBand | null {
  const t = label.replace(/\s/g, "").replace(/[–—]/g, "-");
  if (t === "55+" || t === "55-" || /^(55|60|65)\+?$/.test(t) || /^55-\d+$/.test(t)) return "55+";
  if ((AGE_BANDS as readonly string[]).includes(t)) return t as AgeBand;
  return null;
}

/** Reads every CSV of an upload; the parts it can read win, the rest stay null. Null when nothing was recognised. */
export function parseTikTokAudience(files: { name: string; text: string }[], asOf: string): TikTokAudience | null {
  const out: TikTokAudience = { ageBand: null, femalePct: null, malePct: null, places: [], asOf };
  let found = false;
  for (const f of files) {
    const rows = parseCsv(f.text);
    if (rows.length < 2 || rows[0].length < 2) continue;
    const head = norm(rows[0][0]);
    const body = rows.slice(1);
    if (/gender/.test(head)) {
      for (const r of body) {
        const who = norm(r[0] ?? "");
        const v = share(r[1]);
        if (v === null) continue;
        if (who === "female" || who === "women") out.femalePct = v;
        else if (who === "male" || who === "men") out.malePct = v;
      }
      if (out.femalePct !== null || out.malePct !== null) found = true;
    } else if (/(territor|countr|city|cities|region|location)/.test(head)) {
      const ranked = body
        .map((r) => ({ name: (r[0] ?? "").trim().slice(0, 40), v: share(r[1]) }))
        .filter((x): x is { name: string; v: number } => !!x.name && x.v !== null)
        .sort((a, b) => b.v - a.v)
        .slice(0, 3);
      if (ranked.length) {
        out.places = ranked.map((x) => x.name);
        found = true;
      }
    } else if (head.startsWith("age")) {
      let best: { b: AgeBand; v: number } | null = null;
      for (const r of body) {
        const b = band(r[0] ?? "");
        const v = share(r[1]);
        if (b && v !== null && (!best || v > best.v)) best = { b, v };
      }
      if (best) {
        out.ageBand = best.b;
        found = true;
      }
    }
  }
  if (out.femalePct !== null && out.malePct !== null && out.femalePct + out.malePct > 100) return null;
  return found ? out : null;
}
