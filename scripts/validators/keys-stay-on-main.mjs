// Keys stay on main (28 Nov 2026, her ask: "why cant simone just be verified for anything i do so all of
// this can be moot").
// Copied from: boss-os scripts/validate/keys-stay-on-main.mjs @ d770cbf, with the reviewer's 3 fixes
// (seq23/boss-os #624 review notes 1-3): a key read is found in any letter case (`SECRETS.X`,
// `toJson(secrets)`); a workflow_run counts as PR-started when its source workflow can be started by a PR;
// issues and discussion triggers are PR-like. Key reads are looked for inside `${{ }}` expressions and
// `if:` conditions only, so a step name that says "no secrets" is not a key read.
//
// Every Actions key of this repo lives in the `reviewed-main` environment, whose only allowed branch is
// main, and none is left repository-scoped (boss-os scripts/ops/noelle-github.mjs requireIsolation refuses
// Noelle's and Simone's pull requests while any is). So a job that reads a key without that environment
// runs with an empty value and goes red; and a workflow that a pull request, a comment, an issue or a
// branch push can start must never read a key at all, or a draft's code could reach it.
//
// Fails on:
//   1. a job that reads a key (any `secrets` in an expression except `secrets.GITHUB_TOKEN`, or `secrets:`
//      passed to a reusable workflow) with no exact `environment: reviewed-main` on that job, or on every
//      job of the reusable workflow it calls;
//   2. a key read in a workflow that an UNSAFE event, a push to a branch other than main, or a workflow_run
//      of such a workflow can start (for a reusable workflow: any caller's triggers count);
//   3. RULE 0: no workflows read, or no job reading a key found (the scan saw nothing).
// The fixtures are tests/unit/keys-stay-on-main.test.ts (npm test, in check.yml).
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { parse } from "yaml";

export const ENV = "reviewed-main";
const UNSAFE = new Set([
  "pull_request", "pull_request_target", "pull_request_review", "pull_request_review_comment", "merge_group",
  "issue_comment", "issues", "discussion", "discussion_comment",
]);

// Any reference to the secrets context except the run's own token. Case-insensitive: GitHub expressions are.
const KEY_READ = /(?<![\w.-])secrets\b(?!\s*\.\s*github_token\b)/i;
const EXPR = /\$\{\{([\s\S]*?)\}\}/g;

function triggers(doc) {
  const on = doc?.on ?? doc?.[true]; // YAML 1.1 readers turn a bare `on` into true
  if (typeof on === "string") return { [on]: null };
  if (Array.isArray(on)) return Object.fromEntries(on.map((t) => [t, null]));
  return on && typeof on === "object" ? on : {};
}

/** Every expression in a value: each `${{ }}` in any string, and every `if:` condition whole. */
function expressions(value, key, out = []) {
  if (typeof value === "string") {
    if (key === "if") out.push(value);
    for (const m of value.matchAll(EXPR)) out.push(m[1]);
  } else if (Array.isArray(value)) {
    for (const v of value) expressions(v, undefined, out);
  } else if (value && typeof value === "object") {
    for (const [k, v] of Object.entries(value)) {
      if (KEY_READ.test(k) && typeof v === "string") out.push(v); // never misses an odd key spelling
      expressions(v, k, out);
    }
  }
  return out;
}
const readsKey = (value) => expressions(value).some((e) => KEY_READ.test(e));
const exactEnv = (job) => job?.environment === ENV || (job?.environment && typeof job.environment === "object" && job.environment.name === ENV);

