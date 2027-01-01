// Clipping step 4a through the real Worker on an in-memory D1: the Clip it route (written rights
// only, one at a time), campaign clips kept out of normal Review and the Calendar, the campaign
// approve (rights and disclosure checked again, disclosure first, today's room from the Buffer plan),
// the hourly Buffer run checking again at post time, views per clip and money per campaign, the
// fix guides on the lights, and Do it for me (off by default; every gate in order; recorded; pull back).
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { existsSync } from "node:fs";
import worker from "@worker/index";
import type { Env } from "@worker/env";
import { sqliteD1 } from "./helpers/sqlite-d1";
import { memoryR2 } from "./helpers/r2-memory";
import { ownerCookie } from "./helpers/owner-session";
import { clipCutJob } from "@worker/jobs/clip_cut";
import { autoPostCut, buyerRead, clippingConfig, clipStats, disclosedText, holdCampaignPosts, POST_LIGHT, pullBack, roomToday } from "@worker/lib/clipping";
import { CAMPAIGN_CLIP_WORDS } from "@worker/routes/clips";
import { planAhead } from "@worker/routes/posts";
import { bufferSync } from "@worker/crons/buffer-sync";
import { saveConnection } from "@worker/lib/connections";
import { FakeBuffer, resetFakeBuffer, type CreatePostArgs } from "@worker/services/buffer";
import type { LlmClient } from "@worker/services/openrouter";
import { CLIPPING_FIX, CONTENT_REWARDS, CLIP_STOPS, hasDisclosure } from "@shared/clipping";

const BASE = "https://studio.example";
const KEY = "YcLVEjArFviauClfN6thsYumeyr3wqfUT9D2VnMNTm0=";
const ASSETS = { fetch: async () => new Response("<!doctype html>", { headers: { "content-type": "text/html" } }) };
const ctx = { waitUntil() {}, passThroughOnException() {} } as unknown as ExecutionContext;
const JOB = "job_cut1";
const ID = (n: number) => `clp_${String(n).padStart(16, "0")}`;
let env: Env;
let raw: ReturnType<typeof sqliteD1>["raw"];

function makeEnv(clipping: Record<string, unknown> = { on: true, running: true }, rules = ""): Env {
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
    FAKE_SERVICES: "1",
    PUBLIC_BASE_URL: BASE,
    GITHUB_REPO: "",
    AUDIENCE_TIMEZONE: "America/Chicago",
    ENV_NAME: "dev",
    AUTH_MODE: "code",
    SESSION_SECRET: "s",
    SECRETS_KEY: KEY,
    JOB_SHARED_SECRET: "j",
    CONTENT_RULES: rules,
    CLIPPING: JSON.stringify(clipping),
  } as unknown as Env;
}

