// The weekly long-video test turns the "Clip cutting" light red when it fails in the cut, and only then.
// A failed read, a missing run, an old run or a footage-download failure is "unknown": never green, never red.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { weeklyCutProof, FETCH_STEP } from "@worker/lib/cuttingProof";
import { CLIP_CUTTING, serviceHealthRows } from "@worker/crons/buffer-sync";
import type { Env } from "@worker/env";
import { sqliteD1 } from "./helpers/sqlite-d1";

const NOW = Date.parse("2026-12-23T12:00:00Z");
const env = { FAKE_SERVICES: "0", GITHUB_REPO: "owner/repo", GITHUB_DISPATCH_TOKEN: "tok" } as unknown as Env;
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
const run = (over: Record<string, unknown> = {}) => ({ workflow_runs: [{ id: 7, status: "completed", conclusion: "success", updated_at: "2026-12-22T06:40:00Z", ...over }] });
const jobsWith = (...steps: [string, string][]) => ({ jobs: [{ name: "light", steps: steps.map(([name, conclusion]) => ({ name, conclusion })) }] });
/** A fetch that answers the runs list, then (if asked) the jobs list. */
const fetcher = (runs: Response | Error, jobs?: Response | Error) => async (url: string) => {
  const r = url.includes("/jobs") ? jobs : runs;
  if (!r) throw new Error("unexpected call");
  if (r instanceof Error) throw r;
  return r.clone();
};

describe("weeklyCutProof", () => {
  it("a recent passing run is ok", async () => {
    const p = await weeklyCutProof(env, fetcher(json(run())), NOW);
    expect(p.state).toBe("ok");
  });
  it("a failed cut step is red", async () => {
    const p = await weeklyCutProof(env, fetcher(json(run({ conclusion: "failure" })), json(jobsWith(["Fetch the footage", "success"], ["Cut it for real", "failure"]))), NOW);
    expect(p.state).toBe("red");
    expect(p.note).toContain("2026-12-22");
  });
  it("a failure in the footage download only is unknown, not red", async () => {
    const p = await weeklyCutProof(env, fetcher(json(run({ conclusion: "failure" })), json(jobsWith([FETCH_STEP, "failure"], ["Cut it for real", "skipped"]))), NOW);
    expect(p.state).toBe("unknown");
  });
  it("a timed-out run is red; a failure whose steps cannot be read is red too (the cut may be what broke)", async () => {
    expect((await weeklyCutProof(env, fetcher(json(run({ conclusion: "timed_out" })), json(jobsWith(["Cut it for real", "cancelled"]))), NOW)).state).toBe("red");
    expect((await weeklyCutProof(env, fetcher(json(run({ conclusion: "failure" })), json({}, 502)), NOW)).state).toBe("red");
  });
  it("a cancelled run, no run, an old pass and a missing date are unknown, never ok", async () => {
    expect((await weeklyCutProof(env, fetcher(json(run({ conclusion: "cancelled" }))), NOW)).state).toBe("unknown");
    expect((await weeklyCutProof(env, fetcher(json({ workflow_runs: [] })), NOW)).state).toBe("unknown");
    expect((await weeklyCutProof(env, fetcher(json(run({ updated_at: "2026-12-01T06:40:00Z" }))), NOW)).state).toBe("unknown"); // 22 days old
    expect((await weeklyCutProof(env, fetcher(json(run({ updated_at: "2026-12-08T12:00:00Z" }))), NOW)).state).toBe("ok"); // 15 days: the boundary still counts
    expect((await weeklyCutProof(env, fetcher(json(run({ updated_at: "2026-12-08T11:59:00Z" }))), NOW)).state).toBe("unknown");
    expect((await weeklyCutProof(env, fetcher(json(run({ updated_at: undefined }))), NOW)).state).toBe("unknown");
  });
  it("GitHub down, rate limited or answering nonsense is unknown, never ok", async () => {
    for (const r of [new Error("network"), json({ message: "rate limit" }, 403), json({ not: "runs" }), json("x", 500)]) {
      expect((await weeklyCutProof(env, fetcher(r), NOW)).state).toBe("unknown");
    }
  });
  it("test mode and an unset or odd repo make no call", async () => {
    const never = async () => { throw new Error("called"); };
    expect((await weeklyCutProof({ ...env, FAKE_SERVICES: "1" } as unknown as Env, never, NOW)).state).toBe("unknown");
    expect((await weeklyCutProof({ ...env, GITHUB_REPO: "" } as unknown as Env, never, NOW)).state).toBe("unknown");
    expect((await weeklyCutProof({ ...env, GITHUB_REPO: "a/b/../../c" } as unknown as Env, never, NOW)).state).toBe("unknown");
  });
  it("asks for the main branch's scheduled runs only, never sends the token anywhere but GitHub", async () => {
    const seen: { url: string; auth?: string }[] = [];
    await weeklyCutProof(env, async (url, init) => { seen.push({ url, auth: (init?.headers as Record<string, string>).authorization }); return json(run()); }, NOW);
    expect(seen[0]!.url).toMatch(/^https:\/\/api\.github\.com\/repos\/owner\/repo\/actions\/workflows\/selftest-longvideo\.yml\/runs\?event=schedule&branch=main&status=completed/);
    expect(seen[0]!.auth).toBe("Bearer tok");
  });
});

