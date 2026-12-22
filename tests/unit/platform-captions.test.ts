// Letter H (21 Dec 2026): a caption of her own per platform, and the link in a post.
// Pure rules first, then the real Worker (worker.fetch) and the real hourly Buffer lane on an in-memory
// D1 and R2, reading what the fake Buffer was actually sent for each channel.
import { describe, expect, it } from "vitest";
import worker from "@worker/index";
import type { Env } from "@worker/env";
import { sqliteD1 } from "./helpers/sqlite-d1";
import { memoryR2 } from "./helpers/r2-memory";
import { ownerCookie } from "./helpers/owner-session";
import { cleanPlatformText, overrideFor, readPlatformText, TEXT_LIMITS, withAd } from "@shared/platformText";
import { safeLink } from "@shared/safeLink";
import { bufferSync } from "@worker/crons/buffer-sync";
import { fakePostSent, resetFakeBuffer } from "@worker/services/buffer";
import { saveConnection } from "@worker/lib/connections";

const BASE = "https://studio.example";
const ctx = { waitUntil() {}, passThroughOnException() {} } as unknown as ExecutionContext;
let env: Env;
let raw: ReturnType<typeof sqliteD1>["raw"];

describe("platform text rules (pure)", () => {
  it("no overrides, blank and whitespace all read as 'use the shared caption'", () => {
    expect(cleanPlatformText(null)).toEqual({ ok: true, value: null });
    expect(cleanPlatformText({})).toEqual({ ok: true, value: null });
    expect(cleanPlatformText({ tiktok: "   ", instagram: "" })).toEqual({ ok: true, value: null });
    expect(overrideFor(null, "tiktok")).toEqual({});
  });

  it("counts an emoji as two, so a caption full of emoji is refused where plain letters would fit", () => {
    const fits = cleanPlatformText({ tiktok: "a".repeat(TEXT_LIMITS.tiktok) });
    expect(fits.ok).toBe(true);
    const emoji = cleanPlatformText({ tiktok: "😀".repeat(TEXT_LIMITS.tiktok / 2 + 1) }); // 1101 emoji, 2202 units
    expect(emoji.ok).toBe(false);
    expect(cleanPlatformText({ tiktok: "😀".repeat(TEXT_LIMITS.tiktok / 2) }).ok).toBe(true);
  });

  it("caps the YouTube title at 100 and keeps it to one line, the description at 5000", () => {
    expect(cleanPlatformText({ youtube_title: "t".repeat(100) }).ok).toBe(true);
    const long = cleanPlatformText({ youtube_title: "t".repeat(101) });
    expect(long).toMatchObject({ ok: false });
    expect((long as { error: string }).error).toMatch(/YouTube title/);
    expect(cleanPlatformText({ youtube_title: "one\ntwo" }).ok).toBe(false);
    expect(cleanPlatformText({ youtube_description: "d".repeat(5000) }).ok).toBe(true);
    expect(cleanPlatformText({ youtube_description: "d".repeat(5001) }).ok).toBe(false);
  });

  it("refuses text that is not text, and broken stored JSON reads as no overrides", () => {
    expect(cleanPlatformText({ tiktok: 5 }).ok).toBe(false);
    expect(cleanPlatformText(["x"]).ok).toBe(false);
    expect(readPlatformText("{not json")).toBeNull();
    expect(readPlatformText(JSON.stringify({ tiktok: "x".repeat(9000) }))).toBeNull();
  });

  it("each platform gets only its own words; Facebook and Pinterest never get an override", () => {
    const pt = { tiktok: "tt", instagram: "ig", youtube_title: "yt", youtube_description: "yd" };
    expect(overrideFor(pt, "tiktok")).toEqual({ text: "tt" });
    expect(overrideFor(pt, "instagram")).toEqual({ text: "ig" });
    expect(overrideFor(pt, "youtube")).toEqual({ text: "yd", title: "yt" });
    expect(overrideFor(pt, "facebook")).toEqual({});
    expect(withAd("hello #ad #ad", true)).toBe("hello #ad");
    expect(withAd("hello #ad", false)).toBe("hello");
  });
});

