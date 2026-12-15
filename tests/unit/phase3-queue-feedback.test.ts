// Creator Studio rebuild, phase 3 (owner, 15 Dec 2026): the Calendar as a queue (Redo now keeps the
// slot; drag to move or take off), thumbs while clips are made, and Brand examples. Each sits behind
// its own per-studio switch ("calendarQueue", "liveFeedback", "brandExamples"), so a studio without
// the switch behaves exactly as before. Pure rules first, then the real Worker on an in-memory D1
// and R2 (worker.fetch), the real hourly Buffer lane, the real words pass and the real cut job's
// fake engine.
import { describe, expect, it, vi } from "vitest";
import worker from "@worker/index";
import type { Env } from "@worker/env";
import { sqliteD1 } from "./helpers/sqlite-d1";
import { memoryR2 } from "./helpers/r2-memory";
import { ownerCookie } from "./helpers/owner-session";
import { harness } from "./helpers/studio-fix-env";
import { parseUpgrades } from "@shared/upgrades";
import { AI_NOTE, DIVIDER, swapCaptionTags } from "@shared/clipWords";
import { cleanRedoParts, keptWords, redoHolding, REDO_HOLD_MS } from "@shared/redoNow";
import { brandExamplesLine, cleanBrandExamples, cleanExampleUrl, MAX_BRAND_EXAMPLES } from "@shared/brandExamples";
import { cleanReason, cleanThumb, feedbackLine, MAX_REASON_CHARS } from "@shared/feedback";
import { releaseRedoHolds } from "@worker/lib/redoNow";
import { steeringLines, steeringProfile } from "@worker/lib/steering";
import { cutJob } from "@worker/jobs/cut";
import { bufferSync } from "@worker/crons/buffer-sync";
import { resetFakeBuffer } from "@worker/services/buffer";
import { saveConnection } from "@worker/lib/connections";
import { setSetting } from "@worker/lib/db";
import { signSession } from "@worker/lib/crypto";

const only = (...keys: string[]) => JSON.stringify(Object.fromEntries(keys.map((k) => [k, true])));

// ---------------------------------------------------------------- pure rules

describe("Redo now (pure)", () => {
  it("keeps the known parts, each once, in a fixed order", () => {
    expect(cleanRedoParts(["voice", "cut", "nope", "cut", 4])).toEqual(["cut", "voice"]);
    expect(cleanRedoParts("cut")).toEqual([]);
    expect(cleanRedoParts(undefined)).toEqual([]);
  });

  it("without a new cut the hook, on-screen lines and voice script stay; the caption and hashtags stay unless asked", () => {
    expect(keptWords(["hashtags"])).toEqual(["hook", "beats", "voice", "caption"]);
    expect(keptWords(["caption", "hashtags"])).toEqual(["hook", "beats", "voice"]);
    expect(keptWords(["cut"])).toEqual(["caption", "hashtags"]);
    expect(keptWords(["cut", "caption"])).toEqual(["hashtags"]);
    expect(keptWords(["voice"])).toEqual(["hook", "beats", "voice", "caption", "hashtags"]);
  });

  it("a hold lasts a day at most", () => {
    const now = Date.now();
    expect(redoHolding(JSON.stringify({ parts: ["cut"], at: new Date(now - 3600_000).toISOString() }), now)).toBe(true);
    expect(redoHolding(JSON.stringify({ parts: ["cut"], at: new Date(now - REDO_HOLD_MS - 1).toISOString() }), now)).toBe(false);
    expect(redoHolding("not json", now)).toBe(false);
    expect(redoHolding(null, now)).toBe(false);
  });
});

describe("swapCaptionTags (pure)", () => {
  const N = "\n\n";
  it("swaps the old tag block for the new tags and keeps every other word", () => {
    expect(swapCaptionTags(`Body line.${N}Call to action.${N}#a #b`, "#a #b", "#c #d")).toBe(`Body line.${N}Call to action.${N}#c #d`);
  });
  it("finds a tags-only block even when it differs from the stored tags", () => {
    expect(swapCaptionTags(`Body.${N}#x  #y`, "#a", "#c")).toBe(`Body.${N}#c`);
  });
  it("puts new tags before the AI note, or at the end, when the caption has none", () => {
    expect(swapCaptionTags(`Body.${N}${DIVIDER}\n${AI_NOTE}`, "", "#c")).toBe(`Body.${N}#c${N}${DIVIDER}\n${AI_NOTE}`);
    expect(swapCaptionTags("Body.", "", "#c")).toBe(`Body.${N}#c`);
  });
  it("no new tags: the old block goes, and a caption without tags stays as it is", () => {
    expect(swapCaptionTags(`Body.${N}#a`, "#a", "")).toBe("Body.");
    expect(swapCaptionTags("Body.", "", "")).toBe("Body.");
  });
  it("a body line that only mentions a tag is not the tag block", () => {
    expect(swapCaptionTags(`Loved #this party.${N}#a`, "#a", "#c")).toBe(`Loved #this party.${N}#c`);
  });
});

