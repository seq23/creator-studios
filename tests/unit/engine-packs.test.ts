// The content engine's door into a studio (worker/routes/ops.ts engine-file + engine-pack,
// worker/lib/photoPosts.ts importEnginePack): only a signed piece that PASSED review is queued, its
// files must already be in storage, its captions keep the content rules, no channel goes over 10 a
// week, and a piece is never queued twice. At posting: an engine piece carries no "Made with AI"
// caption line, sets TikTok's own AI switch on a photo-real AI scene (risk R-END-03, P&P filler
// exception, 19 Nov 2026), and never goes out if its PASS is missing.
import { createHash, createHmac } from "node:crypto";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { Hono } from "hono";
import type { Env, Vars } from "@worker/env";
import { fakeServices } from "@worker/env";
import { sqliteD1 } from "./helpers/sqlite-d1";
import { memoryR2 } from "./helpers/r2-memory";
import { ops } from "@worker/routes/ops";
import { importEnginePack, labelFor, photoPostsTick, releaseEnginePacks, skipPost, unskipPost, type EnginePackInput } from "@worker/lib/photoPosts";
import { FakeFacebook } from "@worker/services/facebook";
import { fakePostMetadata, resetFakeBuffer } from "@worker/services/buffer";
import { saveConnection } from "@worker/lib/connections";
import { hydrate } from "@worker/lib/practice";
import { setSetting } from "@worker/lib/db";

const SECRET = "job-secret-for-tests";
const KEY = "YcLVEjArFviauClfN6thsYumeyr3wqfUT9D2VnMNTm0=";
const CFG = { on: true, platforms: ["facebook", "instagram", "tiktok", "pinterest"], headsUpHours: 24, postHour: 11 };
const RULES = { banWords: ["insured"], blockAddresses: true, blockFaces: false, prices: [{ name: "Grand Holiday Porch", usd: 1050 }] };
const NOW = Date.parse("2026-11-20T15:00:00.000Z");
const SAT_EVENING = "2026-11-22T00:30:00.000Z"; // Sat 21 Nov, 6:30 PM in Memphis

const app = new Hono<{ Bindings: Env; Variables: Vars }>();
app.use("*", async (c, next) => {
  c.set("fake", fakeServices(c.env));
  await next();
});
app.route("/api/ops", ops);

let env: Env;
let raw: ReturnType<typeof sqliteD1>["raw"];

beforeEach(async () => {
  const d = sqliteD1();
  raw = d.raw;
  env = {
    DB: d.DB,
    FILES: memoryR2().FILES,
    APP_NAME: "Demo Studio",
    OWNER_EMAIL: "owner@studio.example",
    FAKE_SERVICES: "1",
    PUBLIC_BASE_URL: "https://pnp.example",
    AUDIENCE_TIMEZONE: "America/Chicago",
    AUTH_MODE: "code",
    SESSION_SECRET: "s",
    SECRETS_KEY: KEY,
    JOB_SHARED_SECRET: SECRET,
    PHOTO_POSTS: JSON.stringify(CFG),
    CONTENT_RULES: JSON.stringify(RULES),
  } as unknown as Env;
  FakeFacebook.posted = [];
  resetFakeBuffer();
  await saveConnection(env, "buffer", "good-key-e2e-000", "ok", {});
});

const PASS = { verdict: "PASS", by: "fresh reviewer", looked_at: "contact sheet, 1 frame a second", at: "2026-11-20T14:00:00.000Z" };

async function stored(key: string, ...files: string[]) {
  for (const f of files) await env.FILES.put(`engine/${key}/${f}`, new Uint8Array([1, 2, 3]), { httpMetadata: { contentType: f.endsWith(".mp4") ? "video/mp4" : "image/jpeg" } });
}

