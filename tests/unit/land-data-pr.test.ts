// scripts/land-data-pr.sh: the scheduled ledger job's ONLY way onto main (main refuses direct pushes).
// Real git against a local bare remote; `gh` is a stub that answers per scenario and logs each call.
import { describe, expect, it } from "vitest";
import { spawnSync, execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, chmodSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const SCRIPT = resolve(__dirname, "../../scripts/land-data-pr.sh");
const FILE = "data/ledger/porch-and-party-posted.json";

type Final = "success" | "failure" | "in_progress";
type Run = { id: number; path: string; parked: boolean; final: Final };
type Scenario = {
  create?: "ok" | "forbidden" | "error";
  runs?: Run[]; // what GitHub lists for the PR's head commit (default: check + ship-ready-baseline, both parked)
  approve?: "ok" | "refused";
  api?: "ok" | "down";
  merged?: boolean;
};
const CHECK = ".github/workflows/check.yml";
const BASELINE = ".github/workflows/ship-ready-baseline.yml";
const parked = (final: Final = "success", baseline: Final = "success"): Run[] => [
  { id: 777, path: CHECK, parked: true, final },
  { id: 778, path: BASELINE, parked: true, final: baseline },
];
const line = (r: Run, f: Final | "parked") =>
  `${r.path} ${f === "parked" ? "completed action_required" : f === "in_progress" ? "in_progress -" : `completed ${f}`}`;

function setup(s: Scenario, change = true) {
  const dir = mkdtempSync(join(tmpdir(), "land-data-pr-"));
  const git = (cwd: string, ...a: string[]) => execFileSync("git", a, { cwd, stdio: "pipe" });
  git(dir, "init", "-q", "--bare", "-b", "main", "remote.git");
  const work = join(dir, "work");
  git(dir, "clone", "-q", join(dir, "remote.git"), "work");
  git(work, "config", "user.email", "t@example.invalid");
  git(work, "config", "user.name", "t");
  mkdirSync(join(work, "data/ledger"), { recursive: true });
  writeFileSync(join(work, FILE), '{"posts":{}}\n');
  git(work, "add", ".");
  git(work, "commit", "-q", "-m", "seed");
  git(work, "push", "-q", "origin", "HEAD:main");
  if (change) writeFileSync(join(work, FILE), '{"posts":{"a":1}}\n');
  const bin = join(dir, "bin");
  mkdirSync(bin);
  const log = join(dir, "gh.log");
  const state = join(dir, "runs");
  mkdirSync(state);
  for (const r of s.runs ?? parked()) {
    writeFileSync(join(state, `${r.id}.cur`), line(r, r.parked ? "parked" : r.final));
    writeFileSync(join(state, `${r.id}.final`), line(r, r.final));
  }
  writeFileSync(join(bin, "gh"), `#!/usr/bin/env bash
echo "$*" >> ${JSON.stringify(log)}
S=${JSON.stringify(state)}
case "$1 $2" in
  "pr create") case ${JSON.stringify(s.create ?? "ok")} in
      ok) echo "https://github.com/o/r/pull/42"; exit 0 ;;
      forbidden) echo "pull request create failed: GraphQL: GitHub Actions is not permitted to create or approve pull requests (createPullRequest)" >&2; exit 1 ;;
      *) echo "HTTP 502" >&2; exit 1 ;; esac ;;
  "api -X")
    [ ${JSON.stringify(s.approve ?? "ok")} = ok ] || { echo "HTTP 403" >&2; exit 1; }
    id=$(basename "$(dirname "$4")"); cp "$S/$id.final" "$S/$id.cur"; exit 0 ;;
  "pr merge") exit 0 ;;
  "pr view") ${s.merged === false ? "echo OPEN" : "echo MERGED"}; exit 0 ;;
esac
if [ "$1" = api ]; then
  [ ${JSON.stringify(s.api ?? "ok")} = ok ] || { echo "HTTP 503" >&2; exit 1; }
  for f in "$S"/*.cur; do [ -e "$f" ] && echo "$(basename "$f" .cur) $(cat "$f")"; done; exit 0
fi
exit 3
`);
  chmodSync(join(bin, "gh"), 0o755);
  const r = spawnSync("bash", [SCRIPT, FILE, "ledger/pnp-1", "chore: refresh"], {
    cwd: work,
    encoding: "utf8",
    env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, REPO: "o/r", LAND_APPEAR_SECS: "1", LAND_CHECK_SECS: "2", LAND_POLL_SECS: "1" },
  });
  const calls = existsSync(log) ? readFileSync(log, "utf8") : "";
  const branches = execFileSync("git", ["branch", "--list"], { cwd: join(dir, "remote.git"), encoding: "utf8" });
  const mainLog = execFileSync("git", ["log", "--format=%s", "main"], { cwd: join(dir, "remote.git"), encoding: "utf8" }).trim();
  return { out: r.stdout + r.stderr, code: r.status, calls, branches, mainLog };
}

