// A content plan: the pieces the engine makes for one studio, each with its format, pictures, words,
// music, captions per platform and local posting time. Pure: render.mjs and queue (scripts/studio.mjs
// engine-queue) read it, tests/unit/engine-plan.test.ts guards it. The checks here are structure and
// hard brand rules only; whether a piece reads as real, on-brand work is the reviewer's call on its
// real frames (review.mjs), never a keyword test.
import { formatById } from "./library";
import neverUse from "../never-use.json";

export type Platform = "tiktok" | "instagram" | "facebook";
export const PLATFORMS: Platform[] = ["tiktok", "instagram", "facebook"];

/** Which service a piece shows, for her mix ruling (porch-and-party brain, 20 Nov 2026). */
export type Shows = "porch" | "romantic" | "celebration" | "event" | "other";
export const SHOWS: Shows[] = ["porch", "romantic", "celebration", "event", "other"];
/** At least one of each of these in any window (20 Nov 2026: "not just porches"). */
const MUST_SHOW: Shows[] = ["romantic", "celebration", "event"];
/** Porch decor at most 2 of 7 pieces (20 Nov 2026). */
const PORCH_IN_SEVEN = 2;
const MIX_WINDOW = 7;
/** A candle alight in the same sentence as the candle: "lit" as its own word, so "unlit" passes. */
const OPEN_FLAME = /\blit\b[^.]*\b(candle|candles|taper|tapers)\b|\b(candle|candles|taper|tapers)\b[^.]*\blit\b/i;

export interface PlanPic {
  /** "real:<file>" = our own job photo, may be touched up (called "our real setup"); "ai:<path>" = an existing AI scene; "gen:<file>" = a scene engine/imagine.mjs makes from plan.generate (AI scenes are what we can set up, never a job we did). */
  src: string;
  fx?: number;
  fy?: number;
  label?: string;
  /** Carousel only: the label's top, as a share of the height (parts.tsx Pic.labelY). */
  labelY?: number;
}

/** The pictures that get a slide of their own, after the cover: all of them, or all but the first when the cover is "once". */
export const slidePics = <T,>(p: { pics: T[]; cover?: string }): T[] => (p.cover === "once" ? p.pics.slice(1) : p.pics);
/** Carousel slides: a cover, one per picture that gets its own, and the closing slide. */
export const carouselSlides = (p: { pics: unknown[]; cover?: string }): number => slidePics(p).length + 2;

export interface PlanPiece {
  id: string;
  format: string;
  /** What this piece shows. Required, and checked across the plan, when the plan sets `mix`. */
  shows?: Shows;
  /** Local time in the plan's zone, "YYYY-MM-DD HH:mm". */
  at: string;
  platforms: Platform[];
  music?: string;
  pics: PlanPic[];
  hook: string;
  lines?: string[];
  count?: number;
  /** Carousel cover: the first picture full-bleed (default), the first two side by side tagged 1 and 2 ("pick one" sets), or
   *  "once": the first picture is the cover only (no second slide of it), and the wordmark sits right, above Swipe, so the
   *  picture's left foreground stays clear. */
  cover?: "pair" | "once";
  /** detail-zoom: where the camera goes (fx, fy: shares of the FRAME, or of the framed picture with pictureTop),
   *  and how close (z), for a subject too tall or wide for the usual zoom. */
  spots?: { fx: number; fy: number; z?: number; label: string }[];
  /** detail-zoom: frame the picture from this share of the height down to just above the photo note, over a
   *  blurred fill of itself, with the hook and labels above it. For a wide picture whose subject the note would cover. */
  pictureTop?: number;
  /** pov, rate-it, quick-tip: the line card starts at this share of the height, for a picture whose subject
   *  sits where the card usually goes. */
  lineY?: number;
  /** A reel: the AI note sits lower (bottom at 20% up, not 25%), for a picture that fills the frame. */
  lowNote?: boolean;
  /** The hook's size in px at 1080 wide, when the format's own covers the setup. */
  hookSize?: number;
  /** The end card's wordmark, when the usual one runs close to the screen's edges. */
  endMark?: number;
  /** checklist: the list card's width in px at 1080 wide, for a picture whose subject sits to the card's right. */
  panelW?: number;
  endLine?: string;
  captions: Partial<Record<Platform, string>>;
}