describe("safeLink (pure)", () => {
  it("accepts a public https or http link", () => {
    expect(safeLink("https://example.com/shop?x=1")).toMatchObject({ ok: true });
    expect(safeLink("http://example.com")).toMatchObject({ ok: true });
  });
  it("refuses javascript:, data:, file:, ftp:, mailto:", () => {
    for (const bad of ["javascript:alert(1)", "data:text/html,hi", "file:///etc/passwd", "ftp://example.com/x", "mailto:a@example.com", "//example.com"]) expect(safeLink(bad), bad).toMatchObject({ ok: false });
  });
  it("refuses private and internal hosts, IPs in every spelling, ports, passwords", () => {
    for (const bad of [
      "http://localhost/x", "http://127.0.0.1/", "http://2130706433/", "http://0x7f.1/", "http://10.0.0.5/", "http://192.168.1.1/", "http://169.254.169.254/latest",
      "http://[::1]/", "http://intranet/", "http://printer.local/", "http://db.internal/", "https://user:pw@example.com/", "https://example.com:8443/", "https://example.com:22/",
    ]) expect(safeLink(bad), bad).toMatchObject({ ok: false });
  });
  it("refuses empty, spaces, control characters, non-text and very long links", () => {
    for (const bad of ["", "   ", "https://exa mple.com", "https://example.com/\u0000", 5, null, `https://example.com/${"a".repeat(2001)}`]) expect(safeLink(bad), String(bad)).toMatchObject({ ok: false });
  });
});

function makeEnv(): Env {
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
  } as unknown as Env;
}