function piece(key: string, over: Partial<EnginePackInput> = {}): EnginePackInput {
  return {
    key,
    note: "Thanksgiving porch countdown",
    format: "countdown",
    review: PASS,
    ai_scene: true,
    items: [{ kind: "reel", r2_key: `engine/${key}/reel.mp4`, cover_r2_key: `engine/${key}/cover.jpg`, images: [] }],
    posts: [
      { platform: "tiktok", item_kind: "reel", caption: "Five days. One form. porchandparty901.com/request", scheduled_at: SAT_EVENING },
      { platform: "instagram", item_kind: "reel", caption: "Five days out. porchandparty901.com/request", scheduled_at: SAT_EVENING },
      { platform: "facebook", item_kind: "reel", caption: "Five days to Thanksgiving. porchandparty901.com/request", scheduled_at: SAT_EVENING },
    ],
    ...over,
  };
}

const count = (sql: string) => (raw.prepare(sql).get() as { n: number }).n;

describe("queueing a piece", () => {
  it("queues a reviewed piece as a ready pack with its posts at the engine's times", async () => {
    await stored("tg-countdown", "reel.mp4", "cover.jpg");
    const r = await importEnginePack(env, piece("tg-countdown"), NOW);
    expect(r).toMatchObject({ ok: true, pack_id: "pck_eng_tg-countdown", posts: 3 });
    expect(raw.prepare("SELECT status, privacy, made_by, format FROM photo_packs").get()).toEqual({ status: "ready", privacy: "clean", made_by: "engine", format: "countdown" });
    expect(raw.prepare("SELECT DISTINCT scheduled_at AS at, status FROM social_posts").all()).toEqual([{ at: SAT_EVENING, status: "scheduled" }]);
  });

  it("refuses, writing nothing: no PASS, a missing file, a broken content rule, a time in the past", async () => {
    await stored("tg-countdown", "reel.mp4", "cover.jpg");
    expect(await importEnginePack(env, piece("tg-countdown", { review: { ...PASS, verdict: "FAIL" } }), NOW)).toMatchObject({ ok: false, status: 422 });
    expect(await importEnginePack(env, piece("not-stored"), NOW)).toMatchObject({ ok: false, status: 400 });
    const p = piece("tg-countdown");
    p.posts[1].caption = "Fully insured porch crews";
    expect(await importEnginePack(env, p, NOW)).toMatchObject({ ok: false, status: 422 });
    expect(await importEnginePack(env, piece("tg-countdown", { posts: [{ ...piece("x").posts[0], scheduled_at: "2026-11-20T15:05:00.000Z" }] }), NOW)).toMatchObject({ ok: false, status: 422 });
    expect(count("SELECT COUNT(*) AS n FROM photo_packs")).toBe(0);
    expect(count("SELECT COUNT(*) AS n FROM social_posts")).toBe(0);
  });

  it("never queues a piece twice and never takes a channel past its Buffer plan in a week (not read here: the free plan's 10)", async () => {
    await stored("tg-countdown", "reel.mp4", "cover.jpg");
    expect((await importEnginePack(env, piece("tg-countdown"), NOW)).ok).toBe(true);
    expect(await importEnginePack(env, piece("tg-countdown"), NOW)).toMatchObject({ ok: false, status: 409 });
    // 9 more TikTok posts the same week (Mon 16 – Sun 22 Nov): the 11th is refused whole.
    raw.prepare("INSERT INTO photo_packs (id, status) VALUES ('pck_s', 'ready')").run();
    for (let i = 0; i < 9; i++) raw.prepare("INSERT INTO social_posts (id, pack_id, item_kind, platform, scheduled_at, status) VALUES (?, 'pck_s', 'reel', 'tiktok', '2026-11-19T17:00:00.000Z', 'posted')").run(`spo_${i}`);
    await stored("another", "reel.mp4", "cover.jpg");
    const r = await importEnginePack(env, piece("another"), NOW);
    expect(r).toMatchObject({ ok: false, status: 422 });
    expect(count("SELECT COUNT(*) AS n FROM photo_packs WHERE id = 'pck_eng_another'")).toBe(0);
  });
});

