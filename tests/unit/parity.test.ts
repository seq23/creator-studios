// Studio parity (owner, 23 Oct 2026): every studio runs the same commit. scripts/parity-check.mjs.
import { describe, expect, it } from "vitest";
// @ts-expect-error plain .mjs script
import { checkParity, LAG_WAITS_MS, settle } from "../../scripts/parity-check.mjs";

const studios = [{ slug: "a", url: "https://a.example" }, { slug: "b", url: "https://b.example" }];
const ok = (slug: string, build = "abc1234def") => ({ ok: true, studio: slug, login: "code", build });

describe("studio parity", () => {
  it("passes when every studio answers as itself on the deployed commit", () => {
    expect(checkParity(studios, { a: ok("a"), b: ok("b") }, "abc1234def")).toEqual([]);
  });
  it("negative proof: old code, no answer, wrong studio, open login, zero studios, no expected commit each fail", () => {
    const text = checkParity(studios, { a: ok("a", "old0000"), b: null }, "abc1234def").join("\n");
    expect(text).toMatch(/a: runs old0000, main deployed abc1234/);
    expect(text).toMatch(/b: https:\/\/b\.example\/healthz did not answer/);
    expect(checkParity(studios, { a: { ...ok("a"), studio: "b" }, b: { ...ok("b"), login: "open" } }, "abc1234def").join("\n")).toMatch(/a: answers as studio "b"[\s\S]*b: login is "open"/);
    expect(checkParity([], {}, "abc1234def")).toEqual(["no studios in the registry (Rule 0)"]);
    expect(checkParity(studios, { a: ok("a"), b: ok("b") }, "").join("\n")).toMatch(/no expected commit/);
  });
});

describe("studio parity while a deploy rolls out", () => {
  const NEW = "f".repeat(40);
  const OLD = "6".repeat(40);
  const live = { a: ok("a", NEW), b: ok("b", NEW) };
  const behind = { a: ok("a", NEW), b: ok("b", OLD) };

  /** reads: what the studios answer on each pass (the last repeats). shas: the newest deploy on each pass. */
  async function go(reads: Record<string, unknown>[], shas: string[] = [NEW], list = studios) {
    const slept: number[] = [];
    let passes = 0;
    let at = 0;
    const out = await settle(list, {
      expected: () => {
        at = passes++;
        return shas[Math.min(at, shas.length - 1)];
      },
      read: async (s: { slug: string }) => reads[Math.min(at, reads.length - 1)][s.slug],
      sleep: async (ms: number) => void slept.push(ms),
      log: () => {},
    });
    return { stop: out.stop, problems: out.problems, sha: out.sha, slept, passes };
  }

  it("retries a studio still on the old commit, then passes", async () => {
    const r = await go([behind, behind, live]);
    expect(r.stop).toBe("");
    expect(r.passes).toBe(3);
    expect(r.slept).toEqual(LAG_WAITS_MS.slice(0, 2));
  });
  it("stops by name when the deploy never catches up, inside 5 minutes of waiting", async () => {
    const r = await go([behind]);
    expect(r.stop).toBe("PARITY_DEPLOY_LAG");
    expect(r.passes).toBe(5);
    expect(r.problems).toEqual(["b: runs 6666666, main deployed fffffff"]);
    expect(r.slept).toEqual(LAG_WAITS_MS);
    expect(r.slept.reduce((n, ms) => n + ms, 0)).toBeLessThan(5 * 60_000);
  });
  it.each([
    ["no answer", { a: ok("a", NEW), b: null }],
    ["not ok", { a: ok("a", NEW), b: { ...ok("b", OLD), ok: false } }],
    ["another studio", { a: ok("a", NEW), b: ok("a", OLD) }],
    ["open login", { a: ok("a", NEW), b: { ...ok("b", OLD), login: "open" } }],
    ["unknown build", { a: ok("a", NEW), b: ok("b", "") }],
    ["a lag beside a real fault", { a: ok("a", OLD), b: null }],
  ])("a real mismatch fails at once: %s", async (_name, health) => {
    const r = await go([health, live]);
    expect(r.stop).toBe("PARITY FAILED");
    expect(r.passes).toBe(1);
    expect(r.slept).toEqual([]);
  });
  it("no expected commit and zero studios fail at once", async () => {
    // One studio: its one commit would otherwise balance the one "no expected commit" line.
    expect(await go([live], [""], studios.slice(0, 1))).toMatchObject({ stop: "PARITY FAILED", slept: [] });
    expect(await go([live], [NEW], [])).toMatchObject({ stop: "PARITY FAILED", slept: [] });
  });
  it("compares against a newer deploy that finished while waiting", async () => {
    const NEWER = "a".repeat(40);
    const r = await go([behind, { a: ok("a", NEWER), b: ok("b", NEWER) }], [NEW, NEWER]);
    expect(r.stop).toBe("");
    expect(r.sha).toBe(NEWER);
  });
});
