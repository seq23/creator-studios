// The owner's stop switches in Boss OS, on the studio's side (worker/lib/bossSwitch.ts). A stop holds
// new sends and pulls back what waits in Buffer; an answer that cannot be read holds new sends; only
// her own studios ask.
import { readFileSync, readdirSync } from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";
import worker from "@worker/index";
import type { Env } from "@worker/env";
import { bossSwitch, OBEYS_FROM, slideHeld } from "@worker/lib/bossSwitch";
import { postingPaused } from "@worker/lib/upgrades";
import { bufferSync } from "@worker/crons/buffer-sync";
import { photoPostsTick } from "@worker/lib/photoPosts";
import { resetFakeBuffer } from "@worker/services/buffer";
import { saveConnection } from "@worker/lib/connections";
import { sqliteD1 } from "./helpers/sqlite-d1";
import { memoryR2 } from "./helpers/r2-memory";
import { ownerCookie } from "./helpers/owner-session";

const BASE = "https://studio.example";
const URL_OF = (name: string) => `https://boss.sequoiataylor.com/api/public/posting/${name}`;
const ctx = { waitUntil() {}, passThroughOnException() {} } as unknown as ExecutionContext;
let env: Env;
let raw: ReturnType<typeof sqliteD1>["raw"];

function makeEnv(name: string | undefined): Env {
  const d = sqliteD1();
  raw = d.raw;
  return {
    DB: d.DB, FILES: memoryR2().FILES, ASSETS: { fetch: async () => new Response("") }, APP_NAME: "Demo Studio",
    OWNER_EMAIL: "owner@studio.example", STUDIO_SLUG: "demo", FAKE_SERVICES: "1", PUBLIC_BASE_URL: BASE,
    AUDIENCE_TIMEZONE: "America/Chicago", SESSION_SECRET: "s", SECRETS_KEY: "YcLVEjArFviauClfN6thsYumeyr3wqfUT9D2VnMNTm0=",
    JOB_SHARED_SECRET: "j", UPGRADES: JSON.stringify({ pausePosting: true }), BOSS_SWITCH: name && URL_OF(name),
  } as unknown as Env;
}

/** Stand in for Boss OS; returns the list of URLs asked. */
function boss(answer: () => Response | Promise<Response>): string[] {
  const asked: string[] = [];
  vi.stubGlobal("fetch", async (url: string) => { asked.push(String(url)); return answer(); });
  return asked;
}
const says = (post: boolean, held: unknown[] = []) => () => Response.json({ v: 1, post, held });
afterEach(() => vi.unstubAllGlobals());

async function get(path: string, signedIn = false) {
  const headers: Record<string, string> = signedIn ? { cookie: await ownerCookie(env) } : {};
  return worker.fetch(new Request(`${BASE}${path}`, { headers }), env, ctx);
}

/** One approved clip waiting on the calendar three hours out. */
async function oneClip() {
  resetFakeBuffer();
  await saveConnection(env, "buffer", "good-key-000000", "ok", {});
  raw.exec("INSERT INTO dumps (id, door, notes, status) VALUES ('dmp_t', 'new', '', 'reviewed')");
  raw.exec("INSERT INTO assets (id, dump_id, file_name, mime_type, r2_key, upload_status) VALUES ('ast_0', 'dmp_t', 'a.mp4', 'video/mp4', 'raw/a', 'uploaded')");
  raw.prepare("INSERT INTO clips (id, asset_id, dump_id, start_s, end_s, recipe, hook_text, caption, hashtags, score, r2_key, cover_r2_key, media_token, status) VALUES ('clp_0', 'ast_0', 'dmp_t', 0, 20, 'hook_first', 'Watch this porch', 'Sarah party, porch ready', '#porchparty', 90, 'clips/c.mp4', 'clips/c.jpg', ?, 'approved')").run("tok0".padEnd(32, "x"));
  await env.FILES.put("raw/a", new Uint8Array([1]));
  await env.FILES.put("clips/c.mp4", new Uint8Array([2]));
  await env.FILES.put("clips/c.jpg", new Uint8Array([3]));
  raw.exec(`INSERT INTO posts (id, clip_id, platform, scheduled_at) VALUES ('pst_a', 'clp_0', 'tiktok', '${new Date(Date.now() + 3 * 3600_000).toISOString()}')`);
}
const postA = () => raw.prepare("SELECT status, buffer_post_id FROM posts WHERE id = 'pst_a'").get() as { status: string; buffer_post_id: string | null };

