// Photo posts end to end through the real Worker (worker/index.ts) on an in-memory D1 and R2:
// planning (heads-up lead, one per platform per day, the weekly cap), auto-post, Skip (in the app
// and from the signed email link: a skipped post NEVER goes out), the "Made with AI" label and
// platform flag, content rules re-checked at the moment of posting, the photo check gate, and a
// platform with no token waiting as a named "Connect Facebook" stop instead of failing.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as emailService from "@worker/services/email";
import worker from "@worker/index";
import type { Env } from "@worker/env";
import { sqliteD1 } from "./helpers/sqlite-d1";
import { memoryR2 } from "./helpers/r2-memory";
import { ownerCookie } from "./helpers/owner-session";
import { planPack, readSkipToken, skipToken } from "@worker/domain/photoPosts";
import { finishPack, packFromDump, photoPostsTick, photosHome } from "@worker/lib/photoPosts";
import { photoPackJob } from "@worker/jobs/photopack";
import { FakeFacebook } from "@worker/services/facebook";
import { FakePinterest } from "@worker/services/pinterest";
import { FakeBuffer, fakePostMetadata, resetFakeBuffer } from "@worker/services/buffer";
import { saveConnection } from "@worker/lib/connections";
import { hydrate } from "@worker/lib/practice";
import { parsePhotoPosts, type PhotoPostsConfig } from "@shared/photoPosts";

const BASE = "https://pnp.example";
const KEY = "YcLVEjArFviauClfN6thsYumeyr3wqfUT9D2VnMNTm0=";
const ASSETS = { fetch: async () => new Response("<!doctype html>", { headers: { "content-type": "text/html" } }) };
const ctx = { waitUntil() {}, passThroughOnException() {} } as unknown as ExecutionContext;
const CFG = { on: true, platforms: ["facebook", "instagram", "tiktok", "pinterest"], headsUpHours: 24, postHour: 11 };
const RULES = { banWords: ["insured"], blockAddresses: true, blockFaces: true, prices: [{ name: "Grand Holiday Porch", usd: 1050 }] };
const NOW = Date.parse("2026-10-22T15:00:00.000Z"); // 10 AM in Memphis
let env: Env;
let raw: ReturnType<typeof sqliteD1>["raw"];

function makeEnv(over: Partial<Env> = {}): Env {
  const d = sqliteD1();
  raw = d.raw;
  return {
    DB: d.DB,
    FILES: memoryR2().FILES,
    ASSETS,
    APP_NAME: "Demo Studio",
    OWNER_NAME: "",
    OWNER_EMAIL: "owner@studio.example",
    STUDIO_SLUG: "sample1",
    FAKE_SERVICES: "1",
    PUBLIC_BASE_URL: BASE,
    GITHUB_REPO: "",
    AUDIENCE_TIMEZONE: "America/Chicago",
    ENV_NAME: "dev",
    AUTH_MODE: "code",
    SESSION_SECRET: "s",
    SECRETS_KEY: KEY,
    JOB_SHARED_SECRET: "j",
    PHOTO_POSTS: JSON.stringify(CFG),
    CONTENT_RULES: JSON.stringify(RULES),
    ...over,
  } as unknown as Env;
}

