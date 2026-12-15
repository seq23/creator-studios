// Long-form YouTube editing (Creator Studio rebuild phase 4, owner direction 15 Dec 2026), behind
// the per-studio upgrade "longEdit". The full-video job plans the trims (jobs/longedit.py
// plan_keeps: dead air shortened, retakes and filler lines out, an optional intro hook); the Worker
// splits the plan into parts of at most PART_MAX_S of kept video, each its own `longedit` job, and
// joins them in one more job when there are several. The whole copy always stays, so she can pick
// the whole video instead. Pure: shared by the Worker, the app and the tests.

/** At most this much kept video per render job: one job is never asked for more than its time limit can hold. */
export const PART_MAX_S = 1800;
/** A plan that removes less than this is not worth a second file (jobs/longedit.py MIN_REMOVED_S). */
export const MIN_REMOVED_S = 8;
/** A plan that removes more than this share is refused (jobs/longedit.py MAX_REMOVED_SHARE). */
export const MAX_REMOVED_SHARE = 0.5;
/** At most this many stretches in a plan (a stretch is one encode in the job). */
export const MAX_STRETCHES = 2000;

/** A line of what she said (the same shape as worker/domain/fullVideo.ts Segment). */
export interface Segment {
  start: number;
  end: number;
  text: string;
}

export type LongEditMode = "edited" | "whole";
export interface LongEditChoice {
  /** edited = trim dead air, retakes and filler lines; whole = post the video exactly as filmed. */
  mode: LongEditMode;
  /** Start with a short teaser from later in the video. */
  hook: boolean;
}
/** Done for you: edited, with a hook. Anything she saved in Settings wins. */
export const LONG_EDIT_DEFAULT: LongEditChoice = { mode: "edited", hook: true };
export const LONG_EDIT_KEY = "long_edit";

export function cleanLongEdit(input: unknown, base: LongEditChoice = LONG_EDIT_DEFAULT): LongEditChoice {
  const o = (input && typeof input === "object" ? input : {}) as Partial<Record<keyof LongEditChoice, unknown>>;
  return {
    mode: o.mode === "whole" || o.mode === "edited" ? o.mode : base.mode,
    hook: typeof o.hook === "boolean" ? o.hook : base.hook,
  };
}

export type Range = [number, number];

export interface EditPlan {
  keeps: Range[];
  hook: Range | null;
  removed_s: number;
  reasons: { silence: number; retake: number; filler: number };
}

/** The job's plan, checked: ordered, inside the video, not overlapping, worth doing. Null = stay whole. */
export function parsePlan(raw: unknown, duration: number): EditPlan | null {
  if (!raw || typeof raw !== "object" || !(duration > 0)) return null;
  const o = raw as { keeps?: unknown; hook?: unknown; reasons?: Record<string, unknown> };
  if (!Array.isArray(o.keeps) || !o.keeps.length || o.keeps.length > MAX_STRETCHES) return null;
  const keeps: Range[] = [];
  let last = 0;
  for (const k of o.keeps) {
    const s = Number((k as unknown[])?.[0]);
    const e = Number((k as unknown[])?.[1]);
    if (!Number.isFinite(s) || !Number.isFinite(e) || s < last - 0.001 || e <= s || e > duration + 0.5) return null;
    keeps.push([round3(s), round3(Math.min(e, duration))]);
    last = e;
  }
  const removed = duration - total(keeps);
  if (removed < MIN_REMOVED_S || removed > MAX_REMOVED_SHARE * duration) return null;
  let hook: Range | null = null;
  if (Array.isArray(o.hook)) {
    const s = Number(o.hook[0]);
    const e = Number(o.hook[1]);
    if (Number.isFinite(s) && Number.isFinite(e) && s >= 0 && e > s && e - s <= 15 && e <= duration) hook = [round3(s), round3(e)];
  }
  const n = (x: unknown) => (Number.isInteger(Number(x)) && Number(x) >= 0 ? Number(x) : 0);
  return { keeps, hook, removed_s: Math.round(removed * 100) / 100, reasons: { silence: n(o.reasons?.silence), retake: n(o.reasons?.retake), filler: n(o.reasons?.filler) } };
}

const round3 = (x: number) => Math.round(x * 1000) / 1000;
export const total = (ranges: readonly Range[]) => ranges.reduce((a, [s, e]) => a + (e - s), 0);

/** What the edited video plays, in order: the hook (when there is one) then every kept stretch. */
export function playOrder(plan: EditPlan, withHook: boolean): Range[] {
  return withHook && plan.hook ? [plan.hook, ...plan.keeps] : [...plan.keeps];
}

/** The play order split into parts of at most `max` seconds each (a long stretch is split across parts). */
export function splitParts(ranges: readonly Range[], max = PART_MAX_S): Range[][] {
  const parts: Range[][] = [[]];
  let room = max;
  for (const [s0, e] of ranges) {
    let s = s0;
    while (e - s > 0.0005) {
      if (room <= 0.0005) {
        parts.push([]);
        room = max;
      }
      const take = Math.min(e - s, room);
      parts[parts.length - 1].push([round3(s), round3(s + take)]);
      room -= take;
      s += take;
    }
  }
  return parts.filter((p) => p.length);
}

/**
 * What she said, on the edited timeline: each line that starts inside a stretch, moved by how much
 * was cut before it. Lines in cut stretches are gone. Lines inside the hook are left out (the hook
 * repeats them later), so chapters name what follows the hook.
 */
export function retime(segments: readonly Segment[], ranges: readonly Range[], hook: Range | null): Segment[] {
  const out: Segment[] = [];
  let at = 0;
  ranges.forEach(([s, e], i) => {
    const isHook = i === 0 && hook !== null && s === hook[0] && e === hook[1];
    if (!isHook) {
      for (const seg of segments) {
        if (seg.start >= s && seg.start < e) out.push({ start: round3(at + seg.start - s), end: round3(at + Math.min(seg.end, e) - s), text: seg.text });
      }
    }
    at += e - s;
  });
  return out.sort((a, b) => a.start - b.start);
}

/** The edit as Review shows it and the Worker tracks it (inside clips.youtube "edit"). */
export interface EditState {
  status: "rendering" | "joining" | "ready" | "failed";
  /** Which version the Review item plays and posts. Her pick wins; "edited" once it is ready. */
  pick: LongEditMode;
  ranges: Range[];
  hook: boolean;
  removed_s: number;
  reasons: EditPlan["reasons"];
  parts: { ranges: Range[]; key: string; done: 0 | 1 }[];
  key: string;
  /** Planned length; the measured one once ready. */
  duration_s: number;
  size_bytes: number;
  chapters: { t: number; title: string }[];
  note: string | null;
}

/** The whole video's own numbers, kept so she can switch back. */
export interface WholeState {
  key: string;
  duration_s: number;
  size_bytes: number;
  chapters: { t: number; title: string }[];
}