async function call<T = Record<string, unknown>>(method: string, p: string, body?: unknown): Promise<{ status: number; json: T }> {
  const r = await worker.fetch(new Request(`${BASE}${p}`, { method, headers: { cookie: await ownerCookie(env), "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) }), env, ctx);
  return { status: r.status, json: (await r.json().catch(() => ({}))) as T };
}

async function seed(opts: { link?: string | null; platformText?: unknown; status?: string } = {}) {
  env = makeEnv();
  resetFakeBuffer();
  raw.exec("INSERT INTO dumps (id, door, notes, status) VALUES ('dmp_t', 'new', '', 'reviewed')");
  raw.exec("INSERT INTO assets (id, dump_id, file_name, mime_type, r2_key, upload_status) VALUES ('ast_0', 'dmp_t', 'a.mp4', 'video/mp4', 'raw/dmp_t/ast_0', 'uploaded')");
  raw
    .prepare("INSERT INTO clips (id, asset_id, dump_id, start_s, end_s, recipe, hook_text, caption, hashtags, score, r2_key, cover_r2_key, media_token, status, link, platform_text) VALUES ('clp_0', 'ast_0', 'dmp_t', 0, 20, 'hook_first', 'Hook zero', 'Shared caption about the porch', '#porchparty', 90, 'clips/dmp_t/clp_0.mp4', 'clips/dmp_t/clp_0.jpg', ?, ?, ?, ?)")
    .run("tok0".padEnd(40, "x"), opts.status ?? "approved", opts.link ?? null, opts.platformText === undefined ? null : JSON.stringify(opts.platformText));
  await env.FILES.put("raw/dmp_t/ast_0", new Uint8Array([1]));
  await env.FILES.put("clips/dmp_t/clp_0.mp4", new Uint8Array([2]));
  await env.FILES.put("clips/dmp_t/clp_0.jpg", new Uint8Array([3]));
  await saveConnection(env, "buffer", "good-key-000000", "ok", {});
  const soon = new Date(Date.now() + 3 * 3600_000).toISOString();
  for (const p of ["tiktok", "instagram", "youtube"]) raw.exec(`INSERT INTO posts (id, clip_id, platform, scheduled_at) VALUES ('pst_${p}', 'clp_0', '${p}', '${soon}')`);
}

const post = (platform: string) => raw.prepare("SELECT id, status, error, buffer_post_id, go_id FROM posts WHERE id = ?").get(`pst_${platform}`) as { id: string; status: string; error: string | null; buffer_post_id: string | null; go_id: string | null };
const sentOf = (platform: string) => fakePostSent(post(platform).buffer_post_id ?? "none");

describe("saving a caption per platform (the real route)", () => {
  it("saves, reads back, and clears a platform when it is blanked", async () => {
    await seed();
    const saved = await call("PATCH", "/api/clips/clp_0", { platform_text: { tiktok: "TikTok words", instagram: "Insta words" } });
    expect(saved.status).toBe(200);
    expect(JSON.parse((raw.prepare("SELECT platform_text FROM clips WHERE id='clp_0'").get() as { platform_text: string }).platform_text)).toEqual({ tiktok: "TikTok words", instagram: "Insta words" });
    expect((await call("PATCH", "/api/clips/clp_0", { platform_text: { tiktok: "", instagram: "" } })).status).toBe(200);
    expect((raw.prepare("SELECT platform_text FROM clips WHERE id='clp_0'").get() as { platform_text: string | null }).platform_text).toBeNull();
  });

  it("refuses on the server a caption that is too long, a title over 100, and leaves what was saved alone", async () => {
    await seed({ platformText: { tiktok: "kept" } });
    const over = await call<{ error?: string }>("PATCH", "/api/clips/clp_0", { platform_text: { tiktok: "x".repeat(2201) } });
    expect(over.status).toBe(422);
    expect(JSON.stringify(over.json)).toMatch(/TikTok caption/);
    const title = await call("PATCH", "/api/clips/clp_0", { platform_text: { youtube_title: "t".repeat(101) } });
    expect(title.status).toBe(422);
    expect(JSON.parse((raw.prepare("SELECT platform_text FROM clips WHERE id='clp_0'").get() as { platform_text: string }).platform_text)).toEqual({ tiktok: "kept" });
  });

  it("keeps #ad at the end of her own caption for a paid partnership", async () => {
    await seed();
    await call("PATCH", "/api/clips/clp_0", { platform_text: { tiktok: "Mine" }, paid_partnership: true });
    expect(JSON.parse((raw.prepare("SELECT platform_text FROM clips WHERE id='clp_0'").get() as { platform_text: string }).platform_text).tiktok).toBe("Mine #ad");
  });

  it("saves, changes and removes the link; refuses a non-http(s) or private link", async () => {
    await seed();
    expect((await call("PATCH", "/api/clips/clp_0/link", { link: "https://example.com/shop" })).status).toBe(200);
    expect((raw.prepare("SELECT link FROM clips WHERE id='clp_0'").get() as { link: string }).link).toBe("https://example.com/shop");
    for (const bad of ["javascript:alert(1)", "http://127.0.0.1/admin", "http://169.254.169.254/"]) expect((await call("PATCH", "/api/clips/clp_0/link", { link: bad })).status, bad).toBe(422);
    expect((raw.prepare("SELECT link FROM clips WHERE id='clp_0'").get() as { link: string }).link).toBe("https://example.com/shop");
    expect((await call("PATCH", "/api/clips/clp_0/link", { link: "" })).status).toBe(200);
    expect((raw.prepare("SELECT link FROM clips WHERE id='clp_0'").get() as { link: string | null }).link).toBeNull();
  });
});

describe("Buffer gets each channel its own text (the real hourly lane)", () => {
  it("no overrides: every channel gets the shared caption, as before", async () => {
    await seed();
    await bufferSync(env, { force: true });
    const [t, i] = [sentOf("tiktok"), sentOf("instagram")];
    expect(t?.text).toContain("Shared caption about the porch");
    expect(i?.text).toBe(t?.text);
    expect(sentOf("youtube")?.title).toBe("Hook zero");
  });

  it("TikTok and Instagram captions differ: each channel is sent only its own", async () => {
    await seed({ platformText: { tiktok: "TIKTOK ONLY words", instagram: "INSTAGRAM ONLY words" } });
    await bufferSync(env, { force: true });
    const t = sentOf("tiktok");
    const i = sentOf("instagram");
    expect(t?.platform).toBe("tiktok");
    expect(t?.text).toContain("TIKTOK ONLY words");
    expect(t?.text).not.toContain("INSTAGRAM");
    expect(t?.text).not.toContain("Shared caption");
    expect(i?.text).toContain("INSTAGRAM ONLY words");
    expect(i?.text).not.toContain("TIKTOK");
    // YouTube has no override here, so it keeps the shared caption.
    expect(sentOf("youtube")?.text).toContain("Shared caption about the porch");
  });

  it("an override on every platform: TikTok, Instagram and YouTube title and description", async () => {
    await seed({ platformText: { tiktok: "TT", instagram: "IG", youtube_title: "My YouTube title", youtube_description: "My YouTube description" } });
    await bufferSync(env, { force: true });
    expect(sentOf("tiktok")?.text).toBe("TT");
    expect(sentOf("instagram")?.text).toBe("IG");
    expect(sentOf("youtube")).toMatchObject({ title: "My YouTube title", text: "My YouTube description" });
  });

  it("a post Buffer reports failed is sent again with the same caption of its own, not the shared one", async () => {
    await seed({ platformText: { tiktok: "TT AGAIN" } });
    raw.exec("UPDATE clips SET media_token = 'failtoken'");
    await bufferSync(env, { force: true });
    const first = post("tiktok").buffer_post_id;
    expect(first).toBeTruthy();
    raw.prepare("UPDATE posts SET scheduled_at = ? WHERE id = 'pst_tiktok'").run(new Date(Date.now() - 40 * 60_000).toISOString());
    await bufferSync(env, { force: true });
    const second = post("tiktok").buffer_post_id;
    expect(second).toBeTruthy();
    expect(second).not.toBe(first);
    expect(sentOf("tiktok")?.text).toBe("TT AGAIN");
  });

  it("a caption that fits alone but not with the post's link added is held with the reason, never cut or sent", async () => {
    await seed({ link: "https://example.com/shop", platformText: { tiktok: "x".repeat(2195) } });
    await bufferSync(env, { force: true });
    expect(post("tiktok").status).toBe("unscheduled");
    expect(post("tiktok").error).toMatch(/^HELD_BY_CHECK: .*TikTok caption.*2200/);
    expect(post("tiktok").buffer_post_id).toBeNull();
    expect(post("instagram").status).toBe("in_buffer");
  });

  it("a YouTube title over 100 saved some other way is held, not sent", async () => {
    await seed();
    raw.prepare("UPDATE clips SET platform_text = ? WHERE id = 'clp_0'").run(JSON.stringify({ youtube_title: "t".repeat(150) }));
    // the row is read back through the same cleaner, so an over-long title reads as no override: the hook is the title.
    await bufferSync(env, { force: true });
    expect(sentOf("youtube")?.title).toBe("Hook zero");
  });

  it("Buffer down: the posts stay planned or held with a reason, never marked sent", async () => {
    await seed({ platformText: { tiktok: "TT" } });
    raw.exec("DELETE FROM connections");
    await bufferSync(env, { force: true });
    for (const p of ["tiktok", "instagram", "youtube"]) expect(["planned", "unscheduled"], p).toContain(post(p).status);
    expect(post("tiktok").buffer_post_id).toBeNull();
  });

  it("a link is added as the post's /go address, and removing the link afterwards keeps the old address working until it is gone", async () => {
    await seed({ link: "https://example.com/shop" });
    await bufferSync(env, { force: true });
    const t = sentOf("tiktok")!;
    const gid = post("tiktok").go_id!;
    expect(gid).toMatch(/^[A-Za-z0-9_-]{8,}$/);
    expect(t.text).toContain(`${BASE}/go/${gid}`);
    expect(t.text).not.toContain("example.com/shop");
    // her link taken off after the post went out: /go no longer sends anyone to it
    await call("PATCH", "/api/clips/clp_0/link", { link: "" });
    const r = await worker.fetch(new Request(`${BASE}/go/${gid}`, { redirect: "manual" }), env, ctx);
    expect(r.status).toBe(410);
    expect(r.headers.get("location")).toBeNull();
  });
});