const mergeAt = (calls: string) => calls.indexOf("pr merge");

describe("land-data-pr.sh", { timeout: 30_000 }, () => {
  it("approves EVERY parked run on the PR (ship-ready-baseline too) and merges only once all are green", () => {
    const r = setup({});
    expect(r.code).toBe(0);
    expect(r.out).toContain("LANDED #42");
    expect(r.calls).toMatch(/api repos\/o\/r\/actions\/runs\?head_sha=[0-9a-f]{40}&event=pull_request/);
    const a777 = r.calls.indexOf("actions/runs/777/approve");
    const a778 = r.calls.indexOf("actions/runs/778/approve");
    expect(a777).toBeGreaterThan(-1);
    expect(a778).toBeGreaterThan(-1); // the run GitHub failed as "workflow file issue" on #127/#128
    expect(mergeAt(r.calls)).toBeGreaterThan(Math.max(a777, a778));
    expect(r.calls).toMatch(/pr merge 42 .*--match-head-commit [0-9a-f]{40}/);
    expect(r.branches).toContain("ledger/pnp-1");
  });

  it("runs that were never parked are not approved again, and land once green", () => {
    const r = setup({ runs: parked().map((x) => ({ ...x, parked: false })) });
    expect(r.code).toBe(0);
    expect(r.calls).not.toContain("/approve");
    expect(r.out).toContain("LANDED #42");
  });

  it("never pushes main itself, whatever GitHub answers", () => {
    for (const s of [{}, { create: "forbidden" }, { runs: parked("failure") }, { api: "down" }] as Scenario[]) {
      expect(setup(s).mainLog).toBe("seed");
    }
  });

  it("names the GitHub setting when Actions may not open pull requests (red, not exit 0)", () => {
    const r = setup({ create: "forbidden" });
    expect(r.code).toBe(1);
    expect(r.out).toContain("NAMED STOP [ACTIONS_CANNOT_OPEN_PR]");
    expect(r.out).toContain("Allow GitHub Actions to create and approve pull requests");
    expect(r.calls).not.toContain("pr merge");
  });

  it("any other PR failure is its own named stop", () => {
    const r = setup({ create: "error" });
    expect(r.code).toBe(1);
    expect(r.out).toContain("NAMED STOP [PR_CREATE_FAILED]");
  });

  it("a red check.yml OR a red ship-ready-baseline leaves the PR open and never merges", () => {
    for (const [runs, name] of [[parked("failure"), "check.yml"], [parked("success", "failure"), "ship-ready-baseline.yml"]] as const) {
      const r = setup({ runs: [...runs] });
      expect(r.code).toBe(1);
      expect(r.out).toContain("NAMED STOP [SNAPSHOT_CHECK_RED]");
      expect(r.out).toContain(`${name} run`);
      expect(r.calls).not.toContain("pr merge");
    }
  });

  it("a run GitHub refuses to approve is a named stop, never a merge", () => {
    const r = setup({ approve: "refused" });
    expect(r.code).toBe(1);
    expect(r.out).toContain("NAMED STOP [RUN_APPROVE_FAILED]");
    expect(r.calls).not.toContain("pr merge");
  });

  it("no check.yml run, an unreadable runs API, or a run that never finishes is red and never merges", () => {
    const cases: [Scenario, string][] = [
      [{ runs: [{ id: 778, path: BASELINE, parked: true, final: "success" }] }, "SNAPSHOT_CHECK_MISSING"],
      [{ api: "down" }, "SNAPSHOT_CHECK_MISSING"],
      [{ runs: parked("success", "in_progress") }, "SNAPSHOT_CHECK_TIMEOUT"],
    ];
    for (const [s, stop] of cases) {
      const r = setup(s);
      expect(r.code).toBe(1);
      expect(r.out).toContain(`NAMED STOP [${stop}]`);
      expect(r.calls).not.toContain("pr merge");
    }
  });

  it("a merge GitHub does not show as MERGED is red", () => {
    const r = setup({ merged: false });
    expect(r.code).toBe(1);
    expect(r.out).toContain("NAMED STOP [SNAPSHOT_MERGE_UNCONFIRMED]");
  });

  it("an unchanged file opens nothing and says so", () => {
    const r = setup({}, false);
    expect(r.code).toBe(0);
    expect(r.out).toContain("UNCHANGED");
    expect(r.calls).toBe("");
  });
});
