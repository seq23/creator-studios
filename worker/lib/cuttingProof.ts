// The weekly proof that clip cutting still works on a long video (root fix E, 21 Dec 2026).
// .github/workflows/selftest-longvideo.yml cuts 11 real minutes of freely licensed footage every Tuesday, posts
// nothing and reads no key. This reads that run's result from GitHub's public Actions API and says one of:
//   ok       the last weekly run passed, and it is recent
//   red      the last weekly run failed in the cut (or we cannot see where it failed)
//   unknown  no run yet, an old run, a cancelled one, the footage could not be fetched, or GitHub could not be read
// Unknown never turns a light green and never red: only a read run can. The cut job's own result still decides
// the green; this can only add a red (clipCuttingLight, worker/crons/buffer-sync.ts). Nothing is written to a
// studio from CI: the Worker pulls the result.
import type { Env } from "../env";
import { fakeServices } from "../env";
import { log } from "./log";

export const PROOF_WORKFLOW = "selftest-longvideo.yml";
/** The step that downloads the footage: a failure there is the footage host being down, not the cut breaking. */
export const FETCH_STEP = "Fetch the footage";
/** A weekly run older than this (cron weekly + a missed week of slack) is no longer proof of anything. */
export const PROOF_MAX_AGE_DAYS = 15;

export type CutProof = { state: "ok" | "red" | "unknown"; note: string; at: string | null };
type Fetcher = (url: string, init?: RequestInit) => Promise<Response>;

interface RunRow { id: number; conclusion: string | null; status: string; updated_at?: string; created_at?: string; html_url?: string }
interface JobRow { name: string; conclusion: string | null; steps?: { name: string; conclusion: string | null }[] }

const unknown = (note: string): CutProof => ({ state: "unknown", note, at: null });

export async function weeklyCutProof(env: Env, fetcher: Fetcher = fetch, nowMs = Date.now()): Promise<CutProof> {
  if (fakeServices(env)) return unknown("Test mode");
  const repo = env.GITHUB_REPO;
  if (!repo || !/^[\w.-]+\/[\w.-]+$/.test(repo)) return unknown("No job runner repo set");
  const headers: Record<string, string> = { accept: "application/vnd.github+json", "user-agent": "creator-studios", "x-github-api-version": "2022-11-28" };
  if (env.GITHUB_DISPATCH_TOKEN) headers.authorization = `Bearer ${env.GITHUB_DISPATCH_TOKEN}`;
  const get = async <T>(path: string): Promise<T | null> => {
    try {
      const res = await fetcher(`https://api.github.com/repos/${repo}/${path}`, { headers });
      if (!res.ok) return null;
      return (await res.json()) as T;
    } catch {
      return null; // never log the URL or token: only that it failed
    }
  };
  const runs = await get<{ workflow_runs?: RunRow[] }>(`actions/workflows/${PROOF_WORKFLOW}/runs?event=schedule&branch=main&status=completed&per_page=1`);
  if (!runs || !Array.isArray(runs.workflow_runs)) {
    log.warn("cutproof.unreadable", {});
    return unknown("GitHub could not be read");
  }
  const run = runs.workflow_runs[0];
  if (!run) return unknown("The weekly long-video test has not run yet");
  const at = run.updated_at ?? run.created_at ?? null;
  const ageDays = at ? (nowMs - Date.parse(at)) / 86_400_000 : Number.NaN;
  if (!Number.isFinite(ageDays)) return unknown("The weekly test's date could not be read");
  const day = (at ?? "").slice(0, 10);
  if (run.conclusion === "success") {
    if (ageDays > PROOF_MAX_AGE_DAYS) return { state: "unknown", note: `The weekly long-video test last passed ${day}, over ${PROOF_MAX_AGE_DAYS} days ago`, at };
    return { state: "ok", note: `Weekly long-video test passed ${day}`, at };
  }
  if (run.conclusion !== "failure" && run.conclusion !== "timed_out") return { state: "unknown", note: `The weekly long-video test did not finish (${run.conclusion ?? run.status})`, at };
  // It failed. Where? The footage host being down is not the cut breaking.
  const jobs = await get<{ jobs?: JobRow[] }>(`actions/runs/${run.id}/jobs?per_page=20`);
  const failedSteps = (jobs?.jobs ?? []).flatMap((j) => (j.steps ?? []).filter((s) => s.conclusion === "failure").map((s) => s.name));
  if (failedSteps.length && failedSteps.every((n) => n === FETCH_STEP)) return { state: "unknown", note: `The weekly test could not download its footage on ${day}`, at };
  return { state: "red", note: `The weekly long-video test failed ${day}`, at };
}
