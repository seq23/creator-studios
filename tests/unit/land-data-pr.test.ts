// scripts/land-data-pr.sh: the scheduled ledger job's ONLY way onto main (main refuses direct pushes).
// Real git against a local bare remote; `gh` is a stub that answers per scenario and logs each call.
import { describe, expect, it } from "vitest";
import { spawnSync, execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, chmodSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const SCRIPT = resolve(__dirname, "../../scripts/land-data-pr.sh");
const FILE = "data/ledger/porch-and-party-posted.json";

type Scenario = { create?: "ok" | "forbidden" | "error"; run?: "none" | "success" | "failure" | "in_progress"; merged?: boolean };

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
  writeFileSync(join(bin, "gh"), `#!/usr/bin/env bash
echo "$*" >> ${JSON.stringify(log)}
case "$1 $2" in
  "pr create") case ${JSON.stringify(s.create ?? "ok")} in
      ok) echo "https://github.com/o/r/pull/42"; exit 0 ;;
      forbidden) echo "pull request create failed: GraphQL: GitHub Actions is not permitted to create or approve pull requests (createPullRequest)" >&2; exit 1 ;;
      *) echo "HTTP 502" >&2; exit 1 ;; esac ;;
  "run list") [ ${JSON.stringify(s.run ?? "success")} = none ] || echo 777; exit 0 ;;
  "run view") case ${JSON.stringify(s.run ?? "success")} in
      success) echo "completed success" ;; failure) echo "completed failure" ;; *) echo "in_progress " ;; esac; exit 0 ;;
  "api -X") exit 0 ;;
  "pr merge") exit 0 ;;
  "pr view") ${s.merged === false ? 'echo OPEN' : 'echo MERGED'}; exit 0 ;;
esac
exit 3
`);
  chmodSync(join(bin, "gh"), 0o755);
  const r = spawnSync("bash", [SCRIPT, FILE, "ledger/pnp-1", "chore: refresh"], {
    cwd: work,
    encoding: "utf8",
    env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, REPO: "o/r", LAND_APPEAR_SECS: "1", LAND_CHECK_SECS: "1", LAND_POLL_SECS: "1" },
  });
  const calls = existsSync(log) ? readFileSync(log, "utf8") : "";
  const branches = execFileSync("git", ["branch", "--list"], { cwd: join(dir, "remote.git"), encoding: "utf8" });
  const mainLog = execFileSync("git", ["log", "--format=%s", "main"], { cwd: join(dir, "remote.git"), encoding: "utf8" }).trim();
  return { out: r.stdout + r.stderr, code: r.status, calls, branches, mainLog };
}

describe("land-data-pr.sh", () => {
  it("lands the snapshot only after the PR's check run is green, and confirms it MERGED", () => {
    const r = setup({});
    expect(r.code).toBe(0);
    expect(r.out).toContain("LANDED #42");
    expect(r.calls).toMatch(/pr merge 42 .*--match-head-commit [0-9a-f]{40}/);
    expect(r.branches).toContain("ledger/pnp-1");
  });

  it("never pushes main itself, whatever GitHub answers", () => {
    for (const s of [{}, { create: "forbidden" }, { run: "failure" }] as Scenario[]) {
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

  it("a red check leaves the PR open and never merges", () => {
    const r = setup({ run: "failure" });
    expect(r.code).toBe(1);
    expect(r.out).toContain("NAMED STOP [SNAPSHOT_CHECK_RED]");
    expect(r.calls).not.toContain("pr merge");
  });

  it("a check that never appears, or never finishes, is red and never merges", () => {
    for (const [run, stop] of [["none", "SNAPSHOT_CHECK_MISSING"], ["in_progress", "SNAPSHOT_CHECK_TIMEOUT"]] as const) {
      const r = setup({ run });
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
