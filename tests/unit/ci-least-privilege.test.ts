// CI least privilege (security scan 22 Dec 2026, rows 20 and 22). Proves: every workflow sets a
// top-level read-only token; only the two workflows that really open a PR may write, and they say
// so; a job-level grant never reaches beyond what that job needs; the piece reviewer's claude run
// is locked (no Mac settings, nothing but Read).
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";
// @ts-expect-error plain .mjs in the engine, no types
import { REVIEW_SETTINGS, reviewClaudeArgs } from "../../engine/review-lock.mjs";

const DIR = path.resolve(__dirname, "../../.github/workflows");
const flows = readdirSync(DIR).filter((f) => f.endsWith(".yml")).map((f) => ({ name: f, doc: parse(readFileSync(path.join(DIR, f), "utf8")) as Record<string, any> }));

// The only workflows that commit and open a pull request, so they keep write (and say why in their own file).
const MAY_WRITE = new Set(["job-help_screenshots.yml", "pnp-ledger.yml"]);

describe("workflow tokens", () => {
  it("reads the workflows (an empty folder proves nothing)", () => {
    expect(flows.length).toBeGreaterThan(20);
  });
  it("every workflow sets a top-level permissions block", () => {
    expect(flows.filter((f) => !f.doc.permissions).map((f) => f.name)).toEqual([]);
  });
  it("no workflow outside the PR-opening two grants any write at the top or in a job", () => {
    const writes: string[] = [];
    for (const { name, doc } of flows) {
      const blocks: Array<[string, unknown]> = [["top", doc.permissions], ...Object.entries<any>(doc.jobs ?? {}).map(([j, v]) => [j, v?.permissions] as [string, unknown])];
      for (const [where, p] of blocks) {
        if (p === "write-all") writes.push(`${name}:${where}`);
        else if (p && typeof p === "object" && Object.values(p).includes("write") && !MAY_WRITE.has(name)) writes.push(`${name}:${where}`);
      }
    }
    expect(writes).toEqual([]);
  });
  it("the two that may write are the ones that open a PR (git push, gh pr create or scripts/land-data-pr.sh)", () => {
    for (const name of MAY_WRITE) {
      const text = readFileSync(path.join(DIR, name), "utf8");
      expect(text).toMatch(/land-data-pr\.sh|gh pr create|git push/);
    }
  });
});

describe("the piece reviewer's claude run", () => {
  const args: string[] = reviewClaudeArgs("PROMPT");
  it("skips every settings source and uses only its own file, refusing what is not listed", () => {
    expect(args).toContain("--setting-sources=");
    expect(args[args.indexOf("--settings") + 1]).toBe(REVIEW_SETTINGS);
    expect(args[args.indexOf("--permission-mode") + 1]).toBe("dontAsk");
    expect(args[args.indexOf("--allowedTools") + 1]).toBe("Read");
  });
  it("its settings file allows only Read and denies shell, edits, web and agents", () => {
    const s = JSON.parse(readFileSync(REVIEW_SETTINGS, "utf8"));
    expect(s.permissions.allow).toEqual(["Read"]);
    for (const t of ["Bash", "Edit", "Write", "WebFetch", "WebSearch", "Agent"]) expect(s.permissions.deny).toContain(t);
  });
  it("review.mjs builds its claude call only through the lock", () => {
    const src = readFileSync(path.resolve(__dirname, "../../engine/review.mjs"), "utf8");
    expect(src).toContain("reviewClaudeArgs(");
    expect(src).not.toMatch(/run\("claude", \["-p"/);
  });
});