describe("one post per slot (migration 0046, Noelle's re-run after a crash)", () => {
  const slotted = (key: string, slot: string) =>
    piece(key, { posts: piece(key).posts.map((p) => ({ ...p, idem_key: `${p.platform}:${slot}` })) });

  it("the queue script names every post's slot: the plan's slot, else its planned time", async () => {
    // @ts-expect-error a plain .mjs script
    const { enginePosts } = await import("../../scripts/studio.mjs");
    const base = { platforms: ["tiktok", "instagram"], captions: { tiktok: "a", instagram: "b" }, at: "2026-12-04T18:40" };
    expect(enginePosts({ ...base, slot: "2026-12-04#2" }, "reel", SAT_EVENING).map((p: { idem_key: string }) => p.idem_key)).toEqual(["tiktok:2026-12-04#2", "instagram:2026-12-04#2"]);
    expect(enginePosts(base, "reel", SAT_EVENING)[0]).toMatchObject({ idem_key: "tiktok:2026-12-04T18:40", scheduled_at: SAT_EVENING, caption: "a" });
  });

  it("a second piece for a slot already taken is refused whole with 409, even under a new pack key", async () => {
    await stored("dec-04-a", "reel.mp4", "cover.jpg");
    await stored("dec-04-b", "reel.mp4", "cover.jpg");
    expect(await importEnginePack(env, slotted("dec-04-a", "2026-11-21#1"), NOW)).toMatchObject({ ok: true, posts: 3 });
    const again = await importEnginePack(env, slotted("dec-04-b", "2026-11-21#1"), NOW);
    expect(again).toMatchObject({ ok: false, status: 409 });
    expect((again as { error: string }).error).toMatch(/instagram:2026-11-21#1/);
    expect(count("SELECT COUNT(*) AS n FROM social_posts")).toBe(3);
    expect(count("SELECT COUNT(*) AS n FROM photo_packs")).toBe(1);
    // Another slot the same day is fine.
    expect(await importEnginePack(env, slotted("dec-04-b", "2026-11-21#2"), NOW)).toMatchObject({ ok: true });
  });

  it("a slot she skipped stays taken: a re-run never re-fills what she said no to", async () => {
    await stored("dec-05-a", "reel.mp4", "cover.jpg");
    await stored("dec-05-b", "reel.mp4", "cover.jpg");
    await importEnginePack(env, slotted("dec-05-a", "2026-11-21#1"), NOW);
    raw.prepare("UPDATE social_posts SET status = 'skipped'").run();
    expect(await importEnginePack(env, slotted("dec-05-b", "2026-11-21#1"), NOW)).toMatchObject({ ok: false, status: 409 });
  });

  it("the database itself refuses a doubled slot when two runs race past the check", async () => {
    await stored("race-a", "reel.mp4", "cover.jpg");
    await importEnginePack(env, slotted("race-a", "2026-11-21#1"), NOW);
    raw.prepare("INSERT INTO photo_packs (id, status) VALUES ('pck_r', 'ready')").run();
    expect(() => raw.prepare("INSERT INTO social_posts (id, pack_id, item_kind, platform, scheduled_at, status, idem_key) VALUES ('spo_r', 'pck_r', 'reel', 'tiktok', ?, 'scheduled', 'tiktok:2026-11-21#1')").run(SAT_EVENING)).toThrow(/UNIQUE/);
    // Posts with no key (the studio's own planner, everything before 0046) never collide.
    raw.prepare("INSERT INTO social_posts (id, pack_id, item_kind, platform, scheduled_at, status) VALUES ('spo_n1', 'pck_r', 'reel', 'tiktok', ?, 'scheduled')").run(SAT_EVENING);
    raw.prepare("INSERT INTO social_posts (id, pack_id, item_kind, platform, scheduled_at, status) VALUES ('spo_n2', 'pck_r', 'reel', 'tiktok', ?, 'scheduled')").run(SAT_EVENING);
  });

  it("a forged slot key (another platform's, the same slot twice, junk) is refused, writing nothing", async () => {
    await stored("forged", "reel.mp4", "cover.jpg");
    const cross = piece("forged", { posts: [{ ...piece("forged").posts[0], idem_key: "facebook:2026-11-21#1" }] }); // a TikTok post
    expect(await importEnginePack(env, cross, NOW)).toMatchObject({ ok: false, status: 400 });
    const twice = piece("forged", { posts: [0, 1].map(() => ({ ...piece("forged").posts[0], idem_key: "tiktok:2026-11-21#1" })) });
    expect(await importEnginePack(env, twice, NOW)).toMatchObject({ ok: false, status: 400 });
    const junk = piece("forged", { posts: [{ ...piece("forged").posts[0], idem_key: "tiktok:'; DROP TABLE x" }] });
    expect(await importEnginePack(env, junk, NOW)).toMatchObject({ ok: false, status: 400 });
    expect(count("SELECT COUNT(*) AS n FROM social_posts")).toBe(0);
  });

  it("the race answer: a unique-index refusal inside the batch is a 409, never a 500", async () => {
    await stored("race-b", "reel.mp4", "cover.jpg");
    // Another run's row lands between this run's check and its write: the check is made to see
    // nothing while that row is inserted, so only the unique index can stop the doubled slot.
    const realPrepare = env.DB.prepare.bind(env.DB);
    let hidden = true;
    (env.DB as { prepare: typeof realPrepare }).prepare = (sql: string) => {
      if (hidden && sql.startsWith("SELECT idem_key FROM social_posts")) {
        hidden = false;
        raw.prepare("INSERT INTO photo_packs (id, status) VALUES ('pck_o', 'ready')").run();
        raw.prepare("INSERT INTO social_posts (id, pack_id, item_kind, platform, scheduled_at, status, idem_key) VALUES ('spo_o', 'pck_o', 'reel', 'tiktok', ?, 'scheduled', 'tiktok:2026-11-21#9')").run(SAT_EVENING);
        return realPrepare(`${sql} AND 0`);
      }
      return realPrepare(sql);
    };
    const r = await importEnginePack(env, slotted("race-b", "2026-11-21#9"), NOW);
    expect(r).toMatchObject({ ok: false, status: 409 });
    expect(count("SELECT COUNT(*) AS n FROM photo_packs WHERE id = 'pck_eng_race-b'")).toBe(0);
  });
});

describe("the signed door", () => {
  const sign = (msg: string) => {
    const ts = Math.floor(Date.now() / 1000);
    return { "x-ops-timestamp": String(ts), "x-ops-signature": createHmac("sha256", SECRET).update(`${ts}.${msg}`).digest("hex") };
  };
  it("stores a file only with a signature over its path and bytes", async () => {
    const bytes = new Uint8Array([9, 8, 7, 6]);
    const sha = createHash("sha256").update(bytes).digest("hex");
    const url = "http://w.example/api/ops/engine-file/engine/tg-countdown/reel.mp4";
    expect((await app.request(url, { method: "PUT", headers: sign(`ops:file:engine/tg-countdown/reel.mp4:${"0".repeat(64)}`), body: bytes }, env)).status).toBe(401);
    expect((await app.request(url, { method: "PUT", body: bytes }, env)).status).toBe(401);
    expect(await env.FILES.head("engine/tg-countdown/reel.mp4")).toBeNull();
    expect((await app.request(url, { method: "PUT", headers: sign(`ops:file:engine/tg-countdown/reel.mp4:${sha}`), body: bytes }, env)).status).toBe(200);
    expect(await env.FILES.head("engine/tg-countdown/reel.mp4")).not.toBeNull();
    const outside = "http://w.example/api/ops/engine-file/packs/x/reel.mp4";
    expect((await app.request(outside, { method: "PUT", headers: sign(`ops:file:packs/x/reel.mp4:${sha}`), body: bytes }, env)).status).toBe(400);
  });
  it("engine sources (a render on GitHub): put signs path and bytes, read signs its path, nothing outside engine-src/", async () => {
    const bytes = new Uint8Array([1, 2, 3, 4, 5]);
    const sha = createHash("sha256").update(bytes).digest("hex");
    const key = "engine-src/pnp-2026-11-30/real--anniversary-fireplace.jpeg";
    const url = `http://w.example/api/ops/engine-src-file/${key}`;
    expect((await app.request(url, { method: "PUT", headers: sign(`ops:file:${key}:${"0".repeat(64)}`), body: bytes }, env)).status).toBe(401);
    expect((await app.request(url, { method: "PUT", body: bytes }, env)).status).toBe(401);
    expect(await env.FILES.head(key)).toBeNull();
    expect((await app.request(url, { method: "PUT", headers: sign(`ops:file:${key}:${sha}`), body: bytes }, env)).status).toBe(200);
    // A read: unsigned, signed for another path, or signed as a put is refused; signed for its path returns the bytes.
    expect((await app.request(url, {}, env)).status).toBe(401);
    expect((await app.request(url, { headers: sign("ops:get:engine-src/other-plan/x.jpg") }, env)).status).toBe(401);
    expect((await app.request(url, { headers: sign(`ops:file:${key}:${sha}`) }, env)).status).toBe(401);
    const got = await app.request(url, { headers: sign(`ops:get:${key}`) }, env);
    expect(got.status).toBe(200);
    expect(new Uint8Array(await got.arrayBuffer())).toEqual(bytes);
    // Outside engine-src/, a climb, or an unlisted type is not a source path, even signed.
    for (const k of ["engine/tg-countdown/cover.jpg", "engine-src/pnp-2026-11-30/../../packs/x.jpg", "engine-src/pnp-2026-11-30/run.sh"]) {
      expect((await app.request(`http://w.example/api/ops/engine-src-file/${k}`, { method: "PUT", headers: sign(`ops:file:${k}:${sha}`), body: bytes }, env)).status).toBe(400);
      expect((await app.request(`http://w.example/api/ops/engine-src-file/${k}`, { headers: sign(`ops:get:${k}`) }, env)).status).toBe(400);
    }
    expect((await app.request("http://w.example/api/ops/engine-src-file/engine-src/pnp-2026-11-30/none.jpg", { headers: sign("ops:get:engine-src/pnp-2026-11-30/none.jpg") }, env)).status).toBe(404);
  });
  it("queues a pack only when signed", async () => {
    await stored("tg-countdown", "reel.mp4", "cover.jpg");
    const later = new Date(Date.now() + 2 * 86_400_000).toISOString();
    const body = JSON.stringify(piece("tg-countdown", { posts: piece("x").posts.map((p) => ({ ...p, scheduled_at: later })) }));
    const url = "http://w.example/api/ops/engine-pack";
    expect((await app.request(url, { method: "POST", body }, env)).status).toBe(401);
    expect((await app.request(url, { method: "POST", headers: sign(body), body }, env)).status).toBe(401); // a job-style signature
    const r = await app.request(url, { method: "POST", headers: sign(`ops:${body}`), body }, env);
    expect(r.status).toBe(200);
    expect(count("SELECT COUNT(*) AS n FROM social_posts")).toBe(3);
  });
});

describe("posting an engine piece", () => {
  it("no 'Made with AI' line anywhere; TikTok's AI switch on for an AI scene, not Instagram's", async () => {
    await stored("tg-countdown", "reel.mp4", "cover.jpg");
    await importEnginePack(env, piece("tg-countdown"), NOW);
    const out = await photoPostsTick(await hydrate(env), Date.parse(SAT_EVENING) + 60_000);
    expect(out.posted).toBe(3);
    const fb = FakeFacebook.posted.find((p) => p.kind === "video");
    const buffered = raw.prepare("SELECT platform, external_id, caption FROM social_posts WHERE status = 'posted'").all() as { platform: string; external_id: string }[];
    const meta = (p: string) => fakePostMetadata(buffered.find((b) => b.platform === p)!.external_id);
    expect(meta("tiktok")).toMatchObject({ tiktok: { isAiGenerated: true } });
    expect(JSON.stringify(meta("instagram") ?? {})).not.toMatch(/isAiGenerated/);
    expect(fb).toBeDefined();
    expect(fb!.text).not.toMatch(/Made with AI/i);
  });

  it("a real-work piece (no AI scene) sets no AI switch", () => {
    expect(labelFor("engine", "tiktok", "Real setup.", false)).toEqual({ text: "Real setup.", aiFlag: false });
    expect(labelFor("engine", "facebook", "Idea.", true)).toEqual({ text: "Idea.", aiFlag: false });
    // The studio's own pieces keep R-END-03 as written.
    expect(labelFor("studio", "facebook", "Fall steps.", true).text).toMatch(/Made with AI$/);
    expect(labelFor("studio", "instagram", "Fall steps.", true)).toEqual({ text: "Fall steps.", aiFlag: true });
  });

  it("an engine piece whose PASS is gone is held at posting, never sent", async () => {
    await stored("tg-countdown", "reel.mp4", "cover.jpg");
    await importEnginePack(env, piece("tg-countdown"), NOW);
    raw.prepare("UPDATE photo_packs SET review = NULL").run();
    const out = await photoPostsTick(await hydrate(env), Date.parse(SAT_EVENING) + 60_000);
    expect(out.posted).toBe(0);
    expect(out.held).toBe(3);
  });
});

// A held plan (25 Dec 2026, the January set): nothing goes out before her OK.
describe("a held piece", () => {
  const LATER = Date.parse(SAT_EVENING) + 3 * 86_400_000;
  const rows = () => raw.prepare("SELECT status, error FROM social_posts").all() as { status: string; error: string | null }[];
  const held = { status: "waiting", error: "review" };
  const queue = async (hold: unknown, key = "jan-held") => {
    await stored(key, "reel.mp4", "cover.jpg");
    return importEnginePack(env, piece(key, { hold: hold as boolean }), NOW);
  };

  it("waits for her OK and never goes out by itself, long after its time", async () => {
    expect(await queue(true)).toMatchObject({ ok: true, held: true });
    expect(rows()).toEqual([held, held, held]);
    expect(await photoPostsTick(await hydrate(env), LATER)).toMatchObject({ posted: 0, headsUp: 0, replanned: 0 });
    expect(rows()).toEqual([held, held, held]);
    expect(FakeFacebook.posted).toEqual([]);
  });

  it("holds on anything but false or no hold at all", async () => {
    expect(await queue("false", "jan-string")).toMatchObject({ held: true });
    expect(await queue(0, "jan-zero")).toMatchObject({ held: true });
    expect(await queue(false, "jan-off")).toMatchObject({ held: false });
  });

  it("stays held when a Skip is undone, and still never goes out", async () => {
    await queue(true);
    for (const { id } of raw.prepare("SELECT id FROM social_posts").all() as { id: string }[]) {
      expect(await skipPost(env, id, "owner")).toBe(true);
      expect(await unskipPost(env, id, NOW)).toBe(true);
    }
    expect(rows()).toEqual([held, held, held]);
    expect((await photoPostsTick(await hydrate(env), LATER)).posted).toBe(0);
  });

  // The January set, as it happens: loaded held on 25 Dec with posting off, posting back on by itself
  // on 28 Dec, and the 29 Dec post's time goes by with no OK.
  it("stays held past its time when posting turns back on by itself", async () => {
    const at = (iso: string) => vi.setSystemTime(Date.parse(iso));
    const post = (key: string, scheduled_at: string) => piece(key, { posts: piece(key).posts.map((p) => ({ ...p, scheduled_at })) });
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      at("2026-12-25T15:00:00.000Z");
      env.UPGRADES = JSON.stringify({ pausePosting: true });
      await setSetting(env.DB, "posting_on", false);
      await setSetting(env.DB, "posting_back_on", "2026-12-28");
      await stored("jan-held", "reel.mp4", "cover.jpg");
      await stored("jan-control", "reel.mp4", "cover.jpg");
      expect(await importEnginePack(env, { ...post("jan-held", "2026-12-30T00:30:00.000Z"), hold: true }, Date.now())).toMatchObject({ ok: true, held: true });
      // Not held: it shows that posting really is back on by the time the held one is looked at.
      expect(await importEnginePack(env, post("jan-control", "2026-12-30T00:40:00.000Z"), Date.now())).toMatchObject({ ok: true, held: false });
      const of = (key: string) => raw.prepare("SELECT status, error FROM social_posts WHERE pack_id = ?").all(`pck_eng_${key}`);

      at("2026-12-27T18:00:00.000Z");
      expect((await photoPostsTick(await hydrate(env), Date.now())).posted).toBe(0);
      for (const later of ["2026-12-28T18:00:00.000Z", "2026-12-30T01:00:00.000Z", "2027-01-15T18:00:00.000Z"]) {
        at(later);
        await photoPostsTick(await hydrate(env), Date.now());
        expect(of("jan-held")).toEqual([held, held, held]);
      }
      expect(of("jan-control").map((r) => (r as { status: string }).status)).toEqual(["posted", "posted", "posted"]);
      expect(FakeFacebook.posted).toHaveLength(1);
      // A late OK sends nothing either: its time has passed.
      expect(await releaseEnginePacks(env, ["jan-held"], "ops", Date.now())).toMatchObject({ released: 0 });
      expect(of("jan-held")).toEqual([held, held, held]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("an ordinary skipped post still goes back on the plan", async () => {
    await queue(undefined);
    const { id } = raw.prepare("SELECT id FROM social_posts LIMIT 1").get() as { id: string };
    await skipPost(env, id, "owner");
    await unskipPost(env, id, NOW);
    expect(raw.prepare("SELECT status FROM social_posts WHERE id = ?").get(id)).toEqual({ status: "scheduled" });
  });

  it("her OK releases only the named pieces, never a skipped post, and never a pile of late ones", async () => {
    await queue(true);
    await queue(true, "jan-other");
    const { id } = raw.prepare("SELECT id FROM social_posts WHERE pack_id = 'pck_eng_jan-held' LIMIT 1").get() as { id: string };
    await skipPost(env, id, "owner");
    expect(await releaseEnginePacks(env, ["jan-held"], "ops", NOW)).toMatchObject({ released: 2, late: [] });
    expect(count("SELECT COUNT(*) AS n FROM social_posts WHERE status = 'scheduled' AND pack_id = 'pck_eng_jan-held'")).toBe(2);
    expect(count("SELECT COUNT(*) AS n FROM social_posts WHERE status = 'skipped'")).toBe(1);
    const late = await releaseEnginePacks(env, ["jan-other"], "ops", Date.parse(SAT_EVENING) - 30 * 60_000);
    expect(late!.released).toBe(0);
    expect(late!.late).toHaveLength(3);
    expect(count("SELECT COUNT(*) AS n FROM social_posts WHERE status = 'waiting' AND pack_id = 'pck_eng_jan-other'")).toBe(3);
  });

  it("releases only through the signed door, and only for well-formed keys", async () => {
    await queue(true);
    const url = "http://w.example/api/ops/engine-release";
    const sign = (msg: string) => {
      const ts = Math.floor(Date.now() / 1000);
      return { "x-ops-timestamp": String(ts), "x-ops-signature": createHmac("sha256", SECRET).update(`${ts}.${msg}`).digest("hex") };
    };
    const send = async (body: string, headers?: Record<string, string>) => (await app.request(url, { method: "POST", body, headers }, env)).status;
    const body = JSON.stringify({ keys: ["jan-held"] });
    expect(await send(body)).toBe(401);
    expect(await send(body, sign(body))).toBe(401);
    for (const bad of ['{"keys":"jan-held"}', '{"keys":["%"]}', "{}"]) expect(await send(bad, sign(`ops:${bad}`))).toBe(400);
    expect(rows()).toEqual([held, held, held]);
    const none = '{"keys":[]}';
    expect(await send(none, sign(`ops:${none}`))).toBe(200);
  });
});
