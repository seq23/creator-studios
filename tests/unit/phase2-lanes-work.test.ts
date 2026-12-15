// Creator Studio rebuild, phase 2 (owner, 15 Dec 2026): lanes by kind of post, the Work view, and
// partly keep. Each sits behind its own per-studio switch ("lanes", "workView", "keepPartly"), so a
// studio without the switch behaves exactly as before. Pure rules first, then the real Worker on an
// in-memory D1 and R2 (worker.fetch), the real hourly Buffer lane, the real Fill, and the real cut
// job's fake engine for trims and recuts.
import { describe, expect, it } from "vitest";
import worker from "@worker/index";
import type { Env } from "@worker/env";
import { sqliteD1 } from "./helpers/sqlite-d1";
import { memoryR2 } from "./helpers/r2-memory";
import { ownerCookie } from "./helpers/owner-session";
import { harness } from "./helpers/studio-fix-env";
import { parseUpgrades } from "@shared/upgrades";
import { applyLaneLimits, cleanAllLaneRules, cleanLaneRules, countTags, fitsLane, laneOfClipPost, laneOfPhotoPost, lanesOfClip, wordsGuideFor, wordsGuideLine, LANE_KEYS } from "@shared/lanes";
import { workFraction, workStages, type WorkInput } from "@shared/work";
import { trimTarget, TRIM_MIN_SECONDS } from "@worker/routes/clips";
import { laneLine } from "@worker/lib/wordsPass";
import { pendingTrim, cutJob } from "@worker/jobs/cut";
import { bufferSync } from "@worker/crons/buffer-sync";
import { resetFakeBuffer } from "@worker/services/buffer";
import { saveConnection } from "@worker/lib/connections";
import { setSetting } from "@worker/lib/db";
import { planAhead } from "@worker/routes/posts";
import { signSession } from "@worker/lib/crypto";

const only = (...keys: string[]) => JSON.stringify(Object.fromEntries(keys.map((k) => [k, true])));

// ---------------------------------------------------------------- pure rules