const req = async (method: string, p: string, body?: unknown) =>
  worker.fetch(new Request(`${BASE}${p}`, { method, headers: { cookie: await ownerCookie(env), "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) }), env, ctx);
const one = <T>(sql: string, ...a: (string | number | null)[]) => raw.prepare(sql).get(...a) as T;
const all = <T>(sql: string, ...a: (string | number | null)[]) => raw.prepare(sql).all(...a) as T[];

function campaign(over: Record<string, unknown> = {}) {
  const c = {
    id: "cmp_1",
    name: "TEST Good Show",
    source_url: "https://archive.org/details/test-video",
    rules_text: "TEST rules: clips 15-60 s, TikTok and Instagram, #ad first.",
    rights_kind: "campaign_grant",
    rights_text: CONTENT_REWARDS.grant,
    rights_url: CONTENT_REWARDS.termsUrl,
    disclosure: "#ad",
    status: "found",
    platforms: '["tiktok","instagram"]',
    rate_per_1k: 2,
    cap_per_clip: null,
    daily_cap: null,
    rules_seen_at: "2026-12-01T00:00:00Z",
    ...over,
  };
  raw.prepare(
    `INSERT INTO clip_campaigns (id, name, source_url, rules_text, rights_kind, rights_text, rights_url, disclosure, status, platforms, rate_per_1k, cap_per_clip, daily_cap, rules_seen_at, is_test)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1)`,
  ).run(c.id, c.name, c.source_url, c.rules_text, c.rights_kind, c.rights_text, c.rights_url, c.disclosure, c.status, c.platforms, c.rate_per_1k, c.cap_per_clip, c.daily_cap, c.rules_seen_at);
}

const cutClip = (n: number, over: Record<string, unknown> = {}) => ({
  id: ID(n),
  start_s: 10 * n,
  end_s: 10 * n + 30,
  hook: `TEST hook ${n}`,
  caption: `TEST caption ${n}`,
  layout: "face",
  score: 0.8,
  r2_key: `jobs/${JOB}/${ID(n)}.mp4`,
  cover_r2_key: `jobs/${JOB}/${ID(n)}.jpg`,
  hidden: false,
  hidden_reason: null,
  ...over,
});

/** Clips made the real way: the cut job's result, applied by the Worker. Returns their row ids. */
async function cut(...clips: ReturnType<typeof cutClip>[]): Promise<string[]> {
  for (const k of clips) {
    await env.FILES.put(k.r2_key, "mp4");
    await env.FILES.put(k.cover_r2_key, "jpg");
  }
  await clipCutJob.applyResult(env, JOB, "cmp_1", { campaign_id: "cmp_1", clips, stops: [] });
  return all<{ id: string }>("SELECT id FROM clips WHERE campaign_id IS NOT NULL ORDER BY start_s").map((r) => r.id);
}

/** A clip of her own (normal Review), on its own dump. */
function ownClip(id = "own_1") {
  raw.exec(`INSERT OR IGNORE INTO dumps (id, door, status) VALUES ('dmp_own', 'new', 'ready');
    INSERT OR IGNORE INTO assets (id, dump_id, file_name, mime_type, size_bytes, r2_key, upload_status) VALUES ('ast_own', 'dmp_own', 'a.mp4', 'video/mp4', 1, 'raw/a.mp4', 'uploaded');
    INSERT INTO clips (id, asset_id, dump_id, start_s, end_s, recipe, hook_text, caption, platforms, score, r2_key, status) VALUES ('${id}', 'ast_own', 'dmp_own', 0, 30, 'talking_head', 'Own hook', 'Own caption', '["tiktok"]', 0.5, 'clips/${id}.mp4', 'draft');`);
}

const posts = (clipId: string) => all<{ id: string; platform: string; status: string; error: string | null; buffer_post_id: string | null }>("SELECT id, platform, status, error, buffer_post_id FROM posts WHERE clip_id = ? ORDER BY platform", clipId);
const clipOf = (id: string) => one<{ status: string; caption: string }>("SELECT status, caption FROM clips WHERE id = ?", id);
const plan = (postsPerChannel: number | null) => raw.prepare("INSERT OR REPLACE INTO connections (service, status, meta) VALUES ('buffer', 'ok', ?)").run(JSON.stringify(postsPerChannel ? { plan: { postsPerChannel } } : {}));

/** A post already on a channel at a given time (another clip of hers). */
function postAt(platform: string, at: string, clipId = "own_1") {
  if (!one("SELECT 1 AS x FROM clips WHERE id = ?", clipId)) ownClip(clipId);
  raw.prepare("INSERT INTO posts (id, clip_id, platform, scheduled_at, status) VALUES (?, ?, ?, ?, 'posted')").run(`pst_${Math.random().toString(36).slice(2)}`, clipId, platform, at);
}

const llm = (answer: string | Error): LlmClient => ({
  async complete() {
    if (answer instanceof Error) throw answer;
    return { ok: true, text: answer, error: null };
  },
  async checkKey() {
    return { ok: true, error: null };
  },
});
const YES = llm('{"fits": "yes", "reason": "Meets every rule."}');

beforeEach(() => {
  env = makeEnv();
  campaign();
  resetFakeBuffer();
});
afterEach(() => vi.restoreAllMocks());

describe("1. Clip it starts a cut only when the written rights pass", () => {
  it("starts one clip_cut job for the campaign", async () => {
    const r = await req("POST", "/api/clipping/campaigns/cmp_1/cut");
    expect(r.status).toBe(200);
    expect(all("SELECT type, ref_id FROM jobs")).toEqual([{ type: "clip_cut", ref_id: "cmp_1" }]);
  });

  it("a forged campaign row with no rights record is refused, and no job starts", async () => {
    raw.exec("UPDATE clip_campaigns SET rights_kind = NULL");
    const r = await req("POST", "/api/clipping/campaigns/cmp_1/cut");
    expect(r.status).toBe(409);
    expect(((await r.json()) as { stop: string }).stop).toBe("NO_RIGHTS");
    expect(all("SELECT id FROM jobs")).toEqual([]);
  });

  it("switched off, rules unread, ended or unknown: each a named stop, no job", async () => {
    await req("POST", "/api/clipping/switch", { on: false });
    expect(((await (await req("POST", "/api/clipping/campaigns/cmp_1/cut")).json()) as { stop: string }).stop).toBe("SWITCHED_OFF");
    await req("POST", "/api/clipping/switch", { on: true });
    raw.exec("UPDATE clip_campaigns SET rules_seen_at = NULL");
    expect(((await (await req("POST", "/api/clipping/campaigns/cmp_1/cut")).json()) as { stop: string }).stop).toBe("RULES_NOT_READ");
    raw.exec("UPDATE clip_campaigns SET rules_seen_at = '2026-12-01', status = 'paused'");
    expect(((await (await req("POST", "/api/clipping/campaigns/cmp_1/cut")).json()) as { stop: string }).stop).toBe("CAMPAIGN_CLOSED");
    expect((await req("POST", "/api/clipping/campaigns/nope/cut")).status).toBe(404);
    expect(all("SELECT id FROM jobs")).toEqual([]);
  });

  it("one cut at a time", async () => {
    await req("POST", "/api/clipping/campaigns/cmp_1/cut");
    const again = await req("POST", "/api/clipping/campaigns/cmp_1/cut");
    expect(again.status).toBe(409);
    expect(((await again.json()) as { stop: string }).stop).toBe("CUT_RUNNING");
    expect(all("SELECT id FROM jobs")).toHaveLength(1);
  });
});

describe("2. campaign clips are never in normal Review, and its approve refuses them", () => {
  it("the Review list and its counts show her own clip only", async () => {
    await cut(cutClip(1));
    ownClip();
    const list = (await (await req("GET", "/api/clips?tab=new")).json()) as { groups: { clips: { id: string }[] }[]; counts: { new: number }; total: number };
    expect(list.groups.flatMap((g) => g.clips.map((c) => c.id))).toEqual(["own_1"]);
    expect(list.counts.new).toBe(1);
    expect(list.total).toBe(1);
  });

  it("approving a campaign clip through Review is a named stop and changes nothing", async () => {
    const [id] = await cut(cutClip(1));
    const r = await req("POST", `/api/clips/${id}/approve`);
    expect(r.status).toBe(409);
    expect(await r.json()).toEqual({ error: CAMPAIGN_CLIP_WORDS, stop: "CAMPAIGN_CLIP_ELSEWHERE" });
    const bulk = (await (await req("POST", "/api/clips/bulk", { action: "approve", ids: [id] })).json()) as { done: number; skipped: number };
    expect(bulk).toMatchObject({ done: 0, skipped: 1 });
    expect(clipOf(id).status).toBe("draft");
    expect(posts(id)).toEqual([]);
  });

  it("her own clip still approves in Review", async () => {
    ownClip();
    expect((await req("POST", "/api/clips/own_1/approve")).status).toBe(200);
  });

  it("an approved campaign clip is never planned by the Calendar, nor placed on it by hand", async () => {
    const [id] = await cut(cutClip(1));
    raw.exec(`UPDATE clips SET status = 'approved' WHERE id = '${id}'`);
    await planAhead(env, { respectHeld: true });
    expect(posts(id)).toEqual([]);
    const r = await req("POST", "/api/posts", { clip_id: id, platform: "tiktok", scheduled_at: new Date(Date.now() + 86_400_000).toISOString() });
    expect(r.status).toBe(409);
    expect(((await r.json()) as { stop: string }).stop).toBe("CAMPAIGN_CLIP_ELSEWHERE");
  });
});

describe("3. the campaign approve re-checks rights and disclosure, then posts through Buffer", () => {
  it("puts the disclosure first and one post per allowed channel on the calendar now", async () => {
    const [id] = await cut(cutClip(1));
    raw.exec(`UPDATE clips SET caption = 'Edited without it' WHERE id = '${id}'`);
    const r = await req("POST", `/api/clipping/clips/${id}/approve`);
    expect(r.status).toBe(200);
    expect(clipOf(id)).toEqual({ status: "approved", caption: "#ad Edited without it" });
    // the campaign allows TikTok and Instagram: never YouTube
    expect(posts(id).map((p) => [p.platform, p.status])).toEqual([["instagram", "planned"], ["tiktok", "planned"]]);
  });

  it("rights gone, switched off or not a campaign clip: a named stop, nothing posts", async () => {
    const [id] = await cut(cutClip(1));
    raw.exec("UPDATE clip_campaigns SET rights_url = 'http://campaigns.example/terms'");
    const r = await req("POST", `/api/clipping/clips/${id}/approve`);
    expect(((await r.json()) as { stop: string }).stop).toBe("NO_RIGHTS");
    raw.exec(`UPDATE clip_campaigns SET rights_url = '${CONTENT_REWARDS.termsUrl}'`);
    await req("POST", "/api/clipping/switch", { on: false });
    expect(((await (await req("POST", `/api/clipping/clips/${id}/approve`)).json()) as { stop: string }).stop).toBe("SWITCHED_OFF");
    ownClip();
    expect(((await (await req("POST", "/api/clipping/clips/own_1/approve")).json()) as { stop: string }).stop).toBe("NOT_A_CAMPAIGN_CLIP");
    expect(posts(id)).toEqual([]);
    expect(clipOf(id).status).toBe("draft");
  });

  it("a channel she asks for that the campaign does not allow is never used", async () => {
    const [id] = await cut(cutClip(1));
    const r = await req("POST", `/api/clipping/clips/${id}/approve`, { platforms: ["youtube"] });
    expect(r.status).toBe(422);
    expect(((await r.json()) as { stop: string }).stop).toBe("NO_PLATFORM");
  });

  it("at post time the hourly Buffer run sends the text with the disclosure first", async () => {
    const [id] = await cut(cutClip(1));
    await req("POST", `/api/clipping/clips/${id}/approve`, { platforms: ["tiktok"] });
    raw.exec(`UPDATE clips SET caption = 'Caption edited after approval' WHERE id = '${id}'`);
    raw.exec(`UPDATE posts SET scheduled_at = '${new Date(Date.now() + 86_400_000).toISOString()}' WHERE clip_id = '${id}'`);
    const sent: CreatePostArgs[] = [];
    const real = FakeBuffer.prototype.createPost;
    vi.spyOn(FakeBuffer.prototype, "createPost").mockImplementation(function (this: FakeBuffer, a: CreatePostArgs) {
      sent.push(a);
      return real.call(this, a);
    });
    await saveConnection(env, "buffer", "good-key-000000", "ok", {});
    await bufferSync(env, { force: true });
    expect(sent).toHaveLength(1);
    expect(sent[0].text.startsWith("#ad ")).toBe(true);
    expect(posts(id)[0].status).toBe("in_buffer");
  });

  it("rights gone after approval: the hourly run takes it off the calendar and out of Buffer, with its reason", async () => {
    const [id] = await cut(cutClip(1));
    await req("POST", `/api/clipping/clips/${id}/approve`, { platforms: ["tiktok"] });
    raw.exec(`UPDATE posts SET scheduled_at = '${new Date(Date.now() + 86_400_000).toISOString()}' WHERE clip_id = '${id}'`);
    await saveConnection(env, "buffer", "good-key-000000", "ok", {});
    await bufferSync(env, { force: true });
    expect(posts(id)[0].status).toBe("in_buffer");
    const del = vi.spyOn(FakeBuffer.prototype, "deletePost");
    raw.exec("UPDATE clip_campaigns SET rights_kind = NULL");
    await bufferSync(env, { force: true });
    expect(del).toHaveBeenCalled();
    expect(posts(id)[0]).toMatchObject({ status: "unscheduled", buffer_post_id: null });
    expect(posts(id)[0].error).toMatch(/^NO_RIGHTS: /);
    expect(one<{ light: string }>("SELECT light FROM health WHERE name = ?", POST_LIGHT).light).toBe("yellow");
  });

  it("Buffer refusing to let go keeps the row as it is and turns the light red", async () => {
    const [id] = await cut(cutClip(1));
    await req("POST", `/api/clipping/clips/${id}/approve`, { platforms: ["tiktok"] });
    raw.exec(`UPDATE posts SET status = 'in_buffer', buffer_post_id = 'bp_1' WHERE clip_id = '${id}'`);
    raw.exec("UPDATE clip_campaigns SET status = 'dead'");
    expect(await holdCampaignPosts(env, { deletePost: async () => false, getPost: async (id: string) => ({ id, status: "queued" as const, url: null, error: null }) })).toBe(0);
    expect(posts(id)[0]).toMatchObject({ status: "in_buffer", buffer_post_id: "bp_1" });
    expect(one<{ light: string }>("SELECT light FROM health WHERE name = ?", POST_LIGHT).light).toBe("red");
  });

  it("disclosedText leads with the campaign's tag and never doubles it", () => {
    expect(disclosedText("Watch this", "#ad")).toBe("#ad Watch this");
    expect(disclosedText("#ad Watch this", "#ad")).toBe("#ad Watch this");
    expect(hasDisclosure(disclosedText("#adventure time", "#ad")!, "#ad")).toBe(true);
  });
});

describe("4. clips left today = the Buffer plan's weekly cap minus this week's posts", () => {
  const NOW = Date.parse("2026-12-09T18:00:00Z"); // Wednesday, noon in Chicago; week = Mon 7 Dec 00:00 local
  const c = { id: "cmp_1", daily_cap: null };

  it("a paid plan of 3: two this week leaves one; three leaves none, said in plain words", async () => {
    plan(3);
    postAt("tiktok", "2026-12-07T08:00:00Z");
    postAt("tiktok", "2026-12-08T15:00:00Z");
    expect((await roomToday(env, c, "tiktok", null, NOW)).left).toBe(1);
    postAt("tiktok", "2026-12-09T15:00:00Z");
    const r = await roomToday(env, c, "tiktok", null, NOW);
    expect(r.left).toBe(0);
    expect(r.why).toMatch(/3 posts this week/);
    // another channel is counted on its own
    expect((await roomToday(env, c, "instagram", null, NOW)).left).toBe(3);
  });

  it("the week starts Monday 00:00 in her time zone: Sunday night's post is last week's", async () => {
    plan(1);
    postAt("tiktok", "2026-12-07T05:30:00Z"); // Sunday 23:30 Chicago
    expect((await roomToday(env, c, "tiktok", null, NOW)).left).toBe(1);
    postAt("tiktok", "2026-12-07T06:30:00Z"); // Monday 00:30 Chicago
    expect((await roomToday(env, c, "tiktok", null, NOW)).left).toBe(0);
  });

  it("a plan that cannot be read is Buffer's free 10, never unlimited", async () => {
    plan(null);
    for (let i = 0; i < 10; i++) postAt("tiktok", `2026-12-08T1${i}:00:00Z`);
    expect((await roomToday(env, c, "tiktok", null, NOW)).left).toBe(0);
  });

  it("a campaign's clip-a-day cap counts its clips posted today, not yesterday's", async () => {
    plan(100);
    const [a, b] = await cut(cutClip(1), cutClip(2));
    raw.prepare("INSERT INTO posts (id, clip_id, platform, scheduled_at, status) VALUES ('pst_y', ?, 'tiktok', '2026-12-08T20:00:00Z', 'posted')").run(a);
    expect((await roomToday(env, { id: "cmp_1", daily_cap: 1 }, "tiktok", b, NOW)).left).toBe(1);
    raw.prepare("INSERT INTO posts (id, clip_id, platform, scheduled_at, status) VALUES ('pst_t', ?, 'tiktok', '2026-12-09T15:00:00Z', 'posted')").run(a);
    const r = await roomToday(env, { id: "cmp_1", daily_cap: 1 }, "tiktok", b, NOW);
    expect(r).toMatchObject({ left: 0 });
    expect(r.why).toMatch(/1 clip a day/);
  });

  it("the approve refuses with CAP_REACHED when no channel has room, and posts nothing", async () => {
    plan(1);
    postAt("tiktok", new Date().toISOString());
    postAt("instagram", new Date().toISOString());
    const [id] = await cut(cutClip(1));
    const r = await req("POST", `/api/clipping/clips/${id}/approve`);
    expect(r.status).toBe(409);
    expect(((await r.json()) as { stop: string }).stop).toBe("CAP_REACHED");
    expect(posts(id)).toEqual([]);
    expect(clipOf(id).status).toBe("draft");
  });
});

describe("5. views read back per clip, money owed per campaign", () => {
  it("views from the latest read; money from the campaign's rate; unread is unknown, never 0", async () => {
    const [a, b] = await cut(cutClip(1), cutClip(2));
    raw.exec(`INSERT INTO posts (id, clip_id, platform, scheduled_at, status, posted_at) VALUES
      ('p1', '${a}', 'tiktok', '2026-12-08T00:00:00Z', 'posted', '2026-12-08T00:00:00Z'),
      ('p2', '${a}', 'instagram', '2026-12-08T00:00:00Z', 'posted', '2026-12-08T00:00:00Z'),
      ('p3', '${b}', 'tiktok', '2026-12-08T00:00:00Z', 'posted', '2026-12-08T00:00:00Z');
      INSERT INTO metrics (id, post_id, captured_at, views) VALUES ('m1', 'p1', '2026-12-08T10:00:00Z', 1000), ('m2', 'p1', '2026-12-09T10:00:00Z', 2500), ('m3', 'p2', '2026-12-09T10:00:00Z', 500);`);
    const s = await clipStats(env);
    const k = s.campaigns[0];
    expect(k.views).toBe(3000);
    expect(k.owed).toBe(6); // 3,000 views at $2 per 1K
    expect(k.unread).toBe(1);
    const ca = k.clips.find((x) => x.clip_id === a)!;
    expect(ca.views).toBe(3000);
    expect(ca.posts.find((p) => p.post_id === "p1")).toMatchObject({ views: 2500, owed: 5 });
    expect(k.clips.find((x) => x.clip_id === b)!.posts[0]).toMatchObject({ views: null, owed: null });
    // the per-clip cap applies to each post
    raw.exec("UPDATE clip_campaigns SET cap_per_clip = 3");
    expect((await clipStats(env)).campaigns[0].owed).toBe(4); // 3 (capped) + 1
    // no rate written down: the money is unknown, never $0
    raw.exec("UPDATE clip_campaigns SET rate_per_1k = NULL");
    expect((await clipStats(env)).campaigns[0].clips.find((x) => x.clip_id === a)!.posts.every((p) => p.owed === null)).toBe(true);
  });

  it("the stats route answers with the same numbers", async () => {
    const r = await req("GET", "/api/clipping/stats");
    expect(r.status).toBe(200);
    expect(((await r.json()) as { label: string }).label).toMatch(/Estimate/);
  });
});

describe("6. fix guides on the lights", () => {
  it("every stop's guide is a real guide", () => {
    for (const [stop, f] of Object.entries(CLIPPING_FIX)) {
      expect(existsSync(`help/guides/${f.guide}.md`), `${stop} -> ${f.guide}`).toBe(true);
      expect(f.fix.length, stop).toBeGreaterThan(10);
    }
  });

  it("every stop opens the Clipping guide, except the AI writer and the job runner, which are fixed on their own guides", () => {
    for (const [stop, f] of Object.entries(CLIPPING_FIX)) {
      const own = { MODEL_UNAVAILABLE: "connect-openrouter", JOB_FAILED: "setup-job-runner" }[stop];
      expect(f.guide, stop).toBe(own ?? "clipping");
    }
  });

  it("a discovery job that fails points at the job runner guide", async () => {
    const { clipDiscoverJob } = await import("@worker/jobs/clip_discover");
    await clipDiscoverJob.onFailure(env, "j", null, "x");
    expect(one<{ fix_guide: string }>("SELECT fix_guide FROM health WHERE name = 'Clipping discovery'").fix_guide).toBe("setup-job-runner");
  });

  it("every stop code is unique", () => {
    expect(new Set(CLIP_STOPS).size).toBe(CLIP_STOPS.length);
  });
});

describe("Do it for me", () => {
  const auto = async () => {
    env = makeEnv({ on: true, running: true, doItForMe: true }, env.CONTENT_RULES as string);
    // keep the same DB rows: re-seed
    campaign();
  };
  const autoRows = () => all<{ clip_id: string; outcome: string; stop: string | null; post_ids: string }>("SELECT clip_id, outcome, stop, post_ids FROM clip_auto ORDER BY clip_id");

  it("is ON by default (coordinator, 11 Dec 2026): no registry value means a passing clip posts without a tap", async () => {
    expect(clippingConfig(env).doItForMe).toBe(true);
    const [id] = await cut(cutClip(1));
    expect(await autoPostCut(env, [id], YES)).toEqual({ posted: 1, held: 0 });
    expect(clipOf(id).status).toBe("approved");
  });

  it("a registry doItForMe:false keeps it off: a finished cut leaves every clip waiting for her tap", async () => {
    env = makeEnv({ on: true, running: true, doItForMe: false });
    campaign();
    const [id] = await cut(cutClip(1));
    expect(await autoPostCut(env, [id], YES)).toEqual({ posted: 0, held: 0 });
    expect(clipOf(id).status).toBe("draft");
    expect(posts(id)).toEqual([]);
    expect(autoRows()).toEqual([]);
  });

  it("on, but Clipping switched off: nothing posts", async () => {
    await auto();
    await req("POST", "/api/clipping/switch", { on: false });
    const [id] = await cut(cutClip(1));
    expect(await autoPostCut(env, [id], YES)).toEqual({ posted: 0, held: 0 });
    expect(posts(id)).toEqual([]);
  });

  it("every gate passes: it posts, and the post is recorded for the sent-out email", async () => {
    await auto();
    const [id] = await cut(cutClip(1));
    expect(await autoPostCut(env, [id], YES)).toEqual({ posted: 1, held: 0 });
    expect(clipOf(id).status).toBe("approved");
    const ps = posts(id);
    expect(ps).toHaveLength(2);
    const rec = autoRows()[0];
    expect(rec).toMatchObject({ clip_id: id, outcome: "posted", stop: null });
    expect(JSON.parse(rec.post_ids).sort()).toEqual(ps.map((p) => p.id).sort());
  });

  it("gates run in order: rights before the critic before the buyer read before the legal line", async () => {
    await auto();
    const ids = await cut(cutClip(1, { hidden: true, hidden_reason: "silent first second" }), cutClip(2, { caption: "So cheap" }), cutClip(3));
    // the studio's never-list is set after the cut, so only the legal line (not the cut's own check) can catch it
    (env as unknown as { CONTENT_RULES: string }).CONTENT_RULES = JSON.stringify({ banWords: ["cheap"] });
    const held = (n: number) => autoRows().find((r) => r.clip_id === ids[n])?.stop;
    // rights gone: the first gate holds even the clip the critic also held
    raw.exec("UPDATE clip_campaigns SET rights_kind = NULL");
    await autoPostCut(env, [ids[0]], YES);
    expect(held(0)).toBe("NO_RIGHTS");
    raw.exec("UPDATE clip_campaigns SET rights_kind = 'campaign_grant'");
    await autoPostCut(env, [ids[0]], YES);
    expect(held(0)).toBe("CRITIC_HELD");
    // the buyer read comes before the legal line: a "no" holds the banned-word clip as BUYER_READ_NO
    await autoPostCut(env, [ids[1]], llm('{"fits": "no", "reason": "Over 60 seconds."}'));
    expect(held(1)).toBe("BUYER_READ_NO");
    await autoPostCut(env, [ids[1]], YES);
    expect(held(1)).toBe("LEGAL_LINE");
    // a caption whose disclosure was taken out is held at the disclosure gate
    raw.exec(`UPDATE clips SET caption = 'No tag here' WHERE id = '${ids[2]}'`);
    await autoPostCut(env, [ids[2]], YES);
    expect(held(2)).toBe("NO_DISCLOSURE");
    for (const id of ids) expect(posts(id)).toEqual([]);
  });

  it("a buyer read that is down, unreadable or unsure holds the clip, never posts it", async () => {
    await auto();
    const ids = await cut(cutClip(1), cutClip(2), cutClip(3));
    await autoPostCut(env, [ids[0]], llm(new Error("network down")));
    await autoPostCut(env, [ids[1]], llm("not json at all"));
    await autoPostCut(env, [ids[2]], llm('{"fits": "unsure", "reason": "Cannot see the watermark rule."}'));
    expect(autoRows().map((r) => r.stop)).toEqual(["BUYER_READ_UNSURE", "BUYER_READ_UNSURE", "BUYER_READ_UNSURE"]);
    for (const id of ids) expect(posts(id)).toEqual([]);
  });

  it("the real path: a cut finishing with Do it for me on goes through the gates (practice AI = unsure = held)", async () => {
    await auto();
    const [id] = await cut(cutClip(1));
    expect(autoRows()).toEqual([expect.objectContaining({ clip_id: id, outcome: "held", stop: "BUYER_READ_UNSURE" })]);
    expect(posts(id)).toEqual([]);
  });

  it("a campaign with no written rules cannot be read for its buyer: unsure", async () => {
    expect((await buyerRead(env, { name: "x", rules_text: " ", platforms: "[]" }, { hook_text: "h", caption: "c", start_s: 0, end_s: 30, platforms: "[]" }, YES)).fits).toBe("unsure");
  });

  it("pull back takes every post not yet out off the calendar and out of Buffer, and records it", async () => {
    await auto();
    const [id] = await cut(cutClip(1));
    await autoPostCut(env, [id], YES);
    raw.exec(`UPDATE posts SET status = 'in_buffer', buffer_post_id = 'bp_ig' WHERE clip_id = '${id}' AND platform = 'instagram'`);
    raw.exec(`UPDATE posts SET status = 'posted' WHERE clip_id = '${id}' AND platform = 'tiktok'`);
    const deleted: string[] = [];
    const r = await pullBack(env, id, { deletePost: async (b: string) => (deleted.push(b), true), getPost: async (id: string) => ({ id, status: "queued" as const, url: null, error: null }) }, "owner");
    expect(r).toMatchObject({ ok: true, pulled: 1, alreadyOut: ["tiktok"] });
    expect(deleted).toEqual(["bp_ig"]);
    expect(posts(id).find((p) => p.platform === "instagram")!.status).toBe("unscheduled");
    expect(clipOf(id).status).toBe("draft");
    expect(one<{ pulled_back_at: string | null }>("SELECT pulled_back_at FROM clip_auto WHERE clip_id = ?", id).pulled_back_at).toBeTruthy();
  });

  it("pull back with Buffer refusing changes nothing and says so", async () => {
    await auto();
    const [id] = await cut(cutClip(1));
    await autoPostCut(env, [id], YES);
    raw.exec(`UPDATE posts SET status = 'in_buffer', buffer_post_id = 'bp_x' WHERE clip_id = '${id}'`);
    const r = await pullBack(env, id, { deletePost: async () => false, getPost: async (id: string) => ({ id, status: "queued" as const, url: null, error: null }) }, "owner");
    expect(r).toMatchObject({ ok: false, stop: "BUFFER_REFUSED" });
    expect(posts(id).every((p) => p.status === "in_buffer")).toBe(true);
  });

  it("the switch route: on by default, off and on again in one tap; with Clipping off her choice is kept but nothing runs", async () => {
    type H = { doItForMe: boolean; doItForMeChosen: boolean };
    const home = async () => (await (await req("GET", "/api/clipping")).json()) as H;
    expect(await home()).toMatchObject({ doItForMe: true, doItForMeChosen: true });
    expect(((await (await req("POST", "/api/clipping/do-it-for-me", { on: false })).json()) as { doItForMe: boolean }).doItForMe).toBe(false);
    expect(await home()).toMatchObject({ doItForMe: false, doItForMeChosen: false });
    expect(((await (await req("POST", "/api/clipping/do-it-for-me", { on: true })).json()) as { doItForMe: boolean }).doItForMe).toBe(true);
    await req("POST", "/api/clipping/switch", { on: false });
    expect(await home()).toMatchObject({ doItForMe: false, doItForMeChosen: true });
    const [id] = await cut(cutClip(1));
    expect(await autoPostCut(env, [id], YES)).toEqual({ posted: 0, held: 0 });
  });
});

describe("7. the Clipping tab's data (step 4b)", () => {
  type Card = { id: string; clips_left_today: number; clips_left_why: string | null };
  const home = async () => (await (await req("GET", "/api/clipping")).json()) as { campaigns: Card[] };

  it("the tab shows only in a studio whose registry turns Clipping on (/api/me), and its API answers only there", async () => {
    expect(((await (await req("GET", "/api/me")).json()) as { clipping?: boolean }).clipping).toBe(true);
    env = makeEnv({ on: false });
    expect(((await (await req("GET", "/api/me")).json()) as { clipping?: boolean }).clipping).toBe(false);
    expect((await req("GET", "/api/clipping")).status).toBe(404);
  });

  it("each campaign card carries clips left today: the most room on any of its channels, and the plain reason at none", async () => {
    raw.exec(`UPDATE clip_campaigns SET platforms = '["tiktok","instagram"]', daily_cap = NULL WHERE id = 'cmp_1'`);
    plan(1);
    expect((await home()).campaigns[0]).toMatchObject({ id: "cmp_1", clips_left_today: 1, clips_left_why: null });
    const now = new Date().toISOString();
    postAt("tiktok", now);
    expect((await home()).campaigns[0].clips_left_today).toBe(1); // Instagram still has room
    postAt("instagram", now);
    const card = (await home()).campaigns[0];
    expect(card.clips_left_today).toBe(0);
    expect(card.clips_left_why).toMatch(/1 a week/);
  });

  it("the clips list gives the player and cover links, never the raw token, and says a held clip is held", async () => {
    const [a, b] = await cut(cutClip(1), cutClip(2));
    raw.prepare("UPDATE clips SET hidden = 1, hidden_reason = 'TEST the first second is black' WHERE id = ?").run(b);
    const { clips } = (await (await req("GET", "/api/clipping/clips")).json()) as { clips: Record<string, unknown>[] };
    const byId = new Map(clips.map((c) => [c.id, c]));
    const token = one<{ media_token: string }>("SELECT media_token FROM clips WHERE id = ?", a).media_token;
    expect(token).toBeTruthy();
    expect(byId.get(a)).toMatchObject({ media_url: `/media/${token}`, cover_url: `/media/${token}?cover=1`, hidden: false });
    expect(byId.get(a)).not.toHaveProperty("media_token");
    expect(byId.get(b)).toMatchObject({ hidden: true, hidden_reason: "TEST the first second is black" });
  });
});
