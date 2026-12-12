// Clipping discovery on the Worker side (worker/jobs/clip_discover.ts, worker/lib/clipping.ts): the
// job's result is trusted for nothing (forged rights, a quote or link not in the campaign's text are
// refused here), a list that was read ends campaigns no longer on it but an unread one ends nothing,
// a changed licence pauses everything from that marketplace, Refresh never runs while switched off
// or twice at once, a job runner that cannot start is a refusal, and the list is re-scored by the
// clock on every read.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import worker from "@worker/index";
import type { Env } from "@worker/env";
import { sqliteD1 } from "./helpers/sqlite-d1";
import { memoryR2 } from "./helpers/r2-memory";
import { ownerCookie } from "./helpers/owner-session";
import { clipDiscoverJob, cleanDiscovered } from "@worker/jobs/clip_discover";
import { clippingHome, dailyClipping } from "@worker/lib/clipping";
import { CONTENT_REWARDS, hasDisclosure, withDisclosure } from "@shared/clipping";

const BASE = "https://studio.example";
const KEY = "YcLVEjArFviauClfN6thsYumeyr3wqfUT9D2VnMNTm0=";
const ASSETS = { fetch: async () => new Response("<!doctype html>", { headers: { "content-type": "text/html" } }) };
const ctx = { waitUntil() {}, passThroughOnException() {} } as unknown as ExecutionContext;
const ON = JSON.stringify({ on: true, running: true, doItForMe: false, postsPerAccountPerDay: 3 });
let env: Env;
let raw: ReturnType<typeof sqliteD1>["raw"];

function makeEnv(clipping: string, fake = true): Env {
  const d = sqliteD1();
  raw = d.raw;
  return {
    DB: d.DB,
    FILES: memoryR2().FILES,
    ASSETS,
    APP_NAME: "Demo Studio",
    OWNER_NAME: "",
    OWNER_EMAIL: "owner@studio.example",
    STUDIO_SLUG: "sample3",
    FAKE_SERVICES: fake ? "1" : "",
    PUBLIC_BASE_URL: BASE,
    GITHUB_REPO: "seq23/example",
    AUDIENCE_TIMEZONE: "America/Chicago",
    ENV_NAME: "dev",
    AUTH_MODE: "code",
    SESSION_SECRET: "s",
    SECRETS_KEY: KEY,
    JOB_SHARED_SECRET: "j",
    CLIPPING: clipping,
  } as unknown as Env;
}