describe("lanes (pure)", () => {
  it("each post lands in one lane: campaign clips are Clipping, a full video is long-form, photos by kind", () => {
    expect(laneOfClipPost({ platform: "youtube", full_video: 1 })).toBe("youtube_long");
    expect(laneOfClipPost({ platform: "youtube", full_video: 0 })).toBe("youtube_shorts");
    expect(laneOfClipPost({ platform: "instagram" })).toBe("instagram_reels");
    expect(laneOfClipPost({ platform: "tiktok" })).toBe("tiktok");
    expect(laneOfClipPost({ platform: "tiktok", campaign_id: "cmp_1" })).toBe("clipping");
    expect(laneOfPhotoPost({ platform: "instagram", item_kind: "carousel" })).toBe("instagram_posts");
    expect(laneOfPhotoPost({ platform: "instagram", item_kind: "reel" })).toBe("instagram_reels");
    expect(laneOfPhotoPost({ platform: "facebook", item_kind: "carousel" })).toBeNull();
    expect(lanesOfClip({ platforms: ["youtube", "instagram", "tiktok", "instagram"] })).toEqual(["youtube_shorts", "instagram_reels", "tiktok"]);
  });

  it("rules are held to each platform's limits; missing lanes get their defaults", () => {
    expect(cleanLaneRules("instagram_reels", { max_seconds: 999, caption_max: 99999, hashtag_max: 80, hook_style: "nope", auto: "yes" })).toEqual({ auto: true, max_seconds: 180, hook_style: "any", caption_max: 2200, hashtag_max: 30 });
    expect(cleanLaneRules("youtube_long", { max_seconds: null }).max_seconds).toBeNull();
    // A short-form lane can't be set to "no limit": it falls back to its own limit.
    expect(cleanLaneRules("tiktok", { max_seconds: null }).max_seconds).toBe(600);
    expect(cleanLaneRules("tiktok", { max_seconds: 2, caption_max: 1 })).toMatchObject({ max_seconds: 5, caption_max: 40 });
    const all = cleanAllLaneRules({ tiktok: { auto: false } });
    expect(Object.keys(all)).toEqual([...LANE_KEYS]);
    expect(all.tiktok.auto).toBe(false);
    expect(all.instagram_reels.auto).toBe(true);
  });

  it("extra hashtags come off the tag line first; a caption over the lane's length holds the post", () => {
    const r = applyLaneLimits({ caption: "Sarah's 40th #porch", hashtags: "#a1 #b2 #c3" }, cleanLaneRules("tiktok", { hashtag_max: 2 }), "TikTok");
    expect(r).toMatchObject({ caption: "Sarah's 40th #porch", hashtags: "#a1", changed: true, hold: null });
    expect(countTags(r.caption, r.hashtags)).toBe(2);
    expect(r.fixes[0]).toMatch(/kept 2 hashtags \(TikTok rule\)/);
    const long = applyLaneLimits({ caption: "x".repeat(60), hashtags: "" }, cleanLaneRules("tiktok", { caption_max: 40 }), "TikTok");
    expect(long.hold).toMatch(/60 characters and TikTok allows 40/);
    const fine = applyLaneLimits({ caption: "Short", hashtags: "#a1" }, cleanLaneRules("tiktok", {}), "TikTok");
    expect(fine).toMatchObject({ changed: false, hold: null });
  });

  it("a clip fits a lane by length; the words writer gets the strictest of its lanes' wishes", () => {
    const r = cleanLaneRules("youtube_shorts", { max_seconds: 30 });
    expect(fitsLane(30, r)).toBe(true);
    expect(fitsLane(31, r)).toBe(false);
    expect(fitsLane(4000, cleanLaneRules("youtube_long", {}))).toBe(true);
    const all = cleanAllLaneRules({ instagram_reels: { hook_style: "question", caption_max: 300, hashtag_max: 5 }, tiktok: { caption_max: 150, hashtag_max: 3 } });
    const g = wordsGuideFor(["instagram_reels", "tiktok"], all);
    expect(g).toEqual({ hook_style: "question", caption_max: 150, hashtag_max: 3 });
    const line = wordsGuideLine(g);
    expect(line).toMatch(/question/);
    expect(line).toMatch(/150/);
    expect(wordsGuideLine(wordsGuideFor(["tiktok"], cleanAllLaneRules({})))).toBe("");
    expect(laneLine({ platforms: JSON.stringify(["tiktok"]), full_video: 0, campaign_id: null }, all)).toMatch(/150/);
    expect(laneLine({ platforms: JSON.stringify(["tiktok"]), full_video: 0, campaign_id: null }, null)).toBe("");
  });
});

describe("the Work view's stages (pure)", () => {
  const base: WorkInput = { status: "cutting", error_summary: null, files: 3, files_uploaded: 3, progress: null, clips_made: 0, words_pending: 0, under_bar: 0, held_by_check: 0 };

  it("upload, transcript, moments, cutting, captions, checks, each with a meter that moves", () => {
    const s = workStages({ ...base, progress: { step: "Finding the best moments", done: 2, total: 4 } });
    expect(s.map((x) => x.key)).toEqual(["upload", "transcript", "moments", "cutting", "captions", "checks"]);
    expect(s.map((x) => x.state)).toEqual(["done", "done", "working", "waiting", "waiting", "waiting"]);
    expect(s[2].fraction).toBe(0.5);
    expect(s[2].note).toBe("Finding the best moments: 2 of 4");
    const up = workStages({ ...base, status: "uploading", files_uploaded: 1 });
    expect(up[0]).toMatchObject({ state: "working", note: "1 of 3 files saved" });
  });

  it("after the cut: captions wait for the words pass; checks name what fell under the bar and what was held", () => {
    const writing = workStages({ ...base, status: "ready", clips_made: 6, words_pending: 3 });
    expect(writing[4]).toMatchObject({ state: "working", fraction: 0.5 });
    expect(writing[5].state).toBe("waiting");
    const done = workStages({ ...base, status: "ready", clips_made: 6, under_bar: 2, held_by_check: 1 });
    expect(done.every((x) => x.state === "done")).toBe(true);
    expect(done[5].note).toMatch(/2 clips under your bar/);
    expect(done[5].note).toMatch(/1 post held by the posting check/);
    expect(workFraction(done)).toBe(1);
  });

  it("a failed cut says which step stopped, with the upload's own error line", () => {
    const s = workStages({ ...base, status: "failed", error_summary: "We couldn't read one video.", progress: { step: "Cutting clips", done: 1, total: 6 } });
    expect(s.find((x) => x.key === "cutting")).toMatchObject({ state: "failed", note: "We couldn't read one video." });
    expect(s.find((x) => x.key === "moments")!.state).toBe("done");
  });
});