describe("Brand examples (pure)", () => {
  it("takes real web links only, as https, with no login or page anchor", () => {
    expect(cleanExampleUrl("instagram.com/reel/abc#x")).toBe("https://instagram.com/reel/abc");
    expect(cleanExampleUrl("http://www.tiktok.com/@a/video/1")).toBe("https://www.tiktok.com/@a/video/1");
    expect(cleanExampleUrl("not a link")).toBeNull();
    expect(cleanExampleUrl("https://user:pw@example.com/v")).toBeNull();
    expect(cleanExampleUrl("javascript:alert(1)")).toBeNull();
    expect(cleanExampleUrl("")).toBeNull();
  });

  it("keeps each link once, quietly; counts lines that are not links; never more than the limit", () => {
    const r = cleanBrandExamples([
      { url: "youtube.com/watch?v=1", likes: "  fast   cuts " },
      { url: "https://youtube.com/watch?v=1", likes: "again" },
      { url: "nope", likes: "x" },
      { url: "", likes: "" },
    ]);
    expect(r.examples).toEqual([{ url: "https://youtube.com/watch?v=1", likes: "fast cuts" }]);
    expect(r.dropped).toBe(1);
    const many = cleanBrandExamples(Array.from({ length: MAX_BRAND_EXAMPLES + 2 }, (_, i) => ({ url: `example.com/${i}`, likes: "" })));
    expect(many.examples).toHaveLength(MAX_BRAND_EXAMPLES);
    expect(many.dropped).toBe(2);
    expect(cleanBrandExamples("nope")).toEqual({ examples: [], dropped: 0 });
  });

  it("one prompt line names what she likes and where", () => {
    const line = brandExamplesLine([{ url: "https://a.com/1", likes: "warm light" }, { url: "https://b.com/2", likes: "" }]);
    expect(line).toMatch(/warm light \(https:\/\/a\.com\/1\)/);
    expect(line).toMatch(/Other videos she likes: https:\/\/b\.com\/2/);
    expect(brandExamplesLine([])).toBe("");
  });
});

