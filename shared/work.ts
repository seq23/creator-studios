// The Work view (Creator Studio rebuild, phase 2; per-studio switch "workView"): every upload's
// stages, each with a meter, worked out from what the studio already records (the upload's files,
// the cut job's {step, done, total} progress from jobs/cut.py, the clips waiting for words, the
// clips under the bar and the posts the check held). Nothing is hidden: a stage that failed says so
// with the upload's own error line. Pure: shared by the Worker and the app.

export const WORK_STAGES = ["upload", "transcript", "moments", "cutting", "captions", "checks"] as const;
export type WorkStageKey = (typeof WORK_STAGES)[number];
export const WORK_STAGE_LABEL: Record<WorkStageKey, string> = {
  upload: "Upload",
  transcript: "Transcript",
  moments: "Finding moments",
  cutting: "Cutting",
  captions: "Captions",
  checks: "Checks",
};

/** jobs/cut.py's progress steps, by the stage each belongs to (jobs/selftest_cut.py STAGES). */
export const STEP_STAGE: Record<string, WorkStageKey> = {
  "Getting your videos": "transcript",
  Listening: "transcript",
  "Looking at your videos": "moments",
  "Finding the best moments": "moments",
  "Cutting clips": "cutting",
  "Saving clips": "cutting",
};

export type StageState = "done" | "working" | "waiting" | "failed";

export interface WorkStage {
  key: WorkStageKey;
  label: string;
  state: StageState;
  /** 0 to 1 for the meter. */
  fraction: number;
  /** What the stage is doing or did, in plain words. */
  note: string;
}

export interface WorkInput {
  status: "uploading" | "queued" | "cutting" | "ready" | "reviewed" | "failed";
  error_summary: string | null;
  files: number;
  files_uploaded: number;
  progress: { step?: string; done?: number; total?: number } | null;
  clips_made: number;
  words_pending: number;
  under_bar: number;
  held_by_check: number;
}

const frac = (done: number, total: number) => (total > 0 ? Math.max(0, Math.min(1, done / total)) : 0);
const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

/** Every stage of one upload, in order. Pure. */
export function workStages(w: WorkInput): WorkStage[] {
  const cutDone = w.status === "ready" || w.status === "reviewed";
  const cutStage: WorkStageKey | null = w.status === "cutting" && w.progress?.step ? (STEP_STAGE[w.progress.step] ?? "cutting") : w.status === "cutting" ? "transcript" : null;
  const order = (k: WorkStageKey) => WORK_STAGES.indexOf(k);
  const stage = (key: WorkStageKey, state: StageState, fraction: number, note: string): WorkStage => ({ key, label: WORK_STAGE_LABEL[key], state, fraction: state === "done" ? 1 : fraction, note });
  const out: WorkStage[] = [];

  // Upload
  const upDone = w.files > 0 && w.files_uploaded >= w.files;
  out.push(
    w.status === "uploading"
      ? stage("upload", "working", frac(w.files_uploaded, w.files), `${w.files_uploaded} of ${plural(w.files, "file")} saved`)
      : stage("upload", upDone || w.status !== "failed" ? "done" : "failed", 1, `${plural(w.files, "file")} saved`),
  );

  // The cut's three stages
  for (const key of ["transcript", "moments", "cutting"] as const) {
    if (cutDone) {
      out.push(stage(key, "done", 1, key === "cutting" ? `${plural(w.clips_made, "clip")} made` : "Done"));
      continue;
    }
    if (w.status === "failed") {
      const at = cutStage ?? (w.progress?.step ? STEP_STAGE[w.progress.step] : null) ?? "transcript";
      const state: StageState = order(key) < order(at) ? "done" : order(key) === order(at) ? "failed" : "waiting";
      out.push(stage(key, state, 0, state === "failed" ? (w.error_summary ?? "This step stopped.") : state === "done" ? "Done" : "Not started"));
      continue;
    }
    if (!cutStage) {
      out.push(stage(key, "waiting", 0, w.status === "queued" ? "Starting soon" : "Not started"));
      continue;
    }
    if (order(key) < order(cutStage)) out.push(stage(key, "done", 1, "Done"));
    else if (key === cutStage) {
      const d = w.progress?.done ?? 0;
      const t = w.progress?.total ?? 0;
      out.push(stage(key, "working", frac(d, t), t ? `${w.progress?.step}: ${d} of ${t}` : (w.progress?.step ?? "Working")));
    } else out.push(stage(key, "waiting", 0, "Not started"));
  }

  // Captions: clips still waiting for their words are written by the hourly words pass.
  if (!cutDone) out.push(stage("captions", w.status === "failed" ? "waiting" : "waiting", 0, "After cutting"));
  else if (w.words_pending > 0) out.push(stage("captions", "working", frac(w.clips_made - w.words_pending, w.clips_made), `${plural(w.words_pending, "clip")} still waiting for words`));
  else out.push(stage("captions", "done", 1, w.clips_made ? "Every clip has its words" : "No clips to write for"));

  // Checks: the review bar and the posting check.
  if (!cutDone || w.words_pending > 0) out.push(stage("checks", "waiting", 0, "After captions"));
  else {
    const bits = [w.under_bar ? `${plural(w.under_bar, "clip")} under your bar (shown below with the reason)` : "every clip passed your bar"];
    if (w.held_by_check) bits.push(`${plural(w.held_by_check, "post")} held by the posting check`);
    out.push(stage("checks", "done", 1, bits.join("; ")));
  }
  return out;
}

/** How far the whole upload is, 0 to 1 (the stages count equally). Pure. */
export function workFraction(stages: WorkStage[]): number {
  return stages.length ? stages.reduce((n, s) => n + s.fraction, 0) / stages.length : 0;
}