describe("partly keep: trims (pure)", () => {
  const clip = { start_s: 10, end_s: 30, parts: null };
  it("takes seconds off the start or end of a single stretch", () => {
    expect(trimTarget(clip, 2, 3)).toEqual({ ok: true, start_s: 12, end_s: 27 });
    expect(trimTarget(clip, 0, 5)).toEqual({ ok: true, start_s: 10, end_s: 25 });
  });
  it("refuses nothing, negatives, too short, and clips that join more than one moment", () => {
    expect(trimTarget(clip, 0, 0)).toMatchObject({ ok: false });
    expect(trimTarget(clip, -1, 2)).toMatchObject({ ok: false });
    expect(trimTarget(clip, 10, 8)).toMatchObject({ ok: false, error: expect.stringMatching(String(TRIM_MIN_SECONDS)) });
    expect(trimTarget({ ...clip, parts: JSON.stringify([[10, 15], [40, 45]]) }, 1, 1)).toMatchObject({ ok: false, error: expect.stringMatching(/more than one moment/) });
    expect(pendingTrim(JSON.stringify([12, 27]))).toEqual([12, 27]);
    expect(pendingTrim("nonsense")).toBeNull();
    expect(pendingTrim(null)).toBeNull();
  });
});

// ---------------------------------------------------------------- the real Worker

const BASE = "https://studio.example";
const ctx = { waitUntil() {}, passThroughOnException() {} } as unknown as ExecutionContext;
let env: Env;
let raw: ReturnType<typeof sqliteD1>["raw"];

function makeEnv(upgrades: string | undefined): Env {
  const d = sqliteD1();
  raw = d.raw;
  return {
    DB: d.DB,
    FILES: memoryR2().FILES,
    ASSETS: { fetch: async () => new Response("") },
    APP_NAME: "Demo Studio",
    OWNER_EMAIL: "owner@studio.example",
    STUDIO_SLUG: "demo",
    FAKE_SERVICES: "1",
    PUBLIC_BASE_URL: BASE,
    AUDIENCE_TIMEZONE: "America/Chicago",
    SESSION_SECRET: "s",
    SECRETS_KEY: "YcLVEjArFviauClfN6thsYumeyr3wqfUT9D2VnMNTm0=",
    JOB_SHARED_SECRET: "j",
    UPGRADES: upgrades,
  } as unknown as Env;
}