describe("thumbs while making (pure)", () => {
  it("reads up and down; trims the reason", () => {
    expect(cleanThumb(1)).toBe(1);
    expect(cleanThumb("down")).toBe(-1);
    expect(cleanThumb(0)).toBeNull();
    expect(cleanThumb("maybe")).toBeNull();
    expect(cleanReason("  too   slow  ")).toBe("too slow");
    expect(cleanReason("x".repeat(500))).toHaveLength(MAX_REASON_CHARS);
  });

  it("one line with the counts and her reasons, more and less", () => {
    const line = feedbackLine([
      { thumb: 1, reason: "big reveal at the start" },
      { thumb: -1, reason: "too much talking" },
      { thumb: 1, reason: "" },
    ]);
    expect(line).toMatch(/2 thumbs up/);
    expect(line).toMatch(/1 thumbs? down/);
    expect(line).toMatch(/More like this: .*big reveal/);
    expect(line).toMatch(/Less like this: .*too much talking/);
    expect(feedbackLine([])).toBe("");
  });

  it("each phase 3 switch turns on alone", () => {
    expect(parseUpgrades(only("calendarQueue"))).toMatchObject({ calendarQueue: true, liveFeedback: false, brandExamples: false });
    expect(parseUpgrades(only("liveFeedback", "brandExamples"))).toMatchObject({ calendarQueue: false, liveFeedback: true, brandExamples: true });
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

async function helperCookie(e: Env, db: typeof raw) {
  db.exec("INSERT INTO users (id, email, role) VALUES ('usr_help', 'helper@studio.example', 'helper')");
  db.prepare("INSERT INTO sessions (id, user_id, expires_at, last_seen_at) VALUES ('ses_help', 'usr_help', ?, ?)").run(new Date(Date.now() + 86_400_000).toISOString(), new Date().toISOString());
  return `ss_session=${await signSession(e.SESSION_SECRET, "ses_help")}`;
}

/** One approved clip with its files in storage and a post three hours out. */
async function seedPost(platform = "tiktok") {
  raw.exec("INSERT OR IGNORE INTO dumps (id, door, notes, status) VALUES ('dmp_t', 'new', '', 'reviewed')");
  raw.exec("INSERT INTO assets (id, dump_id, file_name, mime_type, r2_key, upload_status) VALUES ('ast_0', 'dmp_t', 'a0.mp4', 'video/mp4', 'raw/dmp_t/ast_0', 'uploaded')");
  raw.prepare(`INSERT INTO clips (id, asset_id, dump_id, number, start_s, end_s, recipe, hook_text, caption, hashtags, voice_script, score, r2_key, cover_r2_key, media_token, status, platforms) VALUES ('clp_0', 'ast_0', 'dmp_t', 1, 0, 20, 'hook_first', 'Her hook stays', 'Her caption stays, word for word.', '#oldtag', 'Her script', 80, 'clips/dmp_t/clp_0.mp4', 'clips/dmp_t/clp_0.jpg', ?, 'approved', ?)`).run("tok0".padEnd(40, "x"), JSON.stringify([platform]));
  await env.FILES.put("raw/dmp_t/ast_0", new Uint8Array([1]));
  await env.FILES.put("clips/dmp_t/clp_0.mp4", new Uint8Array([2]));
  await env.FILES.put("clips/dmp_t/clp_0.jpg", new Uint8Array([3]));
  const at = new Date(Date.now() + 3 * 3600_000).toISOString();
  raw.prepare("INSERT INTO posts (id, clip_id, platform, scheduled_at) VALUES ('pst_1', 'clp_0', ?, ?)").run(platform, at);
  return at;
}
const post = () => raw.prepare("SELECT status, scheduled_at, buffer_post_id, error FROM posts WHERE id = 'pst_1'").get() as { status: string; scheduled_at: string; buffer_post_id: string | null; error: string | null };
const clip = () => raw.prepare("SELECT hook_text, caption, hashtags, voice_script, words_pending, redo_now, redo_keep FROM clips WHERE id = 'clp_0'").get() as { hook_text: string; caption: string; hashtags: string; voice_script: string; words_pending: number; redo_now: string | null; redo_keep: string | null };
const events = (kind: string) => (raw.prepare("SELECT COUNT(*) AS n FROM events WHERE kind = ?").get(kind) as { n: number }).n;

async function buffered(upgrades: string | undefined) {
  env = makeEnv(upgrades);
  resetFakeBuffer();
  await saveConnection(env, "buffer", "good-key-000000", "ok", {});
  const at = await seedPost();
  await bufferSync(env, { force: true });
  expect(post().status).toBe("in_buffer");
  return at;
}

describe("Redo now (switch calendarQueue)", () => {
  it("is 404 without the switch, and nothing changes", async () => {
    await buffered(undefined);
    expect((await call("POST", "/api/posts/pst_1/redo-now", { parts: ["caption"] })).status).toBe(404);
    expect(post().status).toBe("in_buffer");
    expect(clip().redo_now).toBeNull();
  });

  it("asks for at least one part; refuses photo posts, posts that went out, and posts that are gone", async () => {
    await buffered(only("calendarQueue"));
    expect((await call("POST", "/api/posts/pst_1/redo-now", { parts: [] })).status).toBe(400);
    expect((await call("POST", "/api/posts/pst_1/redo-now", { parts: ["nope"] })).status).toBe(400);
    expect((await call("POST", "/api/posts/spo_1/redo-now", { parts: ["caption"] })).status).toBe(422);
    expect((await call("POST", "/api/posts/pst_nope/redo-now", { parts: ["caption"] })).status).toBe(404);
    raw.exec("UPDATE posts SET status = 'posted' WHERE id = 'pst_1'");
    expect((await call("POST", "/api/posts/pst_1/redo-now", { parts: ["caption"] })).status).toBe(409);
  });

  it("new hashtags only: comes out of Buffer, keeps its day and time, keeps her hook, caption and script", async () => {
    const at = await buffered(only("calendarQueue"));
    // The caption posts as written, so it carries its hashtags (shared/clipWords.ts composeCaption).
    raw.exec("UPDATE clips SET caption = 'Her caption stays, word for word.' || char(10) || char(10) || '#oldtag' WHERE id = 'clp_0'");
    const r = await call<{ ok: boolean; started: string[]; skipped: unknown[] }>("POST", "/api/posts/pst_1/redo-now", { parts: ["hashtags"] });
    expect(r.status).toBe(200);
    expect(r.json).toMatchObject({ ok: true, started: ["hashtags"], skipped: [] });
    expect(post()).toMatchObject({ status: "planned", scheduled_at: at, buffer_post_id: null });
    const c = clip();
    // The words pass ran inside the request (fake engine): new hashtags, everything she kept is as it was.
    expect(c.words_pending).toBe(0);
    expect(c.hook_text).toBe("Her hook stays");
    // Her caption's words stay word for word; the tags that post with it are the new ones.
    expect(c.hashtags).not.toBe("#oldtag");
    expect(c.hashtags).toMatch(/^#/);
    expect(c.caption).toBe(`Her caption stays, word for word.\n\n${c.hashtags}`);
    expect(c.caption).not.toContain("#oldtag");
    expect(c.voice_script).toBe("Her script");
    expect(c.redo_keep).toBeNull();
    expect(c.redo_now).not.toBeNull();
    expect(events("post.redo_now")).toBe(1);

    // The next hourly run lets go of the finished redo and loads the post again, in the same slot.
    await bufferSync(env, { force: true });
    expect(clip().redo_now).toBeNull();
    expect(post()).toMatchObject({ status: "in_buffer", scheduled_at: at });
  });

  it("a second Redo now waits while the first is still being made", async () => {
    await buffered(only("calendarQueue"));
    raw.exec("UPDATE clips SET words_pending = 1 WHERE id = 'clp_0'");
    const r = await call<{ error: string }>("POST", "/api/posts/pst_1/redo-now", { parts: ["caption"] });
    expect(r.status).toBe(409);
    expect(r.json.error).toMatch(/already being made again/);
  });

  it("the voice over: a new one starts with the studio's voice, and the post waits on its slot until it is mixed", async () => {
    const at = await buffered(only("calendarQueue"));
    const r = await call<{ started: string[] }>("POST", "/api/posts/pst_1/redo-now", { parts: ["voice"] });
    expect(r.status).toBe(200);
    expect(r.json.started).toEqual(["voice"]);
    const n = raw.prepare("SELECT status, mix_status FROM narrations WHERE clip_id = 'clp_0'").all() as { status: string | null; mix_status: string | null }[];
    expect(n.length).toBeGreaterThan(0);
    expect(clip().caption).toBe("Her caption stays, word for word.");
    // While the narration is being made the hold stays; once it is mixed the next run loads the post.
    raw.exec("UPDATE narrations SET status = 'generating', mix_status = NULL WHERE clip_id = 'clp_0'");
    await bufferSync(env, { force: true });
    expect(post()).toMatchObject({ status: "planned", scheduled_at: at });
    expect(clip().redo_now).not.toBeNull();
    raw.exec("UPDATE narrations SET status = 'ready', mix_status = 'ready' WHERE clip_id = 'clp_0'");
    await bufferSync(env, { force: true });
    expect(clip().redo_now).toBeNull();
    expect(post()).toMatchObject({ status: "in_buffer", scheduled_at: at });
  });

  it("the voice over with no voice to use is refused with the way forward, and nothing is held", async () => {
    await buffered(only("calendarQueue"));
    raw.exec("UPDATE clips SET words_pending = 0 WHERE id = 'clp_0'");
    const { redoNow } = await import("@worker/lib/redoNow");
    const autoVoice = await import("@worker/lib/autoVoice");
    const spy = vi.spyOn(autoVoice, "voiceReady").mockResolvedValue(false);
    try {
      const r = await redoNow(env, "pst_1", ["voice"], "owner@studio.example");
      expect(r).toMatchObject({ ok: false, status: 409, error: expect.stringMatching(/Record your voice first/) });
    } finally {
      spy.mockRestore();
    }
    expect(clip().redo_now).toBeNull();
    // The post was pulled back to planned before the voice check; the next run loads it again.
    await bufferSync(env, { force: true });
    expect(post().status).toBe("in_buffer");
  });

  it("while a redo runs, the hourly run neither takes the post off nor loads it; after a day it follows the usual rules", async () => {
    const at = await buffered(only("calendarQueue"));
    raw.exec("UPDATE posts SET status = 'planned', buffer_post_id = NULL WHERE id = 'pst_1'");
    raw.prepare("UPDATE clips SET words_pending = 1, words_tried_at = ?, redo_now = ? WHERE id = 'clp_0'").run(new Date().toISOString(), JSON.stringify({ parts: ["caption"], at: new Date().toISOString() }));
    await bufferSync(env, { force: true });
    expect(post()).toMatchObject({ status: "planned", scheduled_at: at });
    expect(clip().redo_now).not.toBeNull();

    // Past the day's hold, the hold lets go; with words still pending the post is taken off as before.
    raw.prepare("UPDATE clips SET redo_now = ? WHERE id = 'clp_0'").run(JSON.stringify({ parts: ["caption"], at: new Date(Date.now() - REDO_HOLD_MS - 60_000).toISOString() }));
    expect(await releaseRedoHolds(env)).toBe(1);
    expect(clip().redo_now).toBeNull();
    await bufferSync(env, { force: true });
    expect(post().status).toBe("unscheduled");
  });

  it("the Posts list marks a post that is being made again", async () => {
    await buffered(only("calendarQueue"));
    raw.prepare("UPDATE clips SET redo_now = ? WHERE id = 'clp_0'").run(JSON.stringify({ parts: ["cut"], at: new Date().toISOString() }));
    raw.exec("UPDATE posts SET status = 'planned', buffer_post_id = NULL WHERE id = 'pst_1'");
    const r = await call<Record<string, unknown>>("GET", "/api/posts/upcoming");
    expect(r.status).toBe(200);
    expect(JSON.stringify(r.json)).toContain('"redoing":true');
  });

  it("a moved post keeps working on the queue: drag to a new day is the same move as before", async () => {
    await buffered(only("calendarQueue"));
    const day = new Date(Date.now() + 3 * 86_400_000).toISOString().slice(0, 10);
    const r = await call("PATCH", "/api/posts/pst_1", { date: day });
    expect(r.status).toBe(200);
    expect(post().status).toBe("planned");
  });
});

// ---------------------------------------------------------------- cut job: Redo now with a new cut

async function cutStudio(upgrades: string | undefined) {
  const h = await harness({ UPGRADES: upgrades, ASSETS: { fetch: async () => new Response("") } } as unknown as Partial<Env>);
  await h.dumpWith("dmp_w", [{ id: "ast_w", name: "party.mp4", mime: "video/mp4" }]);
  await h.cut("dmp_w", undefined, 4);
  return h;
}
type H = Awaited<ReturnType<typeof harness>>;
const req = async <T = Record<string, any>>(h: H, method: string, p: string, body?: unknown, cookie?: string) => callAs<T>(h.env, method, p, body, cookie);

describe("Redo now with a new cut", () => {
  async function queued(h: H) {
    h.db.raw.exec("UPDATE dumps SET status = 'ready' WHERE id = 'dmp_w'; UPDATE clips SET words_pending = 0, look = NULL WHERE dump_id = 'dmp_w'");
    const c = h.one<{ id: string; caption: string; hashtags: string }>("SELECT id, caption, hashtags FROM clips WHERE dump_id = 'dmp_w' AND number IS NOT NULL ORDER BY id LIMIT 1");
    h.db.raw.prepare("UPDATE clips SET status = 'approved', caption = 'Her own caption.', hashtags = '#hers' WHERE id = ?").run(c.id);
    const at = new Date(Date.now() + 5 * 3600_000).toISOString();
    h.db.raw.prepare("INSERT INTO posts (id, clip_id, platform, scheduled_at) VALUES ('pst_c', ?, 'instagram', ?)").run(c.id, at);
    return { id: c.id, at };
  }
  const again = (h: H, id: string) => h.all<{ id: string; ref_id: string }>("SELECT id, ref_id FROM jobs WHERE type = 'cut' AND ref_id = ?", `dmp_w/${id}/again`);

  it("the cut alone: a new version is made on the same clip, her words stay, and the post keeps its slot", async () => {
    const h = await cutStudio(only("calendarQueue"));
    const { id, at } = await queued(h);
    const r = await req<{ started: string[] }>(h, "POST", "/api/posts/pst_c/redo-now", { parts: ["cut"] });
    expect(r.status).toBe(200);
    expect(r.json.started).toEqual(["cut"]);
    expect(h.one<{ keep_words_on_again: number; redo_keep: string }>("SELECT keep_words_on_again, redo_keep FROM clips WHERE id = ?", id)).toMatchObject({ keep_words_on_again: 1 });
    const [job] = again(h, id);
    expect(job).toBeTruthy();
    await cutJob.applyResult(h.env, job.id, job.ref_id, await cutJob.fakeRun!(h.env, job.id, job.ref_id, {}));
    const after = h.one<{ caption: string; hashtags: string; pending_look: string | null }>("SELECT caption, hashtags, pending_look FROM clips WHERE id = ?", id);
    expect(after).toMatchObject({ caption: "Her own caption.", hashtags: "#hers", pending_look: null });
    expect(h.one<{ clip_id: string; scheduled_at: string }>("SELECT clip_id, scheduled_at FROM posts WHERE id = 'pst_c'")).toEqual({ clip_id: id, scheduled_at: at });
  });

  it("the cut and a new caption: the hashtags she has stay", async () => {
    const h = await cutStudio(only("calendarQueue"));
    const { id } = await queued(h);
    const r = await req<{ started: string[] }>(h, "POST", "/api/posts/pst_c/redo-now", { parts: ["cut", "caption"] });
    expect(r.status).toBe(200);
    expect(r.json.started).toEqual(["cut", "caption"]);
    expect(JSON.parse(h.one<{ redo_keep: string }>("SELECT redo_keep FROM clips WHERE id = ?", id).redo_keep)).toEqual(["hashtags"]);
    const [job] = again(h, id);
    await cutJob.applyResult(h.env, job.id, job.ref_id, await cutJob.fakeRun!(h.env, job.id, job.ref_id, {}));
    const after = h.one<{ caption: string; hashtags: string }>("SELECT caption, hashtags FROM clips WHERE id = ?", id);
    expect(after.hashtags).toBe("#hers");
    // The new caption posts with her hashtags, not the ones the new cut came with.
    expect(after.caption).not.toBe("Her own caption.");
    expect(after.caption.split("\n\n")).toContain("#hers");
    expect(after.caption.split("\n\n").filter((b) => /^#/.test(b.trim()))).toEqual(["#hers"]);
  });

  it("the cut and new hashtags: her caption's words stay and post with the new tags", async () => {
    const h = await cutStudio(only("calendarQueue"));
    const { id } = await queued(h);
    h.db.raw.prepare("UPDATE clips SET caption = 'Her own caption.' || char(10) || char(10) || '#hers' WHERE id = ?").run(id);
    const r = await req<{ started: string[] }>(h, "POST", "/api/posts/pst_c/redo-now", { parts: ["cut", "hashtags"] });
    expect(r.status).toBe(200);
    const [job] = again(h, id);
    await cutJob.applyResult(h.env, job.id, job.ref_id, await cutJob.fakeRun!(h.env, job.id, job.ref_id, {}));
    const after = h.one<{ caption: string; hashtags: string; words_pending: number }>("SELECT caption, hashtags, words_pending FROM clips WHERE id = ?", id);
    if (after.words_pending) await (await import("@worker/lib/wordsPass")).wordsPass(h.env);
    const done = h.one<{ caption: string; hashtags: string }>("SELECT caption, hashtags FROM clips WHERE id = ?", id);
    expect(done.hashtags).not.toBe("#hers");
    expect(done.caption).toBe(`Her own caption.\n\n${done.hashtags}`);
  });

  it("the cut and a new voice over: the voice over waits for the new cut, then is made for it", async () => {
    const h = await cutStudio(only("calendarQueue"));
    const { id } = await queued(h);
    const autoVoice = await import("@worker/lib/autoVoice");
    const ready = vi.spyOn(autoVoice, "voiceReady").mockResolvedValue(true);
    const made: string[] = [];
    const order: string[] = [];
    const redo = vi.spyOn(autoVoice, "redoVoiceOver").mockImplementation(async (_e, clipId) => {
      made.push(clipId);
      order.push("redo");
      return { batch: "nb_test" } as Awaited<ReturnType<typeof autoVoice.redoVoiceOver>>;
    });
    const realAuto = autoVoice.autoVoiceDump;
    const auto = vi.spyOn(autoVoice, "autoVoiceDump").mockImplementation(async (e, d) => {
      order.push("auto");
      return realAuto(e, d);
    });
    const script = vi.spyOn(autoVoice, "draftScript").mockResolvedValue("A new script.");
    try {
      const r = await req<{ started: string[] }>(h, "POST", "/api/posts/pst_c/redo-now", { parts: ["cut", "voice"] });
      expect(r.status).toBe(200);
      expect(r.json.started).toEqual(["cut", "voice"]);
      // Nothing is voiced on the old cut: the new cut would drop it.
      expect(made).toEqual([]);
      expect(JSON.parse(h.one<{ redo_now: string }>("SELECT redo_now FROM clips WHERE id = ?", id).redo_now)).toMatchObject({ voice_after: true });
      const [job] = again(h, id);
      await cutJob.applyResult(h.env, job.id, job.ref_id, await cutJob.fakeRun!(h.env, job.id, job.ref_id, {}));
      if (h.one<{ words_pending: number }>("SELECT words_pending FROM clips WHERE id = ?", id).words_pending) await (await import("@worker/lib/wordsPass")).wordsPass(h.env);
      expect(made).toEqual([id]);
      // Her voice over starts before the automatic pass, which then skips the clip: one voice job, never two.
      const at = order.indexOf("redo");
      expect(at).toBeGreaterThanOrEqual(0);
      expect(order.slice(at + 1)).toContain("auto");
      expect(order[at - 1]).not.toBe("auto");
      expect(JSON.parse(h.one<{ redo_now: string }>("SELECT redo_now FROM clips WHERE id = ?", id).redo_now).voice_after).toBeUndefined();
    } finally {
      ready.mockRestore();
      redo.mockRestore();
      auto.mockRestore();
      script.mockRestore();
    }
  });

  it("the cut and a new voice over: if the new cut fails, the voice over is made for the clip as it is", async () => {
    const h = await cutStudio(only("calendarQueue"));
    const { id } = await queued(h);
    const autoVoice = await import("@worker/lib/autoVoice");
    const ready = vi.spyOn(autoVoice, "voiceReady").mockResolvedValue(true);
    const made: string[] = [];
    const redo = vi.spyOn(autoVoice, "redoVoiceOver").mockImplementation(async (_e, clipId) => {
      made.push(clipId);
      return { batch: "nb_test" } as Awaited<ReturnType<typeof autoVoice.redoVoiceOver>>;
    });
    const script = vi.spyOn(autoVoice, "draftScript").mockResolvedValue("A new script.");
    try {
      await req(h, "POST", "/api/posts/pst_c/redo-now", { parts: ["cut", "voice"] });
      expect(made).toEqual([]);
      const [job] = again(h, id);
      await cutJob.onFailure(h.env, job.id, job.ref_id, "render failed");
      expect(made).toEqual([id]);
    } finally {
      ready.mockRestore();
      redo.mockRestore();
      script.mockRestore();
    }
  });
});

// ---------------------------------------------------------------- thumbs while making

describe("thumbs while making (switch liveFeedback)", () => {
  const firstClip = (h: H) => h.one<{ id: string }>("SELECT id FROM clips WHERE dump_id = 'dmp_w' ORDER BY id LIMIT 1").id;

  it("is 404 without the switch; Work says feedback is off", async () => {
    const h = await cutStudio(only("workView"));
    const id = firstClip(h);
    expect((await req(h, "POST", "/api/work/dmp_w/feedback", { clip_id: id, thumb: 1 })).status).toBe(404);
    expect((await req<{ feedback_on: boolean }>(h, "GET", "/api/work/dmp_w")).json.feedback_on).toBe(false);
  });

  it("saves one thumb per clip with her reason, changes it, takes it off; Work shows it", async () => {
    const h = await cutStudio(only("workView", "liveFeedback"));
    const id = firstClip(h);
    h.db.raw.prepare("UPDATE clips SET words_pending = 1, status = 'draft' WHERE dump_id = 'dmp_w' AND id != ?").run(id);
    const first = await req<{ ok: boolean; thumb: number; waiting: number }>(h, "POST", "/api/work/dmp_w/feedback", { clip_id: id, thumb: "up", reason: "  big   reveal first " });
    expect(first.status).toBe(200);
    expect(first.json.thumb).toBe(1);
    expect(first.json.waiting).toBeGreaterThan(0);
    await req(h, "POST", "/api/work/dmp_w/feedback", { clip_id: id, thumb: -1, reason: "too slow" });
    const rows = h.all<{ thumb: number; reason: string }>("SELECT thumb, reason FROM clip_feedback WHERE clip_id = ?", id);
    expect(rows).toEqual([{ thumb: -1, reason: "too slow" }]);
    const one = await req<{ feedback_on: boolean; clips: { id: string; thumb: number | null; thumb_reason: string }[]; passed_over: { id: string; thumb: number | null; thumb_reason: string }[] }>(h, "GET", "/api/work/dmp_w");
    expect(one.json.feedback_on).toBe(true);
    const shown = [...one.json.clips, ...one.json.passed_over].find((c) => c.id === id)!;
    expect(shown).toMatchObject({ thumb: -1, thumb_reason: "too slow" });
    expect(h.one<{ n: number }>("SELECT COUNT(*) AS n FROM events WHERE kind = 'clip.feedback'").n).toBe(2);

    expect((await req(h, "POST", "/api/work/dmp_w/feedback", { clip_id: id, thumb: 0 })).status).toBe(200);
    expect(h.all("SELECT 1 FROM clip_feedback WHERE clip_id = ?", id)).toHaveLength(0);
    expect((await req(h, "POST", "/api/work/dmp_w/feedback", { clip_id: id, thumb: "meh" })).status).toBe(400);
    expect((await req(h, "POST", "/api/work/dmp_w/feedback", { clip_id: "clp_nope", thumb: 1 })).status).toBe(404);
    expect((await req(h, "POST", "/api/work/dmp_other/feedback", { clip_id: id, thumb: 1 })).status).toBe(404);
  });

  it("her thumbs reach the words still being written and the next cut's spec; off, they reach neither", async () => {
    const h = await cutStudio(only("workView", "liveFeedback"));
    const id = firstClip(h);
    await req(h, "POST", "/api/work/dmp_w/feedback", { clip_id: id, thumb: 1, reason: "big reveal first" });
    const lines = await steeringLines(h.env, "dmp_w", new Map());
    expect(lines).toMatch(/Her feedback on this upload's clips: .*big reveal first/);
    const profile = await steeringProfile(h.env, "dmp_w");
    expect(profile.recent_feedback).toMatch(/big reveal first/);
    // A new upload starts where she left off.
    expect((await steeringProfile(h.env, "dmp_new")).recent_feedback).toMatch(/big reveal first/);
    const [job] = h.all<{ id: string; ref_id: string }>("SELECT id, ref_id FROM jobs WHERE type = 'cut' AND ref_id = 'dmp_w' ORDER BY rowid LIMIT 1");
    const spec = (await cutJob.buildSpec(h.env, job.id, job.ref_id)) as { brand_profile: Record<string, string> };
    expect(spec.brand_profile.recent_feedback).toMatch(/big reveal first/);

    const off = { ...h.env, UPGRADES: only("workView") } as Env;
    expect(await steeringProfile(off, "dmp_w")).toEqual({});
    const offSpec = (await cutJob.buildSpec(off, job.id, job.ref_id)) as { brand_profile: Record<string, string> };
    expect(offSpec.brand_profile.recent_feedback).toBeUndefined();
  });
});

// ---------------------------------------------------------------- Brand examples

describe("Brand examples (switch brandExamples)", () => {
  it("is 404 without the switch, and Me says so", async () => {
    env = makeEnv(undefined);
    expect((await call("GET", "/api/brand-examples")).status).toBe(404);
    expect((await call("PUT", "/api/brand-examples", { examples: [] })).status).toBe(404);
    expect((await call<{ brandExamples?: boolean }>("GET", "/api/me")).json.brandExamples).toBe(false);
  });

  it("the owner saves her list, cleaned and in her order; bad links and too many are refused with the reason", async () => {
    env = makeEnv(only("brandExamples"));
    expect((await call<{ brandExamples?: boolean }>("GET", "/api/me")).json.brandExamples).toBe(true);
    const empty = await call<{ examples: unknown[]; max: number }>("GET", "/api/brand-examples");
    expect(empty.json).toMatchObject({ examples: [], max: MAX_BRAND_EXAMPLES });
    const saved = await call<{ examples: { url: string; likes: string }[] }>("PUT", "/api/brand-examples", {
      examples: [
        { url: "instagram.com/reel/1", likes: "warm light, quick cuts" },
        { url: "https://instagram.com/reel/1", likes: "dup" },
        { url: "tiktok.com/@x/video/2", likes: "" },
      ],
    });
    expect(saved.status).toBe(200);
    expect(saved.json.examples).toEqual([{ url: "https://instagram.com/reel/1", likes: "warm light, quick cuts" }, { url: "https://tiktok.com/@x/video/2", likes: "" }]);
    expect((await call<{ examples: unknown[] }>("GET", "/api/brand-examples")).json.examples).toHaveLength(2);
    expect(events("brand.examples_saved")).toBe(1);

    const bad = await call<{ error: string }>("PUT", "/api/brand-examples", { examples: [{ url: "my favourite one", likes: "x" }] });
    expect(bad.status).toBe(422);
    expect(bad.json.error).toMatch(/full link/);
    const many = await call("PUT", "/api/brand-examples", { examples: Array.from({ length: MAX_BRAND_EXAMPLES + 1 }, (_, i) => ({ url: `a.com/${i}` })) });
    expect(many.status).toBe(422);
    expect((await call("PUT", "/api/brand-examples", {})).status).toBe(400);
    // Nothing she saved was overwritten by the refused saves.
    expect((await call<{ examples: unknown[] }>("GET", "/api/brand-examples")).json.examples).toHaveLength(2);
  });

  it("a helper can read the list but not change it", async () => {
    env = makeEnv(only("brandExamples"));
    const cookie = await helperCookie(env, raw);
    expect((await callAs(env, "GET", "/api/brand-examples", undefined, cookie)).status).toBe(200);
    expect((await callAs(env, "PUT", "/api/brand-examples", { examples: [] }, cookie)).status).toBe(403);
  });

  it("the moment picker and the caption writer read them, only with the switch on", async () => {
    const h = await cutStudio(only("brandExamples"));
    await setSetting(h.env.DB, "brand_examples", [{ url: "https://instagram.com/reel/1", likes: "warm light" }]);
    const [job] = h.all<{ id: string; ref_id: string }>("SELECT id, ref_id FROM jobs WHERE type = 'cut' AND ref_id = 'dmp_w' ORDER BY rowid LIMIT 1");
    const spec = (await cutJob.buildSpec(h.env, job.id, job.ref_id)) as { brand_profile: Record<string, string> };
    expect(spec.brand_profile.brand_examples).toMatch(/warm light \(https:\/\/instagram\.com\/reel\/1\)/);
    // Her own brand profile is still there, untouched.
    expect(spec.brand_profile.voice).toBe("warm");
    expect(await steeringLines(h.env, "dmp_w", new Map())).toMatch(/warm light/);
    const off = { ...h.env, UPGRADES: undefined } as Env;
    const offSpec = (await cutJob.buildSpec(off, job.id, job.ref_id)) as { brand_profile: Record<string, string> };
    expect(offSpec.brand_profile.brand_examples).toBeUndefined();
  });
});