describe("which studios ask", () => {
  it("only the owner's two studios carry a Boss OS address", () => {
    const named = Object.fromEntries(
      readdirSync("studios").filter((f) => f.endsWith(".json") && f !== "themes.json")
        .map((f) => JSON.parse(readFileSync(`studios/${f}`, "utf8")) as { slug: string; bossSwitch?: string })
        .filter((s) => s.bossSwitch).map((s) => [s.slug, s.bossSwitch]),
    );
    expect(named).toEqual({ clips: URL_OF("clips-studio"), sample1: URL_OF("pnp-studio") });
    expect(readFileSync("wrangler.jsonc", "utf8").match(/"BOSS_SWITCH": "[^"]+"/g)).toEqual([`"BOSS_SWITCH": "${URL_OF("clips-studio")}"`, `"BOSS_SWITCH": "${URL_OF("pnp-studio")}"`]);
  });

  it("a studio with no address never calls Boss OS and is never held by it", async () => {
    env = makeEnv(undefined);
    const asked = boss(says(false));
    await oneClip();
    await bufferSync(env, { force: true });
    expect(postA().status).toBe("in_buffer");
    expect(asked).toEqual([]);
    expect((await get("/api/posting-switch")).status).toBe(404);
  });
});

describe("a stop from Boss OS", () => {
  it("loads nothing, pulls what waits in Buffer back to the calendar, and says so", async () => {
    env = makeEnv("clips-studio");
    const asked = boss(says(true));
    await oneClip();
    await bufferSync(env, { force: true });
    expect(postA().status).toBe("in_buffer");
    expect(asked).toContain(URL_OF("clips-studio"));

    boss(says(false, [["2026-12-02", null]]));
    await bufferSync(env, { force: true });
    expect(postA()).toEqual({ status: "planned", buffer_post_id: null });
    const open = await get("/api/posting-switch");
    expect([open.status, open.headers.get("x-posting-switch")]).toEqual([200, "held"]);
    const settings = (await (await get("/api/settings", true)).json()) as { posting_on: boolean; posting_hold: string | null };
    expect(settings).toMatchObject({ posting_on: true, posting_hold: "held" });
  });

  it("holds photo posts where they are", async () => {
    env = makeEnv("pnp-studio");
    boss(says(false, [["2026-12-02", null]]));
    raw.exec("PRAGMA foreign_keys = OFF");
    raw.exec("INSERT INTO social_posts (id, pack_id, item_kind, platform, scheduled_at) VALUES ('sp_1', 'pk', 'reel', 'instagram', '2020-01-01T00:00:00.000Z')");
    expect(await photoPostsTick(env)).toMatchObject({ posted: 0, held: 0, failed: 0 });
    expect(raw.prepare("SELECT status FROM social_posts WHERE id = 'sp_1'").get()).toEqual({ status: "scheduled" });
  });
});

describe("a switch that cannot be read holds", () => {
  const bad: [string, () => Response | Promise<Response>][] = [
    // A good body on a bad status: only the status check can refuse it.
    ["a server error", () => new Response('{"v":1,"post":true,"held":[]}', { status: 500 })],
    ["an unknown name", () => new Response("no", { status: 404 })],
    ["a network failure", () => Promise.reject(new Error("offline"))],
    ["a page instead of an answer", () => new Response("<html></html>")],
    ["post as a word", () => Response.json({ v: 1, post: "yes", held: [] })],
    ["another version", () => Response.json({ v: 2, post: true, held: [] })],
    ["a window that is not a day", () => Response.json({ v: 1, post: true, held: [["soon", null]] })],
  ];
  it.each(bad)("%s", async (_name, answer) => {
    env = makeEnv("clips-studio");
    boss(answer);
    await oneClip();
    await bufferSync(env, { force: true });
    expect(postA()).toEqual({ status: "planned", buffer_post_id: null });
    expect((await get("/api/posting-switch")).headers.get("x-posting-switch")).toBe("unreadable");
  });

  it("holds new sends only: what already waits in Buffer stays there", async () => {
    env = makeEnv("pnp-studio");
    boss(says(true));
    await oneClip();
    await bufferSync(env, { force: true });
    const before = postA();
    expect(before.status).toBe("in_buffer");
    boss(() => new Response("no", { status: 500 }));
    await bufferSync(env, { force: true });
    expect(postA()).toEqual(before);
  });

  it("an answer that never comes holds after the time limit", async () => {
    env = makeEnv("clips-studio");
    vi.stubGlobal("fetch", (_url: string, init: { signal: AbortSignal }) => new Promise((_ok, no) => init.signal.addEventListener("abort", () => no(new Error("timed out")))));
    expect(await bossSwitch(env, 5)).toEqual({ state: "unreadable", held: [] });
  });

  it("a stop whose waiting posts cannot be moved holds", async () => {
    env = makeEnv("clips-studio");
    boss(says(true, [[OBEYS_FROM, "2026-12-30"]]));
    env.DB.batch = () => Promise.reject(new Error("database busy"));
    expect(await postingPaused(env)).toBe(true);
  });
});

describe("after a stop is lifted", () => {
  const at = (table: string, id: string) => (raw.prepare(`SELECT scheduled_at FROM ${table} WHERE id = ?`).get(id) as { scheduled_at: string }).scheduled_at;

  it("moves what waited later by the stop's length, once, and leaves the rest", async () => {
    env = makeEnv("clips-studio");
    raw.exec("PRAGMA foreign_keys = OFF");
    raw.exec("INSERT INTO posts (id, clip_id, platform, scheduled_at, status) VALUES ('before', 'c1', 'tiktok', '2026-12-23T18:00:00.000Z', 'planned'), ('during', 'c2', 'tiktok', '2026-12-25T18:00:00.000Z', 'planned'), ('sent', 'c3', 'tiktok', '2026-12-25T18:00:00.000Z', 'posted')");
    raw.exec("INSERT INTO social_posts (id, pack_id, item_kind, platform, scheduled_at) VALUES ('photo', 'pk', 'reel', 'instagram', '2026-12-26T15:00:00.000Z')");
    // Stopped since 2 Dec; this studio listens from OBEYS_FROM (24 Dec), lifted 27 Dec: three days.
    const held: [string, string][] = [["2026-12-02", "2026-12-27"]];
    expect(await slideHeld(env.DB, held)).toBe(2);
    expect(await slideHeld(env.DB, held)).toBe(0);
    expect([at("posts", "before"), at("posts", "during"), at("posts", "sent"), at("social_posts", "photo")]).toEqual([
      "2026-12-23T18:00:00.000Z", "2026-12-28T18:00:00.000Z", "2026-12-25T18:00:00.000Z", "2026-12-29T15:00:00.000Z",
    ]);
  });

  it("a stop that ended before this studio listened moves nothing", async () => {
    env = makeEnv("clips-studio");
    raw.exec("PRAGMA foreign_keys = OFF");
    raw.exec("INSERT INTO posts (id, clip_id, platform, scheduled_at, status) VALUES ('p', 'c1', 'tiktok', '2026-12-25T18:00:00.000Z', 'planned')");
    expect(await slideHeld(env.DB, [["2026-12-02", "2026-12-10"]])).toBe(0);
    expect(at("posts", "p")).toBe("2026-12-25T18:00:00.000Z");
  });

  it("a run that is about to send moves them first", async () => {
    env = makeEnv("clips-studio");
    raw.exec("PRAGMA foreign_keys = OFF");
    raw.exec("INSERT INTO posts (id, clip_id, platform, scheduled_at, status) VALUES ('p', 'c1', 'tiktok', '2026-12-25T18:00:00.000Z', 'planned')");
    boss(says(true, [[OBEYS_FROM, "2026-12-26"]]));
    expect(await postingPaused(env)).toBe(false);
    expect(at("posts", "p")).toBe("2026-12-27T18:00:00.000Z");
  });
});