async function callAs<T = Record<string, any>>(e: Env, method: string, p: string, body?: unknown, cookie?: string): Promise<{ status: number; json: T }> {
  const r = await worker.fetch(new Request(`${BASE}${p}`, { method, headers: { cookie: cookie ?? (await ownerCookie(e)), "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) }), e, ctx);
  return { status: r.status, json: (await r.json().catch(() => ({}))) as T };
}
const call = <T = Record<string, any>>(method: string, p: string, body?: unknown) => callAs<T>(env, method, p, body);

/** Approved clips with their files in storage. */
async function seedClips(n: number, opts: (i: number) => { caption?: string; hashtags?: string; seconds?: number; platforms?: string[] } = () => ({})) {
  raw.exec("INSERT OR IGNORE INTO dumps (id, door, notes, status) VALUES ('dmp_t', 'new', '', 'reviewed')");
  for (let i = 0; i < n; i++) {
    const o = opts(i);
    raw.exec(`INSERT INTO assets (id, dump_id, file_name, mime_type, r2_key, upload_status) VALUES ('ast_${i}', 'dmp_t', 'a${i}.mp4', 'video/mp4', 'raw/dmp_t/ast_${i}', 'uploaded')`);
    raw.prepare(`INSERT INTO clips (id, asset_id, dump_id, start_s, end_s, recipe, hook_text, caption, hashtags, score, r2_key, cover_r2_key, media_token, status, platforms) VALUES (?, ?, 'dmp_t', 0, ?, 'hook_first', ?, ?, ?, ?, ?, ?, ?, 'approved', ?)`).run(
      `clp_${i}`, `ast_${i}`, o.seconds ?? 20, `Hook ${i} ${"abcdefghij"[i % 10]}${i}`, o.caption ?? `Sarah's party number ${i}, porch ready`, o.hashtags ?? "#porchparty", 90 - i, `clips/dmp_t/clp_${i}.mp4`, `clips/dmp_t/clp_${i}.jpg`, `tok${i}`.padEnd(40, "x"), JSON.stringify(o.platforms ?? ["instagram", "tiktok", "youtube"]),
    );
    await env.FILES.put(`raw/dmp_t/ast_${i}`, new Uint8Array([1]));
    await env.FILES.put(`clips/dmp_t/clp_${i}.mp4`, new Uint8Array([2]));
    await env.FILES.put(`clips/dmp_t/clp_${i}.jpg`, new Uint8Array([3]));
  }
}
const posts = () => raw.prepare("SELECT id, clip_id, platform, status, error FROM posts ORDER BY scheduled_at, id").all() as { id: string; clip_id: string; platform: string; status: string; error: string | null }[];
const events = (kind: string) => (raw.prepare("SELECT COUNT(*) AS n FROM events WHERE kind = ?").get(kind) as { n: number }).n;
const soon = () => new Date(Date.now() + 3 * 3600_000).toISOString();

describe("Lanes screen and rules (switch lanes)", () => {
  it("a studio without the switch has no Lanes: 404, and Me says so", async () => {
    env = makeEnv(undefined);
    expect((await call("GET", "/api/lanes")).status).toBe(404);
    expect((await call("PATCH", "/api/lanes/tiktok", { auto: false })).status).toBe(404);
    const me = await call<{ lanes?: boolean; workView?: boolean }>("GET", "/api/me");
    expect(me.json.lanes).toBe(false);
    expect(me.json.workView).toBe(false);
  });

  it("lists every lane with its rules and counts; Change rules saves cleaned values and never overwrites other lanes", async () => {
    env = makeEnv(only("lanes"));
    expect((await call<{ lanes?: boolean }>("GET", "/api/me")).json.lanes).toBe(true);
    await seedClips(1);
    raw.exec(`INSERT INTO posts (id, clip_id, platform, scheduled_at) VALUES ('pst_1', 'clp_0', 'tiktok', '${soon()}')`);
    const list = await call<{ lanes: { key: string; queued: number; rules: { auto: boolean } }[] }>("GET", "/api/lanes");
    expect(list.status).toBe(200);
    expect(list.json.lanes.map((l) => l.key)).toEqual([...LANE_KEYS]);
    expect(list.json.lanes.find((l) => l.key === "tiktok")!.queued).toBe(1);

    const first = await call<{ rules: { hashtag_max: number; caption_max: number } }>("PATCH", "/api/lanes/tiktok", { hashtag_max: 99, caption_max: 300 });
    expect(first.status).toBe(200);
    expect(first.json.rules).toMatchObject({ hashtag_max: 30, caption_max: 300 });
    await call("PATCH", "/api/lanes/instagram_reels", { auto: false });
    const again = await call<{ lanes: { key: string; rules: { auto: boolean; caption_max: number } }[] }>("GET", "/api/lanes");
    expect(again.json.lanes.find((l) => l.key === "tiktok")!.rules.caption_max).toBe(300);
    expect(again.json.lanes.find((l) => l.key === "instagram_reels")!.rules.auto).toBe(false);
    expect(events("lane.rules_changed")).toBe(2);

    expect((await call("PATCH", "/api/lanes/nope", { auto: false })).status).toBe(404);
    expect((await call("PATCH", "/api/lanes/tiktok", { max_seconds: null })).status).toBe(422);
    expect((await call("PATCH", "/api/lanes/clipping", { auto: false })).status).toBe(422);
  });

  it("only the owner changes a lane's rules", async () => {
    env = makeEnv(only("lanes"));
    raw.exec("INSERT INTO users (id, email, role) VALUES ('usr_help', 'helper@studio.example', 'helper')");
    raw.prepare("INSERT INTO sessions (id, user_id, expires_at, last_seen_at) VALUES ('ses_help', 'usr_help', ?, ?)").run(new Date(Date.now() + 86_400_000).toISOString(), new Date().toISOString());
    const cookie = `ss_session=${await signSession(env.SESSION_SECRET, "ses_help")}`;
    expect((await callAs(env, "GET", "/api/lanes", undefined, cookie)).status).toBe(200);
    expect((await callAs(env, "PATCH", "/api/lanes/tiktok", { auto: false }, cookie)).status).toBe(403);
  });
});

describe("lane limits right before Buffer, and Fill by lane", () => {
  it("extra hashtags come off only the words sent with that post; a caption too long for the lane is held", async () => {
    env = makeEnv(only("lanes"));
    resetFakeBuffer();
    await saveConnection(env, "buffer", "good-key-000000", "ok", {});
    await setSetting(env.DB, "lane_rules", { tiktok: { hashtag_max: 1 }, instagram_reels: { caption_max: 40 } });
    await seedClips(1, () => ({ caption: "Sarah's 40th on the porch, balloons and all, a long lovely afternoon.", hashtags: "#porchparty #memphisevents #balloons" }));
    raw.exec(`INSERT INTO posts (id, clip_id, platform, scheduled_at) VALUES ('pst_tt', 'clp_0', 'tiktok', '${soon()}'), ('pst_ig', 'clp_0', 'instagram', '${soon()}')`);
    await bufferSync(env, { force: true });
    const all = posts();
    expect(all.find((p) => p.id === "pst_tt")!.status).toBe("in_buffer");
    const ig = all.find((p) => p.id === "pst_ig")!;
    expect(ig.status).toBe("unscheduled");
    expect(ig.error).toMatch(/^HELD_BY_CHECK: .*Instagram Reels allows 40/);
    // The clip's own words are untouched: the trim was only for the TikTok post.
    expect((raw.prepare("SELECT hashtags FROM clips WHERE id = 'clp_0'").get() as { hashtags: string }).hashtags).toBe("#porchparty #memphisevents #balloons");
    expect(events("post.held_by_check")).toBeGreaterThanOrEqual(1);
  });

  it("without the switch the same post goes out whole (as before)", async () => {
    env = makeEnv(undefined);
    resetFakeBuffer();
    await saveConnection(env, "buffer", "good-key-000000", "ok", {});
    await setSetting(env.DB, "lane_rules", { instagram_reels: { caption_max: 40 } });
    await seedClips(1, () => ({ caption: "Sarah's 40th on the porch, balloons and all, a long lovely afternoon." }));
    raw.exec(`INSERT INTO posts (id, clip_id, platform, scheduled_at) VALUES ('pst_ig', 'clp_0', 'instagram', '${soon()}')`);
    await bufferSync(env, { force: true });
    expect(posts()[0].status).toBe("in_buffer");
  });

  it("the hourly fill skips a lane set to wait and clips too long for a lane; her own Fill still fills the waiting lane", async () => {
    env = makeEnv(only("lanes"));
    await setSetting(env.DB, "lane_rules", { tiktok: { auto: false }, youtube_shorts: { max_seconds: 30 } });
    await seedClips(2, (i) => ({ seconds: i === 0 ? 20 : 45 }));
    await planAhead(env, { respectHeld: true });
    let all = posts();
    expect(all.some((p) => p.platform === "tiktok")).toBe(false);
    expect(all.some((p) => p.clip_id === "clp_1" && p.platform === "youtube")).toBe(false);
    expect(all.some((p) => p.clip_id === "clp_0" && p.platform === "youtube")).toBe(true);
    await planAhead(env, { respectHeld: false });
    all = posts();
    expect(all.some((p) => p.platform === "tiktok")).toBe(true);
    expect(all.some((p) => p.clip_id === "clp_1" && p.platform === "youtube")).toBe(false);
  });

  it("the posts list names each post's lane", async () => {
    env = makeEnv(only("lanes"));
    await seedClips(1);
    raw.exec(`INSERT INTO posts (id, clip_id, platform, scheduled_at) VALUES ('pst_tt', 'clp_0', 'tiktok', '${soon()}')`);
    const r = await call<Record<string, unknown>>("GET", "/api/posts/upcoming");
    expect(r.status).toBe(200);
    const items = JSON.stringify(r.json).match(/"lane":"[a-z_]+"/g) ?? [];
    expect(items.length).toBeGreaterThan(0);
    expect(items[0]).toBe('"lane":"tiktok"');
  });
});

// ---------------------------------------------------------------- Work view and partly keep (cut job)

async function cutStudio(upgrades: string | undefined) {
  const h = await harness({ UPGRADES: upgrades, ASSETS: { fetch: async () => new Response("") } } as unknown as Partial<Env>);
  await h.dumpWith("dmp_w", [{ id: "ast_w", name: "party.mp4", mime: "video/mp4" }]);
  await h.cut("dmp_w", undefined, 4);
  return h;
}
const req = async <T = Record<string, any>>(h: Awaited<ReturnType<typeof harness>>, method: string, p: string, body?: unknown) => callAs<T>(h.env, method, p, body);

describe("the Work view (switch workView)", () => {
  it("is 404 without the switch", async () => {
    const h = await cutStudio(undefined);
    expect((await req(h, "GET", "/api/work")).status).toBe(404);
  });

  it("lists uploads with their stage meters; one upload shows every clip with its source, reasons, and what fell under the bar", async () => {
    const h = await cutStudio(only("workView"));
    const list = await req<{ dumps: { id: string; stages: { key: string; state: string }[]; fraction: number }[] }>(h, "GET", "/api/work");
    expect(list.status).toBe(200);
    const d = list.json.dumps.find((x) => x.id === "dmp_w")!;
    expect(d.stages.map((s) => s.key)).toEqual(["upload", "transcript", "moments", "cutting", "captions", "checks"]);
    expect(d.stages.slice(0, 4).every((s) => s.state === "done")).toBe(true);
    h.db.raw.exec("UPDATE clips SET hidden = 1, hidden_reason = 'it scored 40, under this studio''s bar of 70' WHERE id = (SELECT id FROM clips WHERE dump_id = 'dmp_w' ORDER BY id LIMIT 1)");
    const one = await req<{ dump: { id: string }; clips: { id: string; file_name: string; source: { start_s: number }[]; score_reasons: string[] }[]; passed_over: { reason: string; under_bar: boolean }[]; decided_by: { engine: Record<string, string> } }>(h, "GET", "/api/work/dmp_w");
    expect(one.status).toBe(200);
    expect(one.json.clips.length).toBeGreaterThan(0);
    expect(one.json.clips[0].file_name).toBe("party.mp4");
    expect(one.json.clips[0].source.length).toBeGreaterThan(0);
    expect(one.json.clips[0].score_reasons.length).toBeGreaterThan(0);
    expect(one.json.passed_over).toHaveLength(1);
    expect(one.json.passed_over[0]).toMatchObject({ under_bar: true, reason: expect.stringMatching(/bar of 70/) });
    expect((await req(h, "GET", "/api/work/dmp_nope")).status).toBe(404);
  });
});

describe("partly keep (switch keepPartly)", () => {
  const firstClip = (h: Awaited<ReturnType<typeof harness>>) => h.one<{ id: string; start_s: number; end_s: number; caption: string; status: string; number: number | null }>("SELECT id, start_s, end_s, caption, status, number FROM clips WHERE dump_id = 'dmp_w' AND parts IS NULL OR (dump_id = 'dmp_w' AND json_array_length(parts) <= 1) ORDER BY id LIMIT 1");
  const cutJobs = (h: Awaited<ReturnType<typeof harness>>, like: string) => h.all<{ id: string; ref_id: string }>("SELECT id, ref_id FROM jobs WHERE type = 'cut' AND ref_id LIKE ? ORDER BY rowid", like);

  it("is refused without the switch", async () => {
    const h = await cutStudio(undefined);
    const c = firstClip(h);
    expect((await req(h, "POST", `/api/clips/${c.id}/partly`, { mode: "trim", cut_start_s: 1, cut_end_s: 1 })).status).toBe(422);
  });

  it("trim: same look and words, new start and end once the new file lands", async () => {
    const h = await cutStudio(only("keepPartly"));
    h.db.raw.exec("UPDATE clips SET look = 'clean' WHERE dump_id = 'dmp_w'");
    const c = firstClip(h);
    expect((await req(h, "POST", `/api/clips/${c.id}/partly`, { mode: "bogus" })).status).toBe(400);
    const r = await req(h, "POST", `/api/clips/${c.id}/partly`, { mode: "trim", cut_start_s: 1, cut_end_s: 2 });
    expect(r.status).toBe(200);
    const pending = h.one<{ pending_trim: string; pending_look: string }>("SELECT pending_trim, pending_look FROM clips WHERE id = ?", c.id);
    expect(JSON.parse(pending.pending_trim)).toEqual([c.start_s + 1, c.end_s - 2]);
    expect(pending.pending_look).toBe("clean");
    const [job] = cutJobs(h, `dmp_w/${c.id}`);
    expect(job).toBeTruthy();
    const spec = (await cutJob.buildSpec(h.env, job.id, job.ref_id)) as { parts?: unknown; stretches?: unknown };
    expect(JSON.stringify(spec)).toContain(String(c.start_s + 1));
    await cutJob.applyResult(h.env, job.id, job.ref_id, await cutJob.fakeRun!(h.env, job.id, job.ref_id, {}));
    const after = h.one<{ start_s: number; end_s: number; pending_trim: string | null; caption: string }>("SELECT start_s, end_s, pending_trim, caption FROM clips WHERE id = ?", c.id);
    expect(after).toEqual({ start_s: c.start_s + 1, end_s: c.end_s - 2, pending_trim: null, caption: c.caption });
    expect(h.one<{ n: number }>("SELECT COUNT(*) AS n FROM events WHERE kind = 'clip.trimmed'").n).toBe(1);
    // Too short is refused with the reason.
    const tiny = await req<{ error: string }>(h, "POST", `/api/clips/${c.id}/partly`, { mode: "trim", cut_start_s: 0, cut_end_s: 9999 });
    expect(tiny.status).toBe(422);
  });

  it("recut, keep caption: a new cut lands and her caption stays", async () => {
    const h = await cutStudio(only("keepPartly"));
    const c = firstClip(h);
    h.db.raw.prepare("UPDATE clips SET caption = 'Her own caption, word for word.' WHERE id = ?").run(c.id);
    const r = await req(h, "POST", `/api/clips/${c.id}/partly`, { mode: "recut_keep_words" });
    expect(r.status).toBe(200);
    const [job] = cutJobs(h, `dmp_w/${c.id}/again`);
    await cutJob.applyResult(h.env, job.id, job.ref_id, await cutJob.fakeRun!(h.env, job.id, job.ref_id, {}));
    const after = h.one<{ caption: string; keep_words_on_again: number; start_s: number }>("SELECT caption, keep_words_on_again, start_s FROM clips WHERE id = ?", c.id);
    expect(after.caption).toBe("Her own caption, word for word.");
    expect(after.keep_words_on_again).toBe(0);
  });

  it("new words keeps the cut for a clip in New; an approved clip is refused with the way forward", async () => {
    const h = await cutStudio(only("keepPartly"));
    h.db.raw.exec("UPDATE dumps SET status = 'ready' WHERE id = 'dmp_w'; UPDATE clips SET words_pending = 0, look = NULL WHERE dump_id = 'dmp_w'");
    const [a, b] = h.all<{ id: string; start_s: number }>("SELECT id, start_s FROM clips WHERE dump_id = 'dmp_w' AND number IS NOT NULL AND status = 'draft' ORDER BY id LIMIT 2");
    const r = await req(h, "POST", `/api/clips/${a.id}/partly`, { mode: "redo_words" });
    expect(r.status).toBe(200);
    // Same cut; its words were cleared for the words pass (which may already have written new ones).
    expect(h.one<{ start_s: number }>("SELECT start_s FROM clips WHERE id = ?", a.id).start_s).toBe(a.start_s);
    expect(h.one<{ n: number }>("SELECT COUNT(*) AS n FROM events WHERE kind = 'dump.rewrite_words' AND ref_id = 'dmp_w'").n).toBe(1);
    h.db.raw.prepare("UPDATE clips SET status = 'approved' WHERE id = ?").run(b.id);
    const no = await req<{ error: string }>(h, "POST", `/api/clips/${b.id}/partly`, { mode: "redo_words" });
    expect(no.status).toBe(409);
    expect(no.json.error).toMatch(/Move it back to New/);
  });

  it("works in bulk on ticked clips, and bulk partly is refused without the switch", async () => {
    const h = await cutStudio(only("keepPartly"));
    h.db.raw.exec("UPDATE dumps SET status = 'ready' WHERE id = 'dmp_w'; UPDATE clips SET words_pending = 0, look = NULL WHERE dump_id = 'dmp_w'");
    const ids = h.all<{ id: string }>("SELECT id FROM clips WHERE dump_id = 'dmp_w' AND number IS NOT NULL AND status = 'draft' ORDER BY id LIMIT 2").map((r) => r.id);
    const r = await req<{ done: number; skipped: number; rewriting: number }>(h, "POST", "/api/clips/bulk", { action: "redo_words", ids });
    expect(r.status).toBe(200);
    expect(r.json).toMatchObject({ done: 2, skipped: 0, rewriting: 2 });
    const off = await cutStudio(undefined);
    const offIds = off.all<{ id: string }>("SELECT id FROM clips WHERE dump_id = 'dmp_w' LIMIT 1").map((x) => x.id);
    expect((await req(off, "POST", "/api/clips/bulk", { action: "redo_words", ids: offIds })).status).toBeGreaterThanOrEqual(400);
  });
});

describe("the switches are separate", () => {
  it("each phase 2 switch turns on alone", () => {
    expect(parseUpgrades(only("lanes"))).toMatchObject({ lanes: true, workView: false, keepPartly: false });
    expect(parseUpgrades(only("workView", "keepPartly"))).toMatchObject({ lanes: false, workView: true, keepPartly: true });
  });
});