export interface Plan {
  studio: string;
  brand: string;
  tz: string;
  /** Local hours a post may go out, [from, to) (Memphis evening for P&P). */
  window: [number, number];
  /** Check her service mix across the plan (20 Nov 2026); every piece then needs a `shows` tag. */
  mix?: boolean;
  /** Where the pictures live on the Mac: real (our job photos) and ai (AI-made scenes). Never committed. */
  sources?: Partial<Record<"real" | "ai" | "gen", string>>;
  /** Prompts for the gen: pictures, by file name (engine/imagine.mjs adds the fixed no-people rules); {prompt, ref} edits another gen picture (FLUX.2). */
  generate?: Record<string, string | { prompt: string; ref?: string }>;
  /** Text every caption carries: the one next step. */
  cta: string;
  pieces: PlanPiece[];
}

export const PIECE_KEY = /^[a-z0-9][a-z0-9-]{2,63}$/;
/** Her seven never-use photos (engine/never-use.json, 24 Nov 2026): no plan naming one renders, whoever wrote it. */
export const NEVER_USE: readonly string[] = Object.freeze(neverUse.photos);
/** "Connect Four" is Hasbro's; P&P says "giant four-in-a-row" (24 Nov 2026). */
const TRADEMARK = /\bconnect[\s-]*(four|4)\b/i;
/** No prices in clips or captions (porch-and-party brain, FILLER CONTENT). */
const PRICE = /\$\s?\d|\b\d+\s?(dollars|bucks)\b/i;

/**
 * Her phrase for our own jobs (porch-and-party brain, 24 Nov 2026: "always say it's our real setup").
 * It is a hard rule that it never sits over an AI scene; whether other words imply an AI scene is a
 * job we did is the reviewer's call on the real frames (review.mjs item 5), never a keyword list.
 */
const OUR_JOB = /\breal\s*set[\s-]?ups?\b/i;

/** A photo-real AI scene is in the piece: TikTok's own AI switch is set (risk R-END-03 filler exception). */
export const aiScene = (p: PlanPiece): boolean => p.pics.some((x) => !x.src.startsWith("real:"));