const req = async (method: string, p: string, body?: unknown) =>
  worker.fetch(new Request(`${BASE}${p}`, { method, headers: { cookie: await ownerCookie(env), "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) }), env, ctx);

/** A pack with photos in storage, made by the photo maker's stand-in, its posts planned at NOW. */
async function readyPack(roles: ("main" | "before" | "after")[] = ["main"], privacy?: "unchecked" | "clean" | "fixed" | "blocked"): Promise<string> {
  const r = await req("POST", "/api/photos/packs", { note: "Fall front steps" });
  expect(r.status).toBe(200);
  const { id } = (await r.json()) as { id: string };
  for (const [i, role] of roles.entries()) {
    const key = `packs/${id}/in/pph_${i}`;
    await env.FILES.put(key, new Uint8Array([255, 216, 255, 0]), { httpMetadata: { contentType: "image/jpeg" } });
    raw.prepare("INSERT INTO pack_photos (id, pack_id, role, file_name, mime_type, size_bytes, r2_key, upload_status) VALUES (?, ?, ?, ?, 'image/jpeg', 4, ?, 'uploaded')").run(`pph_${id}_${i}`, id, role, `p${i}.jpg`, key);
  }
  raw.prepare("UPDATE photo_packs SET captions = ? WHERE id = ?").run(JSON.stringify(["Fall front steps, ready.", "Swipe for details.", "Made with care."]), id);
  const h = await hydrate(env);
  const result = (await photoPackJob.fakeRun!(h, "job_x", id, {})) as { privacy: { status: string } };
  if (privacy) result.privacy.status = privacy;
  const { parsePackResult } = await import("@worker/jobs/photopack");
  const p = parsePackResult(result, id);
  await finishPack(h, id, p.items, p.privacy, p.detail, NOW);
  return id;
}

const posts = () => raw.prepare("SELECT id, platform, item_kind, status, scheduled_at, caption, error FROM social_posts ORDER BY scheduled_at, platform").all() as { id: string; platform: string; item_kind: string; status: string; scheduled_at: string; caption: string; error: string | null }[];
const tick = async (at: number) => photoPostsTick(await hydrate(env), at);

beforeEach(async () => {
  env = makeEnv();
  FakeFacebook.posted = [];
  FakePinterest.pinned = [];
  resetFakeBuffer();
  await saveConnection(env, "buffer", "good-key-e2e-000", "ok", {});
});
afterEach(() => vi.unstubAllGlobals());

describe("planning (pure)", () => {
  const cfg = parsePhotoPosts(JSON.stringify(CFG)) as PhotoPostsConfig;
  it("reel day 1, photo set day 2, before/after day 3, at the post hour, never inside the heads-up lead", () => {
    const plan = planPack(NOW, cfg, "America/Chicago", ["reel", "carousel", "before_after"], new Set());
    expect(plan.filter((p) => p.kind === "reel").map((p) => p.scheduled_at)).toEqual(Array(3).fill("2026-10-23T16:00:00.000Z"));
    // Photo sets go to Instagram and TikTok too (owner, 13 Nov 2026).
    expect(plan.filter((p) => p.kind === "carousel").map((p) => [p.platform, p.scheduled_at])).toEqual([
      ["facebook", "2026-10-24T16:00:00.000Z"],
      ["instagram", "2026-10-24T16:00:00.000Z"],
      ["pinterest", "2026-10-24T16:00:00.000Z"],
      ["tiktok", "2026-10-24T16:00:00.000Z"],
    ]);
    expect(plan.filter((p) => p.kind === "before_after").every((p) => p.scheduled_at === "2026-10-25T16:00:00.000Z")).toBe(true);
    for (const p of plan) expect(Date.parse(p.scheduled_at) - NOW).toBeGreaterThanOrEqual(24 * 3_600_000);
  });
  it("one photo post per platform per day: a taken day moves to the next free one", () => {
    const plan = planPack(NOW, cfg, "America/Chicago", ["reel"], new Set(["facebook|2026-10-23"]));
    expect(plan.find((p) => p.platform === "facebook")!.scheduled_at).toBe("2026-10-24T16:00:00.000Z");
    expect(plan.find((p) => p.platform === "instagram")!.scheduled_at).toBe("2026-10-23T16:00:00.000Z");
  });
  it("a week the channel already filled to its Buffer plan is skipped", () => {
    const plan = planPack(NOW, cfg, "America/Chicago", ["reel"], new Set(), (platform, at) => platform === "tiktok" && at < "2026-10-26T05:00:00.000Z");
    expect(plan.find((p) => p.platform === "tiktok")!.scheduled_at).toBe("2026-10-26T16:00:00.000Z");
  });
  it("only the studio's platforms are planned; a studio with photo posts off plans nothing", () => {
    expect(planPack(NOW, { ...cfg, platforms: ["facebook"] }, "America/Chicago", ["reel", "carousel"], new Set()).map((p) => p.platform)).toEqual(["facebook", "facebook"]);
    expect(parsePhotoPosts(undefined).on).toBe(false);
    expect(parsePhotoPosts('{"on":false}').on).toBe(false);
  });
});

describe("the weekly limit is her Buffer plan's (owner, 11 Dec 2026), photo posts and clips together", () => {
  // A channel already holding 10 TikTok posts in the reel's week (the free plan's limit).
  const fillTikTokWeek = () => {
    raw.prepare("INSERT INTO photo_packs (id, status) VALUES ('pk_old', 'ready')").run();
    for (let i = 0; i < 10; i++) raw.prepare("INSERT INTO social_posts (id, pack_id, item_kind, platform, scheduled_at, status) VALUES (?, 'pk_old', 'reel', 'tiktok', ?, 'scheduled')").run(`sp_old_${i}`, `2026-10-20T1${i}:00:00.000Z`);
  };
  const tiktokReel = () => posts().find((p) => p.platform === "tiktok" && p.item_kind === "reel" && !p.id.startsWith("sp_old"))!;
  it("on a plan Buffer has not reported (the free plan's limit) a full week moves the post to the next week", async () => {
    fillTikTokWeek();
    await readyPack();
    expect(tiktokReel().scheduled_at >= "2026-10-26T05:00:00.000Z").toBe(true);
  });
  it("on a paid plan read from Buffer the same week still takes the post", async () => {
    await saveConnection(env, "buffer", "good-key-e2e-000", "ok", { plan: { postsPerChannel: 2000, weekly: {}, read_at: new Date(NOW).toISOString() } });
    fillTikTokWeek();
    await readyPack();
    expect(tiktokReel().scheduled_at).toBe("2026-10-23T16:00:00.000Z");
  });
});

describe("auto-post with a heads-up and Skip", () => {
  it("posts go out on their own at their time, after a heads-up email with a Skip link each", async () => {
    await readyPack();
    const planned = posts();
    expect(planned.map((p) => p.platform).sort()).toEqual(["facebook", "facebook", "instagram", "instagram", "pinterest", "tiktok", "tiktok"]);
    // Nothing before its time.
    expect((await tick(NOW + 3_600_000)).posted).toBe(0);
    // The heads-up went out a day ahead, listing each with its own signed Skip link.
    const sent = raw.prepare("SELECT kind, subject FROM emails_sent WHERE kind = 'heads_up'").all() as { subject: string }[];
    expect(sent.length).toBe(1);
    expect(planned.filter((p) => p.status === "scheduled").length).toBe(7);
    expect((raw.prepare("SELECT COUNT(*) AS n FROM social_posts WHERE heads_up_at IS NOT NULL").get() as { n: number }).n).toBeGreaterThanOrEqual(3);
    // Day 1: the reel goes to Facebook, Instagram and TikTok.
    const out = await tick(Date.parse("2026-10-23T16:05:00.000Z"));
    expect(out.posted).toBe(3);
    expect(FakeFacebook.posted.length).toBe(1);
  });

  it("each piece of a pack gets its own caption on every platform: Facebook never sends the same text twice (18 Nov 2026)", async () => {
    await readyPack(["before", "after"], "clean");
    const byPlatform = new Map<string, string[]>();
    for (const p of posts()) byPlatform.set(p.platform, [...(byPlatform.get(p.platform) ?? []), p.caption]);
    expect(byPlatform.get("facebook")!.length).toBe(3);
    for (const [, caps] of byPlatform) expect(new Set(caps).size).toBe(caps.length);
    for (const day of ["2026-10-23", "2026-10-24", "2026-10-25"]) await tick(Date.parse(`${day}T16:05:00.000Z`));
    const texts = FakeFacebook.posted.map((p) => p.text);
    expect(texts.length).toBe(3);
    expect(new Set(texts).size).toBe(3);
  });

  it("a skipped post NEVER goes out (in-app Skip)", async () => {
    await readyPack();
    const fb = posts().find((p) => p.platform === "facebook" && p.item_kind === "reel")!;
    expect((await req("POST", `/api/photos/posts/${fb.id}/skip`)).status).toBe(200);
    await tick(Date.parse("2026-10-23T16:05:00.000Z"));
    await tick(Date.parse("2026-10-30T16:05:00.000Z"));
    expect(FakeFacebook.posted.filter((p) => p.kind === "video")).toEqual([]);
    expect(posts().find((p) => p.id === fb.id)!.status).toBe("skipped");
    // A second Skip, or a Skip after it went out, says so in plain words.
    expect((await req("POST", `/api/photos/posts/${fb.id}/skip`)).status).toBe(409);
  });

  it("Undo skip puts it back on with a fresh heads-up", async () => {
    await readyPack();
    const fb = posts().find((p) => p.platform === "facebook" && p.item_kind === "reel")!;
    await req("POST", `/api/photos/posts/${fb.id}/skip`);
    expect((await req("POST", `/api/photos/posts/${fb.id}/unskip`)).status).toBe(200);
    expect(posts().find((p) => p.id === fb.id)!.status).toBe("scheduled");
  });

  it("the email Skip link only SHOWS on open (mail scanners) and skips on the button; a forged link does nothing", async () => {
    await readyPack();
    const fb = posts().find((p) => p.platform === "facebook")!;
    const token = await skipToken(env.SESSION_SECRET, fb.id);
    expect(await readSkipToken(env.SESSION_SECRET, token)).toBe(fb.id);
    const shown = await worker.fetch(new Request(`${BASE}/skip/${token}`), env, ctx);
    expect(shown.status).toBe(200);
    expect(await shown.text()).toContain("Yes, skip it");
    expect(posts().find((p) => p.id === fb.id)!.status).toBe("scheduled");
    const forged = await worker.fetch(new Request(`${BASE}/skip/${fb.id}.0000000000000000000000000000000`, { method: "POST" }), env, ctx);
    expect(forged.status).toBe(404);
    expect(posts().find((p) => p.id === fb.id)!.status).toBe("scheduled");
    const done = await worker.fetch(new Request(`${BASE}/skip/${token}`, { method: "POST" }), env, ctx);
    expect(done.status).toBe(200);
    expect(posts().find((p) => p.id === fb.id)!.status).toBe("skipped");
    await tick(Date.parse("2026-10-24T17:00:00.000Z"));
    expect(FakeFacebook.posted.filter((p) => p.kind === "video")).toEqual([]);
  });
});

describe("Made with AI", () => {
  it("an AI-moved video carries the label on Facebook and the platform flag through Buffer; a plain photo set does not", async () => {
    await readyPack();
    await tick(Date.parse("2026-10-23T16:05:00.000Z"));
    await tick(Date.parse("2026-10-24T16:05:00.000Z"));
    const video = FakeFacebook.posted.find((p) => p.kind === "video")!;
    const photos = FakeFacebook.posted.find((p) => p.kind === "photos")!;
    expect(video.text).toMatch(/Made with AI$/);
    expect(photos.text).not.toMatch(/Made with AI/);
    const ig = raw.prepare("SELECT external_id FROM social_posts WHERE platform = 'instagram' AND status = 'posted'").get() as { external_id: string };
    expect(fakePostMetadata(ig.external_id)).toMatchObject({ instagram: { isAiGenerated: true } });
  });
});

describe("content rules are checked again at the moment of posting", () => {
  it("a caption that says insured is refused on edit and HELD if it got in any other way", async () => {
    await readyPack();
    const fb = posts().find((p) => p.platform === "facebook" && p.item_kind === "reel")!;
    const r = await req("PATCH", `/api/photos/posts/${fb.id}`, { caption: "Fully insured porch team" });
    expect(r.status).toBe(422);
    expect(((await r.json()) as { problems: string[] }).problems[0]).toMatch(/insured/);
    // Written straight into the table (an old row, a bug): the send-time check still stops it.
    raw.prepare("UPDATE social_posts SET caption = 'We are insured. Grand Holiday Porch $900 at 12 Elm St' WHERE id = ?").run(fb.id);
    await tick(Date.parse("2026-10-23T16:05:00.000Z"));
    const after = posts().find((p) => p.id === fb.id)!;
    expect(after.status).toBe("held");
    expect(FakeFacebook.posted.filter((p) => p.kind === "video")).toEqual([]);
  });

  it("a photo the check could not make safe never posts; an unchecked one waits when face/address rules are on", async () => {
    await readyPack(["main"], "blocked");
    await tick(Date.parse("2026-10-23T16:05:00.000Z"));
    expect(posts().filter((p) => p.item_kind === "reel").every((p) => p.status === "held")).toBe(true);
    expect(FakeFacebook.posted).toEqual([]);
  });

  it("an unchecked photo waits for the photo check (rules on)", async () => {
    await readyPack(["main"], "unchecked");
    await tick(Date.parse("2026-10-23T16:05:00.000Z"));
    const reel = posts().filter((p) => p.item_kind === "reel");
    expect(reel.every((p) => p.status === "waiting" && p.error === "photo-check")).toBe(true);
  });

  it("a studio without rules (Hadiyah) is not held by them", async () => {
    env = makeEnv({ CONTENT_RULES: undefined });
    await saveConnection(env, "buffer", "good-key-e2e-000", "ok", {});
    await readyPack();
    const fb = posts().find((p) => p.platform === "facebook" && p.item_kind === "reel")!;
    expect((await req("PATCH", `/api/photos/posts/${fb.id}`, { caption: "We are insured, $5" })).status).toBe(200);
  });
});

describe("a platform with no token is a named stop; its posts wait, never fail", () => {
  it("practice studio: Connect Facebook / Pinterest / Buffer are listed, posts wait, nothing is called", async () => {
    env = makeEnv({ FAKE_SERVICES: "0" });
    vi.stubGlobal("fetch", async () => {
      throw new Error("no vendor may be called without a token");
    });
    const id = await (async () => {
      const r = await req("POST", "/api/photos/packs", { note: "" });
      return ((await r.json()) as { id: string }).id;
    })();
    raw.prepare("INSERT INTO pack_photos (id, pack_id, role, file_name, mime_type, size_bytes, r2_key, upload_status) VALUES ('pph_a', ?, 'main', 'a.jpg', 'image/jpeg', 4, 'k', 'uploaded')").run(id);
    await finishPack(await hydrate(env), id, [{ kind: "reel", r2_key: `packs/${id}/out/reel.mp4`, cover_r2_key: null, images: [] }], "clean", {}, NOW);
    await tick(Date.parse("2026-10-23T16:05:00.000Z"));
    const ps = posts();
    expect(ps.length).toBe(3);
    expect(ps.every((p) => p.status === "waiting")).toBe(true);
    expect(ps.find((p) => p.platform === "facebook")!.error).toBe("connect:facebook");
    const home = await photosHome(await hydrate(env));
    expect(home.stops.map((s) => s.label)).toEqual(["Connect Facebook", "Connect Instagram", "Connect TikTok", "Connect Pinterest"]);
    expect(home.upcoming.find((p) => p.platform === "facebook")!.line).toMatch(/Waiting: Connect Facebook/);
    expect(home.upcoming.find((p) => p.platform === "facebook")!.connect).toBe("facebook");
  });

  it("no heads-up is sent for posts that cannot go out (platform not connected): the owner is never told they are going", async () => {
    env = makeEnv({ FAKE_SERVICES: "0" });
    vi.stubGlobal("fetch", async () => {
      throw new Error("no vendor may be called without a token");
    });
    const r = await req("POST", "/api/photos/packs", { note: "" });
    const id = ((await r.json()) as { id: string }).id;
    raw.prepare("INSERT INTO pack_photos (id, pack_id, role, file_name, mime_type, size_bytes, r2_key, upload_status) VALUES ('pph_b', ?, 'main', 'a.jpg', 'image/jpeg', 4, 'k', 'uploaded')").run(id);
    await finishPack(await hydrate(env), id, [{ kind: "reel", r2_key: `packs/${id}/out/reel.mp4`, cover_r2_key: null, images: [] }], "clean", {}, NOW);
    const out = await tick(NOW + 3_600_000);
    expect(out.headsUp).toBe(0);
    expect((raw.prepare("SELECT COUNT(*) AS n FROM emails_sent WHERE kind = 'heads_up'").get() as { n: number }).n).toBe(0);
    expect((raw.prepare("SELECT COUNT(*) AS n FROM social_posts WHERE heads_up_at IS NOT NULL").get() as { n: number }).n).toBe(0);
  });

  it("a studio with photo posts off still takes a new set (it is never a dead end)", async () => {
    env = makeEnv({ PHOTO_POSTS: undefined });
    const r = await req("POST", "/api/photos/packs", { note: "" });
    expect(r.status).toBe(200);
    expect(((await r.json()) as { id: string }).id).toMatch(/^pck_/);
  });
});

describe("photo uploads", () => {
  it("accepts JPG, PNG and iPhone HEIC (even with no type: the app sends application/octet-stream), refuses a video", async () => {
    const { id } = (await (await req("POST", "/api/photos/packs", { note: "" })).json()) as { id: string };
    for (const [fileName, mimeType] of [["a.jpg", "image/jpeg"], ["b.png", "image/png"], ["c.HEIC", "image/heic"], ["d.heic", "application/octet-stream"]]) {
      const r = await req("POST", "/api/uploads/start", { kind: "photo", parentId: id, fileName, size: 1000, mimeType });
      expect(r.status, fileName).toBe(200);
    }
    const bad = await req("POST", "/api/uploads/start", { kind: "photo", parentId: id, fileName: "v.mp4", size: 1000, mimeType: "video/mp4" });
    expect(bad.status).toBe(422);
    const heic = raw.prepare("SELECT mime_type FROM pack_photos WHERE file_name = 'd.heic'").get() as { mime_type: string };
    expect(heic.mime_type).toBe("image/heic");
  });
});

describe("test heads-up: the host developer only, to the developer's own address", () => {
  it("the developer login sends a test for one pack to DEVELOPER_EMAIL, never the owner, and marks nothing", async () => {
    env = makeEnv({ OWNER_EMAIL: "dev@host.example", DEVELOPER_EMAIL: "dev@host.example" } as Partial<Env>);
    await saveConnection(env, "buffer", "good-key-e2e-000", "ok", {});
    const id = await readyPack();
    raw.prepare("INSERT INTO settings (key, value) VALUES ('owner_email', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(JSON.stringify("valerie@owner.example"));
    const r = await req("POST", `/api/photos/packs/${id}/heads-up-test`);
    expect(r.status).toBe(200);
    expect(await r.json()).toMatchObject({ ok: true, posts: 7 });
    const sent = raw.prepare("SELECT to_email, subject FROM emails_sent WHERE kind = 'heads_up'").all() as { to_email: string; subject: string }[];
    expect(sent).toHaveLength(1);
    expect(sent[0].to_email).toContain("dev@host.example");
    expect(sent[0].to_email).not.toContain("valerie");
    expect(sent[0].subject).toMatch(/^\[Test\] Going out soon: 7 posts/);
    expect((raw.prepare("SELECT COUNT(*) AS n FROM social_posts WHERE heads_up_at IS NOT NULL").get() as { n: number }).n).toBe(0);
  });

  it("anyone else gets 403 and nothing is sent", async () => {
    env = makeEnv({ DEVELOPER_EMAIL: "dev@host.example" } as Partial<Env>);
    await saveConnection(env, "buffer", "good-key-e2e-000", "ok", {});
    const id = await readyPack();
    const r = await req("POST", `/api/photos/packs/${id}/heads-up-test`);
    expect(r.status).toBe(403);
    expect((raw.prepare("SELECT COUNT(*) AS n FROM emails_sent WHERE kind = 'heads_up'").get() as { n: number }).n).toBe(0);
  });
});

describe("AI-edited photos carry the label on every piece (owner's word 22 Oct 2026)", () => {
  it("a set ticked 'edited with AI' labels the photo set too; an unticked set labels only the moved videos", async () => {
    const make = async (ai: boolean) => {
      const r = await req("POST", "/api/photos/packs", { note: "", ai_edited: ai });
      const { id } = (await r.json()) as { id: string };
      raw.prepare("INSERT INTO pack_photos (id, pack_id, role, file_name, mime_type, size_bytes, r2_key, upload_status) VALUES (?, ?, 'main', 'a.jpg', 'image/jpeg', 4, 'k', 'uploaded')").run(`pph_ai_${ai}`, id);
      const o = `packs/${id}/out/`;
      await finishPack(await hydrate(env), id, [{ kind: "reel", r2_key: `${o}reel.mp4`, cover_r2_key: null, images: [] }, { kind: "carousel", r2_key: null, cover_r2_key: null, images: [`${o}photo-1.jpg`] }], "clean", {}, NOW);
      return Object.fromEntries((raw.prepare("SELECT kind, ai_made FROM pack_items WHERE pack_id = ?").all(id) as { kind: string; ai_made: number }[]).map((x) => [x.kind, x.ai_made]));
    };
    expect(await make(true)).toEqual({ reel: 1, carousel: 1 });
    expect(await make(false)).toEqual({ reel: 1, carousel: 0 });
  });

  it("the tick can change until the posts are made", async () => {
    const r = await req("POST", "/api/photos/packs", { note: "" });
    const { id } = (await r.json()) as { id: string };
    expect((await req("PATCH", `/api/photos/packs/${id}`, { note: "", ai_edited: true })).status).toBe(200);
    expect((raw.prepare("SELECT ai_edited FROM photo_packs WHERE id = ?").get(id) as { ai_edited: number }).ai_edited).toBe(1);
  });
});

describe("a photo set's card picture is one the browser can show (22 Oct 2026: a HEIC showed broken)", () => {
  it("made cover first; else the first JPEG/PNG/WebP upload; a HEIC alone gives none", async () => {
    const { packThumb } = await import("@worker/lib/photoPosts");
    expect(packThumb("pk", [{ id: "a", mime_type: "image/heic" }, { id: "b", mime_type: "image/jpeg" }], "https://x/media/p/t/img/0")).toBe("https://x/media/p/t/img/0");
    expect(packThumb("pk", [{ id: "a", mime_type: "image/heic" }, { id: "b", mime_type: "image/jpeg" }], null)).toBe("/api/photos/pk/photo/b");
    expect(packThumb("pk", [{ id: "a", mime_type: "image/heic" }], null)).toBeNull();
  });

  it("a made pack's card uses the checked picture, never the raw upload", async () => {
    const id = await readyPack();
    const r = await req("GET", `/api/photos/packs/${id}`);
    const v = (await r.json()) as { thumb_url: string | null };
    expect(v.thumb_url).toMatch(/\/media\/p\//);
  });
});


// One Add screen (owner, 13 Nov 2026): photos added with videos become a photo set by themselves.
describe("photos added on the Add screen", () => {
  const seed = async (files: [string, string][]) => {
    raw.exec("INSERT INTO dumps (id, door, notes, status) VALUES ('dmp_a', 'new', 'Fall porch for the Lees', 'cutting')");
    for (const [name, mime] of files) {
      const key = `raw/dmp_a/${name}`;
      await env.FILES.put(key, new Uint8Array([1, 2, 3]));
      raw.prepare("INSERT INTO assets (id, dump_id, file_name, mime_type, size_bytes, r2_key, upload_status) VALUES (?, 'dmp_a', ?, ?, 3, ?, 'uploaded')").run(`ast_${name}`, name, mime, key);
    }
  };
  const packPhotos = () => raw.prepare("SELECT role, file_name, r2_key FROM pack_photos ORDER BY file_name").all() as { role: string; file_name: string; r2_key: string }[];

  it("the photos (never the videos) are copied into one photo set and sent to be made", async () => {
    await seed([["a.jpg", "image/jpeg"], ["b.png", "image/png"], ["clip.mp4", "video/mp4"]]);
    const sent: string[] = [];
    const n = await packFromDump(env, "dmp_a", async (_e, packId) => (sent.push(packId), { dispatched: true, error: null }));
    expect(n).toBe(2);
    const rows = packPhotos();
    expect(rows.map((r) => r.file_name)).toEqual(["a.jpg", "b.png"]);
    expect(rows.every((r) => r.role === "main")).toBe(true);
    // copies: the set owns its own files, the upload keeps the originals
    for (const r of rows) expect(await env.FILES.get(r.r2_key)).not.toBeNull();
    expect(await env.FILES.get("raw/dmp_a/a.jpg")).not.toBeNull();
    expect(sent).toHaveLength(1);
    expect((raw.prepare("SELECT note FROM photo_packs WHERE id = ?").get(sent[0]) as { note: string }).note).toBe("Fall porch for the Lees");
  });

  it("one file named before and one named after make a before/after pair", async () => {
    await seed([["porch-before.jpg", "image/jpeg"], ["porch-AFTER.jpg", "image/jpeg"], ["wide.jpg", "image/jpeg"]]);
    await packFromDump(env, "dmp_a", async () => ({ dispatched: true, error: null }));
    expect(Object.fromEntries(packPhotos().map((r) => [r.file_name, r.role]))).toEqual({ "porch-before.jpg": "before", "porch-AFTER.jpg": "after", "wide.jpg": "main" });
  });

  it("videos only: no photo set, nothing sent; a studio with photo posts off still makes the set (it waits in Review)", async () => {
    await seed([["clip.mp4", "video/mp4"]]);
    const dispatch = vi.fn(async () => ({ dispatched: true, error: null }));
    expect(await packFromDump(env, "dmp_a", dispatch)).toBe(0);
    expect(dispatch).not.toHaveBeenCalled();
    raw.exec("DELETE FROM assets; DELETE FROM dumps");
    await seed([["a.jpg", "image/jpeg"]]);
    expect(await packFromDump({ ...env, PHOTO_POSTS: undefined } as Env, "dmp_a", dispatch)).toBe(1);
    expect(dispatch).toHaveBeenCalledTimes(1);
    expect(packPhotos()).toHaveLength(1);
  });
});

// Facebook through Buffer (owner, 13 Nov 2026): with no Page token of her own, a Facebook photo post
// goes out through Buffer, where her Page is already added: no developer tools. The real Buffer
// client against a stand-in Buffer, so the exact request is proven (developers.buffer.com: images as
// assets [{ image: { url } }], FacebookPostMetadataInput.type required).
describe("Facebook through Buffer", () => {
  const live = async (withPage: boolean) => {
    env = makeEnv({ FAKE_SERVICES: "0", PHOTO_POSTS: JSON.stringify({ ...CFG, platforms: ["facebook"] }) } as Partial<Env>);
    await saveConnection(env, "buffer", "live-buffer-key-0001", "ok", {});
    const created: Record<string, unknown>[] = [];
    vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
      if (!String(url).startsWith("https://api.buffer.com")) return new Response("{}", { status: 200 });
      const body = JSON.parse(String(init?.body ?? "{}")) as { query: string; variables?: { input?: Record<string, unknown> } };
      if (body.query.includes("account")) return Response.json({ data: { account: { id: "acc", organizations: [{ id: "org1", name: "PnP" }] } } });
      if (body.query.includes("channels"))
        return Response.json({ data: { channels: withPage ? [{ id: "fbch1", name: "pnp", service: "facebook", displayName: "Porch & Party", isDisconnected: false, isQueuePaused: false, serviceId: null, externalLink: null }] : [] } });
      if (body.query.includes("createPost")) {
        created.push(body.variables!.input!);
        return Response.json({ data: { createPost: { post: { id: "bufpost1" } } } });
      }
      return Response.json({ data: { posts: { edges: [] } } });
    });
    return created;
  };

  it("a photo set goes to her Page through Buffer: every image in order, as a Facebook post", async () => {
    const created = await live(true);
    await readyPack(["main", "main", "main"], "clean");
    await tick(Date.parse("2026-10-24T16:05:00.000Z")); // day 2: the photo set
    const fb = created.filter((c) => c.channelId === "fbch1");
    expect(fb.length).toBeGreaterThanOrEqual(1);
    const set = fb.find((c) => (c.assets as { image?: unknown }[]).every((a) => a.image));
    expect(set).toBeTruthy();
    expect((set!.assets as { image: { url: string } }[]).length).toBeGreaterThanOrEqual(2);
    for (const a of set!.assets as { image: { url: string } }[]) expect(a.image.url).toMatch(/^https:\/\/pnp\.example\/media\/p\//);
    expect(set!.metadata).toEqual({ facebook: { type: "post" } });
    // Buffer refuses a time that is not in the future (14 Nov 2026): every post is handed over ahead of now.
    for (const c of created) expect(Date.parse(String(c.dueAt))).toBeGreaterThan(Date.now());
    const row = posts().find((p) => p.platform === "facebook" && p.item_kind === "carousel")!;
    expect(row.status).toBe("posted");
  });

  it("with no Page in Buffer either, Facebook posts wait as Connect Facebook and nothing is sent", async () => {
    const created = await live(false);
    await readyPack(["main", "main"], "clean");
    await tick(Date.parse("2026-10-24T16:05:00.000Z"));
    expect(created).toEqual([]);
    expect(posts().filter((p) => p.platform === "facebook").every((p) => p.status !== "posted")).toBe(true);
    expect(posts().some((p) => p.platform === "facebook" && p.status === "waiting")).toBe(true);
  });
});

// Photo sets on Instagram and TikTok (owner, 13 Nov 2026): through Buffer as photos, never held as
// "videos only". Buffer reference: Instagram type carousel (post for one), TikTok photo posts carry a title.
describe("photo sets on Instagram and TikTok", () => {
  it("each goes out as photos: Instagram a carousel, TikTok a photo post with a title", async () => {
    env = makeEnv({ FAKE_SERVICES: "0", PHOTO_POSTS: JSON.stringify({ ...CFG, platforms: ["instagram", "tiktok"] }) } as Partial<Env>);
    await saveConnection(env, "buffer", "live-buffer-key-0002", "ok", {});
    const created: Record<string, unknown>[] = [];
    vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
      if (!String(url).startsWith("https://api.buffer.com")) return new Response("{}", { status: 200 });
      const body = JSON.parse(String(init?.body ?? "{}")) as { query: string; variables?: { input?: Record<string, unknown> } };
      if (body.query.includes("account")) return Response.json({ data: { account: { id: "acc", organizations: [{ id: "org1", name: "PnP" }] } } });
      if (body.query.includes("channels"))
        return Response.json({
          data: {
            channels: [
              { id: "igch", name: "pnp", service: "instagram", displayName: "@pnp", isDisconnected: false, isQueuePaused: false, serviceId: null, externalLink: null },
              { id: "ttch", name: "pnp", service: "tiktok", displayName: "@pnp", isDisconnected: false, isQueuePaused: false, serviceId: null, externalLink: null },
            ],
          },
        });
      if (body.query.includes("createPost")) {
        created.push(body.variables!.input!);
        return Response.json({ data: { createPost: { post: { id: `bp${created.length}` } } } });
      }
      return Response.json({ data: { posts: { edges: [] } } });
    });
    await readyPack(["main", "main", "main"], "clean");
    await tick(Date.parse("2026-10-24T16:05:00.000Z")); // day 2: the photo set
    const photos = created.filter((c) => (c.assets as { image?: unknown }[]).every((a) => a.image));
    const ig = photos.find((c) => c.channelId === "igch")!;
    const tt = photos.find((c) => c.channelId === "ttch")!;
    expect((ig.assets as unknown[]).length).toBeGreaterThanOrEqual(2);
    expect(ig.metadata).toEqual({ instagram: { type: "carousel", shouldShareToFeed: true } });
    for (const c of created) expect(Date.parse(String(c.dueAt))).toBeGreaterThan(Date.now());
    expect((tt.metadata as { tiktok: { title: string } }).tiktok.title.length).toBeGreaterThan(0);
    const sets = posts().filter((p) => p.item_kind === "carousel");
    expect(sets.map((p) => [p.platform, p.status]).sort()).toEqual([["instagram", "posted"], ["tiktok", "posted"]]);
  });
});

// Released posts are spread out (14 Nov 2026: Porch & Party's 7 waiting Facebook posts were all
// released to the same minute when her Page showed up in Buffer).
describe("posts released after waiting", () => {
  it("each platform's released posts go out on different days, at the post hour, after the heads-up lead", async () => {
    const { replanWaiting } = await import("@worker/lib/photoPosts");
    await readyPack(["main", "main", "main"], "clean");
    raw.exec("UPDATE social_posts SET status = 'waiting', error = 'connect:' || platform");
    const before = posts().length;
    expect(before).toBeGreaterThanOrEqual(4);
    const n = await replanWaiting(env, NOW);
    expect(n).toBe(before);
    const rows = posts();
    for (const platform of new Set(rows.map((r) => r.platform))) {
      const days = rows.filter((r) => r.platform === platform).map((r) => r.scheduled_at.slice(0, 10));
      expect(new Set(days).size, `${platform}: ${days.join(", ")}`).toBe(days.length);
    }
    for (const r of rows) expect(Date.parse(r.scheduled_at)).toBeGreaterThanOrEqual(NOW + CFG.headsUpHours * 3_600_000);
  });
});

// Photo sets in every studio (owner, 21 Dec 2026): where photo posts are not switched on, each piece
// waits in Review for her OK. It never posts or emails a heads-up without it.
describe("review mode: photo posts not switched on for this studio", () => {
  const off = () => (env = makeEnv({ PHOTO_POSTS: undefined }));
  const review = async () => ((await (await req("GET", "/api/photos/review")).json()) as { posts: { id: string; needs_ok: boolean; platform: string }[] }).posts;

  it("a photo set builds its pieces, all waiting for her OK, with no heads-up and nothing sent", async () => {
    off();
    await saveConnection(env, "buffer", "good-key-e2e-000", "ok", {});
    await readyPack(["main"]);
    const rows = posts();
    expect(rows.length).toBeGreaterThanOrEqual(3);
    expect(rows.every((p) => p.status === "waiting" && p.error === "review")).toBe(true);
    const out = await tick(NOW + 30 * 86_400_000);
    expect(out).toMatchObject({ headsUp: 0, posted: 0 });
    expect(posts().every((p) => p.status === "waiting")).toBe(true);
    expect((raw.prepare("SELECT COUNT(*) AS n FROM emails_sent").get() as { n: number }).n).toBe(0);
    expect((await review()).every((p) => p.needs_ok)).toBe(true);
  });

  it("Approve sends one piece at its time with no heads-up email; the others stay waiting", async () => {
    off();
    await readyPack(["main"]);
    const [first] = await review();
    const r = await req("POST", `/api/photos/posts/${first.id}/approve`);
    expect(r.status).toBe(200);
    const now = Date.now();
    raw.prepare("UPDATE social_posts SET scheduled_at = ? WHERE id = ?").run(new Date(now - 1000).toISOString(), first.id);
    await tick(now);
    const rows = posts();
    expect(rows.find((p) => p.id === first.id)!.status).not.toBe("waiting");
    expect(rows.filter((p) => p.id !== first.id).every((p) => p.status === "waiting" && p.error === "review")).toBe(true);
    expect((raw.prepare("SELECT COUNT(*) AS n FROM emails_sent WHERE kind = 'heads_up'").get() as { n: number }).n).toBe(0);
  });

  it("only a piece waiting for her OK can be approved (not skipped, held, failed or posted ones)", async () => {
    off();
    await readyPack(["main"]);
    const [a, b] = await review();
    await req("POST", `/api/photos/posts/${a.id}/skip`);
    expect((await req("POST", `/api/photos/posts/${a.id}/approve`)).status).toBe(409);
    raw.prepare("UPDATE social_posts SET status = 'failed', error = 'x' WHERE id = ?").run(b.id);
    expect((await req("POST", `/api/photos/posts/${b.id}/approve`)).status).toBe(409);
  });

  it("No thanks, then Undo skip, returns the piece to Review; it never goes straight to posting", async () => {
    off();
    await readyPack(["main"]);
    const [a] = await review();
    await req("POST", `/api/photos/posts/${a.id}/skip`);
    expect((await review()).some((p) => p.id === a.id)).toBe(false);
    expect((await req("POST", `/api/photos/posts/${a.id}/unskip`)).status).toBe(200);
    const row = posts().find((p) => p.id === a.id)!;
    expect([row.status, row.error]).toEqual(["waiting", "review"]);
  });

  it("a failed piece retried goes back to Review for her OK, not to the plan", async () => {
    off();
    await readyPack(["main"]);
    const [a] = await review();
    raw.prepare("UPDATE social_posts SET status = 'failed', error = 'x' WHERE id = ?").run(a.id);
    expect((await req("POST", `/api/photos/posts/${a.id}/retry`)).status).toBe(200);
    const row = posts().find((p) => p.id === a.id)!;
    expect([row.status, row.error]).toEqual(["waiting", "review"]);
  });

  it("the Photos screen is never the old dead end, and no screen says ask your helper", async () => {
    off();
    const home = (await (await req("GET", "/api/photos")).json()) as { on: boolean; off_line: string | null };
    expect(home.off_line).toBeNull();
    expect(JSON.stringify(home)).not.toMatch(/helper/i);
    const up = await req("POST", "/api/uploads", { kind: "photo", fileName: "a.jpg", mimeType: "image/jpeg", size: 10, parentId: "none" });
    expect(((await up.json()) as { error?: string }).error ?? "").not.toMatch(/not part of this studio/);
  });

  it("Home and the badge count photo pieces waiting for her OK", async () => {
    off();
    await readyPack(["main"]);
    const home = (await (await req("GET", "/api/home")).json()) as { waiting: { clips: number } };
    expect(home.waiting.clips).toBe((await review()).length);
  });

  it("where photo posts ARE switched on nothing changes: planned as scheduled, with a heads-up", async () => {
    await readyPack(["main"]);
    expect(posts().every((p) => p.status === "scheduled" && p.error === null)).toBe(true);
    expect((await review()).length).toBe(0);
    const out = await tick(NOW + 3_600_000);
    expect(out.headsUp).toBeGreaterThan(0);
  });

  it("a malformed PHOTO_POSTS is treated as off: pieces wait for her OK", async () => {
    env = makeEnv({ PHOTO_POSTS: "{not json" });
    await readyPack(["main"]);
    expect(posts().every((p) => p.status === "waiting" && p.error === "review")).toBe(true);
  });
});

describe("the photo going-out-soon notice is never held in the digest", () => {
  it("with the one-email-a-day digest on, the heads-up still goes out on its own, now, and no digest line is made for it", async () => {
    env = makeEnv({ UPGRADES: JSON.stringify({ emailDigest: true }) });
    await saveConnection(env, "buffer", "good-key-e2e-000", "ok", {});
    await readyPack();
    await tick(NOW + 3_600_000);
    const sent = raw.prepare("SELECT provider_id FROM emails_sent WHERE kind = 'heads_up'").all() as { provider_id: string }[];
    expect(sent.length).toBe(1);
    expect(sent[0].provider_id.startsWith("digest_")).toBe(false);
    expect((raw.prepare("SELECT COUNT(*) AS n FROM digest_items WHERE kind = 'heads_up'").get() as { n: number }).n).toBe(0);
  });
  it("a notice that failed to send is not marked as sent: the next tick tries again", async () => {
    env = makeEnv();
    await saveConnection(env, "buffer", "good-key-e2e-000", "ok", {});
    await readyPack();
    const send = vi.spyOn(emailService, "sendEmail").mockResolvedValue({ ok: false, providerId: null, error: "Resend is not connected." });
    await tick(NOW + 3_600_000);
    expect(send).toHaveBeenCalled(); // the notice was tried, and failed
    send.mockRestore();
    expect((raw.prepare("SELECT COUNT(*) AS n FROM social_posts WHERE status = 'scheduled'").get() as { n: number }).n).toBeGreaterThan(0); // there was something to tell
    expect((raw.prepare("SELECT COUNT(*) AS n FROM social_posts WHERE heads_up_at IS NOT NULL").get() as { n: number }).n).toBe(0);
    expect((raw.prepare("SELECT COUNT(*) AS n FROM emails_sent WHERE kind = 'heads_up'").get() as { n: number }).n).toBe(0);
  });
});

describe("a photo post Buffer never answered", () => {
  it("is found on the retry, not sent a second time", async () => {
    await readyPack();
    const tiktok = posts().find((p) => p.platform === "tiktok")!;
    raw.prepare("UPDATE social_posts SET status = 'skipped' WHERE id <> ?").run(tiktok.id);
    const send = FakeBuffer.prototype.createPost;
    const made = vi.spyOn(FakeBuffer.prototype, "createPost").mockImplementationOnce(async function (this: FakeBuffer, input) {
      await send.call(this, input);
      return { ok: false, id: null, error: "Buffer did not answer.", unanswered: true };
    });
    const row = () => raw.prepare("SELECT status, external_id, error, scheduled_at, create_unanswered FROM social_posts WHERE id = ?").get(tiktok.id) as { status: string; external_id: string | null; error: string | null; scheduled_at: string; create_unanswered: string | null };
    await tick(NOW + 3_600_000);
    await tick(Date.parse(row().scheduled_at) + 60_000);
    expect(row()).toMatchObject({ status: "failed" });
    expect(row().error).toMatch(/do not know if it has this post/);
    expect(row().create_unanswered).not.toBeNull();

    expect((await req("POST", `/api/photos/posts/${tiktok.id}/retry`)).status).toBe(200);
    // Scheduled again but not settled: new words would be saved while the old copy goes out.
    const edit = await req("PATCH", `/api/photos/posts/${tiktok.id}`, { caption: "New words for the steps." });
    expect(edit.status).toBe(422);
    expect(((await edit.json()) as { problems: string[] }).problems[0]).toMatch(/did not answer/);
    await tick(Date.parse(row().scheduled_at) - 3_600_000);
    await tick(Date.parse(row().scheduled_at) + 60_000);
    expect(made).toHaveBeenCalledTimes(1);
    expect(row()).toMatchObject({ status: "posted", create_unanswered: null });
    expect(row().external_id).toMatch(/^fake_post_/);
    vi.restoreAllMocks();
  });

  it.each([true, false])("with other words in Buffer, photo posts on=%s: her 'not mine' plans it again, or puts it in Review, and says which", async (on) => {
    await readyPack();
    const tiktok = posts().find((p) => p.platform === "tiktok")!;
    raw.prepare("UPDATE social_posts SET status = 'skipped' WHERE id <> ?").run(tiktok.id);
    const send = FakeBuffer.prototype.createPost;
    const made = vi.spyOn(FakeBuffer.prototype, "createPost").mockImplementationOnce(async function (this: FakeBuffer, input) {
      await send.call(this, { ...input, text: `${input.text} (changed)` });
      return { ok: false, id: null, error: "Buffer did not answer.", unanswered: true };
    });
    const row = () => raw.prepare("SELECT status, scheduled_at, create_unanswered FROM social_posts WHERE id = ?").get(tiktok.id) as { status: string; scheduled_at: string; create_unanswered: string | null };
    await tick(NOW + 3_600_000);
    await tick(Date.parse(row().scheduled_at) + 60_000);
    expect(await (await req("GET", `/api/posts/item/${tiktok.id}`)).json()).toMatchObject({ held: true });
    const look = (await (await req("GET", `/api/posts/item/${tiktok.id}/buffer`)).json()) as { result: string; posts: { id: string }[] };
    expect(look.result).toBe("other");
    if (!on) env = { ...env, PHOTO_POSTS: undefined } as Env;
    const answer = await req("POST", `/api/posts/item/${tiktok.id}/not-mine`, { seen: look.posts.map((p) => p.id) });
    expect(answer.status).toBe(200);
    expect(await answer.json()).toMatchObject({ said: expect.stringMatching(on ? /Planned again/ : /Review/) });
    expect(row()).toMatchObject({ status: on ? "scheduled" : "waiting", create_unanswered: null });
    if (!on) return void vi.restoreAllMocks();
    await tick(Date.parse(row().scheduled_at) - 3_600_000);
    await tick(Date.parse(row().scheduled_at) + 60_000);
    expect(made).toHaveBeenCalledTimes(2);
    expect(row().status).toBe("posted");
    vi.restoreAllMocks();
  });
});