/** files: { "name.yml": text }. Returns { problems, keyJobs }. */
export function check(files) {
  const problems = [];
  const docs = {};
  for (const [file, text] of Object.entries(files)) {
    try { docs[file] = parse(text) ?? {}; } catch (e) { problems.push(`${file}: could not be read as YAML (${String(e.message).split("\n")[0]})`); }
  }
  const names = Object.keys(docs);
  if (names.length === 0) problems.push("RULE 0: no workflow files were read");

  // A workflow_run names its sources by workflow name (`name:`, or the file path when it has none).
  const byName = {};
  for (const [file, doc] of Object.entries(docs)) byName[typeof doc.name === "string" ? doc.name : `.github/workflows/${file}`] = file;

  /** Can something other than main's own code start this workflow (a PR, a comment, an issue, a branch push)? */
  const unsafeTriggers = (file, seen = new Set()) => {
    const out = [];
    if (seen.has(file)) return out;
    seen.add(file);
    for (const [name, cfg] of Object.entries(triggers(docs[file]))) {
      if (UNSAFE.has(name)) out.push(name);
      if (name === "push") {
        const branches = cfg?.branches;
        if (!Array.isArray(branches) || branches.some((b) => b !== "main") || cfg?.tags || cfg?.["branches-ignore"] || cfg?.["tags-ignore"]) out.push("push (not main only)");
      }
      if (name === "workflow_run") {
        // It runs main's code with main's keys, so the source's triggers count as its own (fail closed).
        const sources = cfg?.workflows;
        if (!Array.isArray(sources) || sources.length === 0) { out.push("workflow_run (no source named)"); continue; }
        for (const src of sources) {
          const srcFile = byName[src];
          if (!srcFile) { out.push(`workflow_run of "${src}" (not a workflow in this repo)`); continue; }
          for (const t of unsafeTriggers(srcFile, seen)) out.push(`workflow_run of ${srcFile} (${t})`);
        }
      }
    }
    return out;
  };

  // Who calls each reusable workflow, so its callers' triggers count as its own.
  const callers = {};
  for (const [file, doc] of Object.entries(docs)) {
    for (const job of Object.values(doc.jobs ?? {})) {
      const m = typeof job?.uses === "string" && job.uses.match(/^\.\/\.github\/workflows\/([^@]+)$/);
      if (m) (callers[m[1]] ??= []).push(file);
    }
  }

  let keyJobs = 0;
  for (const [file, doc] of Object.entries(docs)) {
    const wfEnvKey = readsKey(doc.env);
    const starts = new Set(unsafeTriggers(file));
    for (const caller of callers[file] ?? []) for (const t of unsafeTriggers(caller)) starts.add(`${t} via ${caller}`);
    for (const [id, job] of Object.entries(doc.jobs ?? {})) {
      let reads = wfEnvKey || readsKey({ ...job, secrets: undefined });
      let guarded = exactEnv(job);
      if (typeof job?.uses === "string" && job.secrets !== undefined) {
        reads = true;
        const m = job.uses.match(/^\.\/\.github\/workflows\/([^@]+)$/);
        const called = m && docs[m[1]];
        guarded = !!called && Object.values(called.jobs ?? {}).length > 0 && Object.values(called.jobs).every(exactEnv);
        if (!called) problems.push(`${file} job ${id} passes keys to ${job.uses}, which is not a workflow in this repo`);
      }
      if (!reads) continue;
      keyJobs++;
      if (!guarded) problems.push(`${file} job ${id} reads a key without \`environment: ${ENV}\` (the keys live only there; it would run with empty values)`);
      if (starts.size) problems.push(`${file} job ${id} reads a key but can be started by ${[...starts].join(", ")}: a PR, comment, issue or branch run must never read a key`);
    }
  }
  if (names.length && keyJobs === 0) problems.push("RULE 0: no job reading a key was found (the studios' deploy and cloud jobs read keys; the scan saw nothing)");
  return { problems, keyJobs };
}

export default async function keysStayOnMain({ root }) {
  const dir = path.join(root, ".github", "workflows");
  const files = {};
  for (const f of (await readdir(dir)).filter((x) => /\.ya?ml$/.test(x)).sort()) files[f] = await readFile(path.join(dir, f), "utf8");
  const { problems, keyJobs } = check(files);
  return { items: keyJobs, problems };
}