describe("the Clip cutting light", () => {
  let raw: ReturnType<typeof sqliteD1>["raw"];
  let e: Env;
  const light = () => raw.prepare("SELECT light, note FROM health WHERE name = ?").get(CLIP_CUTTING) as { light: string; note: string } | undefined;
  beforeEach(() => {
    const d = sqliteD1();
    raw = d.raw;
    e = { DB: d.DB, FAKE_SERVICES: "0", RESEND_API_KEY: "re_test", GITHUB_DISPATCH_TOKEN: "x", GITHUB_REPO: "owner/repo", OWNER_EMAIL: "o@example.com", PUBLIC_BASE_URL: "https://e.test" } as unknown as Env;
    raw.prepare("INSERT INTO dumps (id, door, status) VALUES ('d1', 'new', 'ready')").run();
    raw.prepare("INSERT INTO jobs (id, type, status, ref_id, nonce, finished_at) VALUES ('j1', 'cut', 'done', 'd1', 'n', ?)").run(new Date().toISOString());
  });
  afterEach(() => vi.unstubAllGlobals());
  const github = (runs: Response, jobs?: Response) => vi.stubGlobal("fetch", async (url: string) => (String(url).includes("/jobs") ? jobs! : runs).clone());

  it("a failed weekly run turns a green light red, with the fix guide", async () => {
    github(json(run({ conclusion: "failure", updated_at: new Date().toISOString() })), json(jobsWith(["Cut it for real", "failure"])));
    await serviceHealthRows(e);
    expect(light()).toMatchObject({ light: "red", note: expect.stringContaining("weekly long-video test failed") });
  });
  it("a passing, unreadable or footage-failed weekly run leaves the light as the cut jobs made it (green)", async () => {
    github(json(run({ updated_at: new Date().toISOString() })));
    await serviceHealthRows(e);
    expect(light()?.light).toBe("green");
    github(json({}, 500));
    await serviceHealthRows(e);
    expect(light()?.light).toBe("green");
    github(json(run({ conclusion: "failure", updated_at: new Date().toISOString() })), json(jobsWith([FETCH_STEP, "failure"])));
    await serviceHealthRows(e);
    expect(light()?.light).toBe("green");
  });
  it("goes green again the hour after the next weekly run passes", async () => {
    github(json(run({ conclusion: "failure", updated_at: new Date().toISOString() })), json(jobsWith(["Cut it for real", "failure"])));
    await serviceHealthRows(e);
    expect(light()?.light).toBe("red");
    github(json(run({ updated_at: new Date().toISOString() })));
    await serviceHealthRows(e);
    expect(light()?.light).toBe("green");
  });
});