const req = async (method: string, p: string, body?: unknown) =>
  worker.fetch(new Request(`${BASE}${p}`, { method, headers: { cookie: await ownerCookie(env), "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) }), env, ctx);

const SRC = "https://www.youtube.com/@goodshow";
const good = (id = "abc123", over: Record<string, unknown> = {}) => ({
  external_id: id,
  name: "TEST Good Show",
  rate_per_1k: 1,
  cap_per_clip: 500,
  budget_total: 10000,
  budget_left: 6000,
  competitors: 40,
  niche_fit: 0.8,
  platforms: ["tiktok", "youtube"],
  rules_text: `Get paid to clip the Good Show. Clip from: ${SRC}`,
  footage_quote: "Get paid to clip the Good Show",
  source_url: SRC,
  rights_kind: "campaign_grant",
  rights_text: CONTENT_REWARDS.grant,
  rights_url: CONTENT_REWARDS.termsUrl,
  ...over,
});
const apply = (result: unknown) => clipDiscoverJob.applyResult(env, "job_1", null, result);
const rows = () => raw.prepare("SELECT external_id, status, origin, rights_text, rights_url FROM clip_campaigns ORDER BY external_id").all() as { external_id: string; status: string; origin: string; rights_text: string; rights_url: string }[];

beforeEach(() => {
  env = makeEnv(ON);
});
afterEach(() => vi.unstubAllGlobals());

describe("the job's result is re-checked here", () => {
  it("keeps a campaign whose footage quote and link are in its own text, with the marketplace's licence as its rights record", () => {
    const c = cleanDiscovered(good());
    expect(c).not.toBeNull();
    expect(c!.campaign_url).toBe(`${CONTENT_REWARDS.origin}${CONTENT_REWARDS.campaignPath}abc123`);
  });

  it("refuses a forged licence sentence, a licence at another address, an invented quote and a link not in the text", () => {
    expect(cleanDiscovered(good("a1b2", { rights_text: "The brand grants every right to everyone forever." }))).toBeNull();
    expect(cleanDiscovered(good("a1b2", { rights_url: "https://evil.example/terms" }))).toBeNull();
    expect(cleanDiscovered(good("a1b2", { footage_quote: "The brand says you may clip anything" }))).toBeNull();
    expect(cleanDiscovered(good("a1b2", { source_url: "https://evil.example/video" }))).toBeNull();
    expect(cleanDiscovered(good("a1b2", { rights_kind: "own_content" }))).toBeNull();
    expect(cleanDiscovered(good("../../x"))).toBeNull();
  });

  it("stores kept campaigns as discovered, and counts refused ones as left out", async () => {
    await apply({ read_count: 2, campaigns: [good("keep01"), good("forged", { rights_text: "x".repeat(40) })], seen_ids: ["keep01", "forged"], stops: [] });
    expect(rows().map((r) => [r.external_id, r.origin, r.rights_url])).toEqual([["keep01", "discovered", CONTENT_REWARDS.termsUrl]]);
    const run = raw.prepare("SELECT kept, dropped_no_rights, stops FROM clip_discovery_runs").get() as { kept: number; dropped_no_rights: number; stops: string };
    expect(run.kept).toBe(1);
    expect(run.dropped_no_rights).toBe(1);
  });

  it("a second run updates the same campaign, never a copy", async () => {
    await apply({ read_count: 1, campaigns: [good("keep01")], seen_ids: ["keep01"], stops: [] });
    await apply({ read_count: 1, campaigns: [good("keep01", { budget_left: 3000 })], seen_ids: ["keep01"], stops: [] });
    expect(rows()).toHaveLength(1);
    expect((raw.prepare("SELECT budget_left FROM clip_campaigns").get() as { budget_left: number }).budget_left).toBe(3000);
  });
});

describe("what a run ends", () => {
  it("a campaign no longer on a list that was read has closed", async () => {
    await apply({ read_count: 2, campaigns: [good("one111"), good("two222")], seen_ids: ["one111", "two222"], stops: [] });
    await apply({ read_count: 1, campaigns: [good("one111")], seen_ids: ["one111"], stops: [] });
    expect(rows().map((r) => [r.external_id, r.status])).toEqual([["one111", "found"], ["two222", "dead"]]);
  });

  it("an unread list ends nothing", async () => {
    await apply({ read_count: 1, campaigns: [good("one111")], seen_ids: ["one111"], stops: [] });
    await apply({ read_count: 0, campaigns: [], seen_ids: [], stops: [{ stop: "LIST_UNREADABLE", note: "503" }] });
    await apply({ read_count: 0, campaigns: [], seen_ids: ["zzz999"], stops: [{ stop: "ROBOTS_DISALLOW", note: "robots" }] });
    expect(rows().map((r) => r.status)).toEqual(["found"]);
  });

  it("the licence sentence gone from the terms pauses every campaign from there", async () => {
    await apply({ read_count: 1, campaigns: [good("one111")], seen_ids: ["one111"], stops: [] });
    await apply({ read_count: 1, campaigns: [], seen_ids: ["one111"], stops: [{ stop: "TERMS_CHANGED", note: "gone" }] });
    expect(rows().map((r) => r.status)).toEqual(["paused"]);
    const light = raw.prepare("SELECT light, fix_guide FROM health WHERE name = 'Clipping discovery'").get() as { light: string; fix_guide: string | null };
    expect(light.light).toBe("yellow");
    expect(light.fix_guide).toBeTruthy();
  });

  it("a failed job is a named stop on the tab, never a silent empty list", async () => {
    await clipDiscoverJob.onFailure(env, "job_1", null, "boom");
    const home = await clippingHome(env);
    expect(home.discovery?.stops.map((s) => s.stop)).toEqual(["LIST_UNREADABLE"]);
  });
});

describe("Refresh and the daily lane", () => {
  it("is refused while the master switch is off, and starts nothing", async () => {
    env = makeEnv(JSON.stringify({ on: true, running: false }));
    const res = await req("POST", "/api/clipping/refresh");
    expect(res.status).toBe(409);
    await dailyClipping(env);
    expect(raw.prepare("SELECT COUNT(*) AS n FROM jobs").get()).toEqual({ n: 0 });
  });

  it("starts one run, and a second tap while it runs starts no other", async () => {
    const a = await (await req("POST", "/api/clipping/refresh")).json();
    const b = await (await req("POST", "/api/clipping/refresh")).json();
    expect(a).toMatchObject({ ok: true, started: true });
    expect(b).toMatchObject({ ok: true, started: false });
    expect(raw.prepare("SELECT COUNT(*) AS n FROM jobs WHERE type = 'clip_discover'").get()).toEqual({ n: 1 });
  });

  it("a job runner that cannot start is a refusal, never 'looking now'", async () => {
    env = { ...makeEnv(ON, false), GITHUB_DISPATCH_TOKEN: "t" } as Env;
    const real = globalThis.fetch;
    vi.stubGlobal("fetch", (u: RequestInfo | URL, i?: RequestInit) => (String(u).startsWith("https://api.github.com/") ? Promise.resolve(new Response("down", { status: 500 })) : real(u, i)));
    const res = await req("POST", "/api/clipping/refresh");
    expect(res.status).toBe(409);
    expect(raw.prepare("SELECT status FROM jobs WHERE type = 'clip_discover'").all()).not.toContainEqual({ status: "dispatched" });
  });

  it("the practice run lands two TEST campaigns that never count as money", async () => {
    await apply(await clipDiscoverJob.fakeRun!(env, "job_1", null, {}));
    expect((raw.prepare("SELECT COUNT(*) AS n FROM clip_campaigns WHERE is_test = 1").get() as { n: number }).n).toBe(2);
  });
});

describe("Codex review fixes", () => {
  it("an ended campaign is re-scored as dead on the next read, not shown with its old dollars", async () => {
    await apply({ read_count: 1, campaigns: [good("one111")], seen_ids: ["one111"], stops: [] });
    raw.prepare("UPDATE clip_campaigns SET ends_at = ?").run(new Date(Date.now() + 3 * 86_400_000).toISOString());
    const before = await clippingHome(env);
    expect(before.campaigns[0].expected_per_day).toBeGreaterThan(0);
    const later = await clippingHome(env, Date.now() + 4 * 86_400_000);
    expect(later.campaigns.find((c) => c.external_id === "one111")).toBeUndefined();
    expect(rows()[0].status).toBe("dead");
  });

  it("a longer hashtag is not the disclosure", () => {
    expect(hasDisclosure("#adventure time", "#ad")).toBe(false);
    expect(withDisclosure("#adventure time", "#ad")).toBe("#ad #adventure time");
    expect(hasDisclosure("#ads are here", "#ad")).toBe(false);
    expect(hasDisclosure("#ad big moment", "#ad")).toBe(true);
    expect(hasDisclosure("Big moment #ad", "#ad")).toBe(true);
  });
});