/** "YYYY-MM-DD HH:mm" in `tz` → UTC ISO. */
export function localToUtc(local: string, tz: string): string {
  const m = /^(\d{4})-(\d{2})-(\d{2}) (\d{2}):(\d{2})$/.exec(local);
  if (!m) return "";
  const [y, mo, d, h, mi] = m.slice(1).map(Number);
  const guess = Date.UTC(y, mo - 1, d, h, mi);
  const parts = new Intl.DateTimeFormat("en-US", { timeZone: tz, hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit" }).formatToParts(new Date(guess));
  const get = (t: string) => Number(parts.find((x) => x.type === t)?.value);
  const asLocal = Date.UTC(get("year"), get("month") - 1, get("day"), get("hour"), get("minute"));
  return new Date(guess - (asLocal - guess)).toISOString();
}

export function validatePlan(plan: Plan, now: number): string[] {
  const out: string[] = [];
  const ids = new Set<string>();
  const sorted = [...plan.pieces].sort((a, b) => a.at.localeCompare(b.at));
  const slots = new Set<string>();
  for (const p of plan.pieces) {
    const at = `${p.id}:`;
    if (!PIECE_KEY.test(p.id)) out.push(`${at} id must be lowercase letters, digits and dashes`);
    if (ids.has(p.id)) out.push(`${at} id used twice`);
    ids.add(p.id);
    const f = formatById(p.format);
    if (!f) {
      out.push(`${at} unknown format ${p.format}`);
      continue;
    }
    if (p.pics.length < f.pics[0] || p.pics.length > f.pics[1]) out.push(`${at} ${f.id} takes ${f.pics[0]}–${f.pics[1]} pictures`);
    const lines = p.lines ?? [];
    if (lines.length < f.lines[0] || lines.length > f.lines[1]) out.push(`${at} ${f.id} takes ${f.lines[0]}–${f.lines[1]} lines`);
    if (f.realOnly && aiScene(p)) out.push(`${at} ${f.id} shows our own work: real photos only`);
    if (p.pics.some((x) => !/^(real|ai|gen):[\w./-]+$/.test(x.src))) out.push(`${at} every picture is real:<file>, ai:<path> or gen:<file>`);
    for (const x of p.pics) if (x.src.startsWith("gen:") && !plan.generate?.[x.src.slice(4)]) out.push(`${at} ${x.src} has no prompt in generate`);
    for (const x of p.pics) if (NEVER_USE.includes(x.src.slice(x.src.indexOf(":") + 1))) out.push(`${at} ${x.src} is a photo she ruled never to use (24 Nov 2026)`);
    if (new Set(p.pics.map((x) => x.src)).size !== p.pics.length) out.push(`${at} a picture repeats inside the piece`);
    if (f.kind === "reel" && !p.music) out.push(`${at} a reel never goes out silent`);
    if (p.format === "detail-zoom" && (p.spots?.length ?? 0) < 2) out.push(`${at} detail-zoom needs at least 2 spots`);
    if (p.format === "this-or-that" && p.pics.length % 2) out.push(`${at} this-or-that takes pairs`);
    const words = [p.hook, ...lines, p.endLine ?? "", ...p.pics.map((x) => x.label ?? ""), ...(p.spots ?? []).map((s) => s.label)];
    if (words.some((w) => PRICE.test(w))) out.push(`${at} no prices on screen`);
    if (words.some((w) => TRADEMARK.test(w))) out.push(`${at} "Connect Four" is a Hasbro trademark: say giant four-in-a-row`);
    // Words for the whole piece speak for every picture in it; a label speaks for its own picture.
    const ai = aiScene(p);
    const pieceWords = [p.hook, ...lines, p.endLine ?? "", ...(p.spots ?? []).map((s) => s.label)];
    if ((ai && pieceWords.some((w) => OUR_JOB.test(w))) || p.pics.some((x) => !x.src.startsWith("real:") && OUR_JOB.test(x.label ?? ""))) out.push(`${at} on-screen words call an AI scene our real setup: AI scenes are what we can set up for you, never a job we did`);
    const utc = localToUtc(p.at, plan.tz);
    if (!utc) out.push(`${at} time must be "YYYY-MM-DD HH:mm"`);
    else {
      if (Date.parse(utc) < now + 10 * 60_000) out.push(`${at} time is not in the future`);
      const hour = Number(p.at.slice(11, 13));
      if (hour < plan.window[0] || hour >= plan.window[1]) out.push(`${at} outside the posting window ${plan.window[0]}:00–${plan.window[1]}:00`);
    }
    if (!p.platforms.length || p.platforms.some((x) => !PLATFORMS.includes(x))) out.push(`${at} platforms are tiktok, instagram, facebook`);
    for (const pl of p.platforms) {
      const c = p.captions[pl] ?? "";
      if (!c.trim()) out.push(`${at} no ${pl} caption`);
      if (!c.includes(plan.cta)) out.push(`${at} the ${pl} caption must carry ${plan.cta}`);
      if (PRICE.test(c)) out.push(`${at} no prices in the ${pl} caption`);
      if (TRADEMARK.test(c)) out.push(`${at} the ${pl} caption says "Connect Four", a Hasbro trademark: say giant four-in-a-row`);
      // The caption carries no bare "Made with AI" label line (R-END-03 filler exception); the photo
      // note's sentence (brand.ts PHOTO_NOTE, on the picture since 24 Nov 2026) may appear in it.
      if (/^\s*[—-]?\s*made with ai\W*$/im.test(c)) out.push(`${at} no "Made with AI" caption line on engine pieces (R-END-03 filler exception; the small note is on the picture)`);
      if (ai && OUR_JOB.test(c)) out.push(`${at} the ${pl} caption calls an AI scene our real setup: AI scenes are what we can set up for you, never a job we did`);
      if ((c.match(/#\w+/g) ?? []).length > 3) out.push(`${at} at most 3 hashtags on ${pl}`);
      if (c.length > 2200) out.push(`${at} the ${pl} caption is too long`);
      const slot = `${pl}|${f.kind}|${p.at.slice(0, 10)}`;
      if (slots.has(slot)) out.push(`${at} two ${f.kind}s on ${pl} the same day`);
      slots.add(slot);
    }
  }
  // No picture in two neighbouring pieces (ship-ready B).
  for (let i = 1; i < sorted.length; i++) {
    const prev = new Set(sorted[i - 1].pics.map((x) => x.src));
    const shared = sorted[i].pics.find((x) => prev.has(x.src));
    if (shared) out.push(`${sorted[i].id}: repeats ${shared.src} from the piece before it`);
  }
  // One real setup at most once a week across pieces (review 20 Nov 2026: the same hotel balloons in
  // three pieces Sat to Sat). A setup is the file name without its trailing shot number.
  const setup = (src: string) => src.slice(5).replace(/\.[a-z]+$/i, "").replace(/-\d+$/, "");
  const lastSeen = new Map<string, { id: string; t: number }>();
  for (const p of sorted) {
    const t = Date.parse(localToUtc(p.at, plan.tz));
    const keys = new Set(p.pics.filter((x) => x.src.startsWith("real:")).map((x) => setup(x.src)));
    for (const k of keys) {
      const seen = lastSeen.get(k);
      if (seen && t - seen.t < 7 * 86_400_000) out.push(`${p.id}: real setup "${k}" was in ${seen.id} less than a week before`);
      lastSeen.set(k, { id: p.id, t });
    }
  }
  // Her service mix (porch-and-party brain, 20 Nov 2026: "doing a variety of our services ---not just
  // porches but also proposals, romantic hotel setups, baby showers, other types of parties too").
  // A plan that sets `mix` tags every piece with what it shows; then in any seven pieces in a row at
  // most two are porch decor and at least one each is romantic, a celebration, and another party or
  // event. The 20 Nov review found three December weeks short of one of the three, so it is a check
  // here and not a habit; a window of consecutive pieces spreads the variety instead of clumping it.
  if (plan.mix) {
    for (const p of plan.pieces) if (!p.shows || !SHOWS.includes(p.shows)) out.push(`${p.id}: shows must be one of ${SHOWS.join(", ")}`);
    const tags = sorted.map((p) => p.shows);
    const size = Math.min(MIX_WINDOW, sorted.length);
    for (let i = 0; size && i + size <= tags.length; i++) {
      const win = tags.slice(i, i + size);
      const n = (t: Shows) => win.filter((x) => x === t).length;
      const where = `${sorted[i].id}..${sorted[i + size - 1].id}`;
      if (n("porch") > PORCH_IN_SEVEN) out.push(`${where}: ${n("porch")} of these ${size} pieces are porch decor, at most ${PORCH_IN_SEVEN} (20 Nov 2026)`);
      for (const t of MUST_SHOW) if (!n(t)) out.push(`${where}: no ${t} piece in these ${size} (20 Nov 2026)`);
    }
  }
  // LED candles only in a room we set up (porch-and-party brain, 8 Nov 2026: "LED candles only
  // (never open flame)"), and we say so in the captions. So a scene we ask the picture model to make
  // for a romantic piece never has a candle alight: "LED pillar candles with steady warm flames" is
  // how a lit-looking LED is written, and "unlit" tapers are fine. Only a scene we are about to make
  // is checked; a lantern on a porch is settled and outdoors, so porch pieces are not in scope.
  for (const p of plan.pieces) {
    if (p.shows !== "romantic") continue;
    for (const pic of p.pics) {
      if (!pic.src.startsWith("gen:")) continue;
      const file = pic.src.slice(4);
      const entry = plan.generate?.[file];
      const prompt = typeof entry === "string" ? entry : entry?.prompt;
      if (prompt && OPEN_FLAME.test(prompt)) out.push(`${p.id}: ${file} asks for a candle alight in a room we set up; LED only (8 Nov 2026)`);
    }
  }
  return out;
}
