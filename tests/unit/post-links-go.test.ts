// Letter H (21 Dec 2026): the link in a post. /go/<id> counts one click per real visit and sends the
// visitor on; Stats shows clicks per post and deals won. The real Worker on an in-memory D1.
import { describe, expect, it } from "vitest";
import worker from "@worker/index";
import type { Env } from "@worker/env";
import { sqliteD1 } from "./helpers/sqlite-d1";
import { memoryR2 } from "./helpers/r2-memory";
import { ownerCookie } from "./helpers/owner-session";
import { CLICKS_PER_MINUTE, looksHuman } from "@worker/routes/go";
import { sentPostsView } from "@worker/lib/postViews";

const BASE = "https://studio.example";
const ctx = { waitUntil() {}, passThroughOnException() {} } as unknown as ExecutionContext;
const PERSON = "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1";
let env: Env;
let raw: ReturnType<typeof sqliteD1>["raw"];

function setup(ctaLink = "https://studio-site.example.com/") {
  const d = sqliteD1();
  raw = d.raw;
  env = {
    DB: d.DB, FILES: memoryR2().FILES, ASSETS: { fetch: async () => new Response("") }, APP_NAME: "Demo Studio", OWNER_EMAIL: "owner@studio.example", STUDIO_SLUG: "demo",
    FAKE_SERVICES: "1", PUBLIC_BASE_URL: BASE, AUDIENCE_TIMEZONE: "America/Chicago", SESSION_SECRET: "s", SECRETS_KEY: "YcLVEjArFviauClfN6thsYumeyr3wqfUT9D2VnMNTm0=", JOB_SHARED_SECRET: "j",
  } as unknown as Env;
  const at = new Date(Date.now() - 5 * 86_400_000).toISOString();
  raw.exec(`INSERT INTO dumps (id, door, notes, status) VALUES ('dmp_t', 'new', '', 'reviewed');
    INSERT INTO assets (id, dump_id, file_name, mime_type, r2_key, upload_status) VALUES ('ast_0', 'dmp_t', 'a.mp4', 'video/mp4', 'raw/dmp_t/ast_0', 'uploaded');
    INSERT INTO clips (id, asset_id, dump_id, start_s, end_s, recipe, hook_text, caption, hashtags, score, r2_key, status, link) VALUES ('clp_0', 'ast_0', 'dmp_t', 0, 20, 'hook_first', 'Hook zero', 'cap', '', 90, 'clips/x.mp4', 'approved', 'https://example.com/shop?ref=1');
    INSERT INTO posts (id, clip_id, platform, scheduled_at, status, posted_at, buffer_post_id, go_id) VALUES ('pst_tt', 'clp_0', 'tiktok', '${at}', 'posted', '${at}', 'b1', 'tkk23456'),
      ('pst_ig', 'clp_0', 'instagram', '${at}', 'posted', '${at}', 'b2', 'ig234567'),
      ('pst_yt', 'clp_0', 'youtube', '${at}', 'posted', '${at}', 'b3', NULL);`);
  if (ctaLink) raw.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES ('studio_rules', ?)").run(JSON.stringify({ cta_link: ctaLink }));
}

const visit = (id: string, headers: Record<string, string> = { "user-agent": PERSON }, method = "GET") =>
  worker.fetch(new Request(`${BASE}/go/${id}`, { method, headers, redirect: "manual" }), env, ctx);
const clicks = (post = "pst_tt") => (raw.prepare("SELECT COALESCE(SUM(clicks),0) AS n FROM post_clicks WHERE post_id = ?").get(post) as { n: number }).n;

describe("/go/<id>", () => {
  it("a person's visit is counted once and sent on with a 302 to her link, with the source tag", async () => {
    setup();
    const r = await visit("tkk23456");
    expect(r.status).toBe(302);
    const to = new URL(r.headers.get("location")!);
    expect(to.origin + to.pathname).toBe("https://example.com/shop");
    expect(to.searchParams.get("ref")).toBe("1");
    expect(to.searchParams.get("utm_source")).toBe("tiktok");
    expect(clicks()).toBe(1);
    await visit("tkk23456");
    expect(clicks()).toBe(2);
    expect(clicks("pst_ig")).toBe(0);
    expect(r.headers.get("cache-control")).toBe("no-store");
  });

  it("keeps no IP, no user agent: the click table has only the post, the day and a number", () => {
    setup();
    const cols = (raw.prepare("PRAGMA table_info(post_clicks)").all() as { name: string }[]).map((c) => c.name).sort();
    expect(cols).toEqual(["clicks", "day", "post_id"]);
  });

  it("robots, previews, prefetches, HEAD and empty user agents are sent on but not counted", async () => {
    setup();
    for (const ua of ["facebookexternalhit/1.1", "Googlebot/2.1 (+http://www.google.com/bot.html)", "WhatsApp/2.23 A", "curl/8.4.0", "Slackbot-LinkExpanding 1.0", "", "x"]) {
      const r = await visit("tkk23456", { "user-agent": ua });
      expect(r.status, ua).toBe(302);
    }
    expect((await visit("tkk23456", { "user-agent": PERSON, purpose: "prefetch" })).status).toBe(302);
    expect((await visit("tkk23456", { "user-agent": PERSON }, "HEAD")).status).toBe(302);
    expect(clicks()).toBe(0);
    expect(looksHuman("GET", new Headers({ "user-agent": PERSON }))).toBe(true);
  });

  it("past the per-minute cap for the studio the visitor is still sent on but nothing more is counted", async () => {
    setup();
    raw.prepare("INSERT INTO auth_limits (key, window_start, count) VALUES ('go:demo', ?, ?)").run(Math.floor(Date.now() / 1000) - (Math.floor(Date.now() / 1000) % 60), CLICKS_PER_MINUTE);
    const r = await visit("tkk23456");
    expect(r.status).toBe(302);
    expect(clicks()).toBe(0);
  });

  it("an unknown id or a malformed one is a 404 with no redirect and nothing counted", async () => {
    setup();
    for (const id of ["nope", "qqqqqqqq", "..%2F..%2Fetc", "a".repeat(200)]) {
      const r = await visit(id);
      expect(r.status, id).toBe(404);
      expect(r.headers.get("location")).toBeNull();
    }
  });

  it("an id of the wrong shape is refused even if a row somehow carries it", async () => {
    setup();
    raw.exec("UPDATE posts SET go_id = 'Bad-Id!!' WHERE id = 'pst_yt'");
    const r = await visit("Bad-Id!!");
    expect(r.status).toBe(404);
    expect(r.headers.get("location")).toBeNull();
  });

  it("never follows a link that is not an http(s) public one, even if one was written into the row some other way", async () => {
    setup("");
    for (const bad of ["javascript:alert(1)", "data:text/html,x", "http://127.0.0.1/admin", "http://169.254.169.254/latest", "https://user:pw@example.com/", "http://intranet/"]) {
      raw.prepare("UPDATE clips SET link = ? WHERE id = 'clp_0'").run(bad);
      const r = await visit("tkk23456");
      expect(r.headers.get("location"), bad).toBeNull();
      expect(r.status, bad).toBe(410);
    }
    expect(clicks()).toBe(0);
  });

  it("with her link removed the studio's own link is used; with neither, the visitor is told it was taken down", async () => {
    setup("https://studio-site.example.com/book");
    raw.exec("UPDATE clips SET link = NULL");
    const r = await visit("tkk23456");
    expect(r.status).toBe(302);
    expect(new URL(r.headers.get("location")!).hostname).toBe("studio-site.example.com");
    raw.exec("DELETE FROM settings WHERE key = 'studio_rules'");
    expect((await visit("tkk23456")).status).toBe(410);
  });

  it("is a 503 page (not a redirect, not a crash) when D1 cannot look the link up", async () => {
    setup();
    const real = env.DB;
    env = { ...env, DB: { prepare: () => { throw new Error("D1 down"); } } as unknown as D1Database } as Env;
    const r = await visit("tkk23456");
    expect(r.status).toBe(503);
    expect(r.headers.get("location")).toBeNull();
    env = { ...env, DB: real };
  });
});

describe("clicks and deals won on Stats", () => {
  it("a post with a link shows its clicks; a post with none shows none (not zero)", async () => {
    setup();
    await visit("tkk23456");
    await visit("tkk23456");
    const sent = (await sentPostsView(env)).posts;
    const by = (id: string) => sent.find((s) => s.id === id)!;
    expect(by("pst_tt").clicks).toBe(2);
    expect(by("pst_ig").clicks).toBe(0);
    expect(by("pst_yt").clicks).toBeNull();
  });

  it("deals won counts only won-or-later deals naming this clip on this platform, each once", async () => {
    setup();
    raw.exec(`INSERT INTO brands (id, name) VALUES ('b1','A'),('b2','B'),('b3','C');
      INSERT INTO deals (id, brand_id, stage, deliverables) VALUES
        ('d1','b1','paid','[{"id":"x","clip_id":"clp_0","platform":"tiktok"},{"id":"y","clip_id":"clp_0","platform":"tiktok"}]'),
        ('d2','b2','pitch','[{"id":"x","clip_id":"clp_0","platform":"tiktok"}]'),
        ('d3','b3','agreed','[{"id":"x","clip_id":"clp_0","platform":"instagram"}]');`);
    const sent = (await sentPostsView(env)).posts;
    const by = (id: string) => sent.find((s) => s.id === id)!;
    expect(by("pst_tt").deals_won).toBe(1);
    expect(by("pst_ig").deals_won).toBe(1);
    expect(by("pst_yt").deals_won).toBe(0);
  });

  it("the Stats route carries clicks and deals_won on sent posts and Top clips", async () => {
    setup();
    raw.exec(`INSERT INTO metrics (post_id, captured_at, views, likes) VALUES ('pst_tt', '${new Date(Date.now() - 4 * 86_400_000).toISOString()}', 500, 5)`);
    await visit("tkk23456");
    const r = await worker.fetch(new Request(`${BASE}/api/stats`, { headers: { cookie: await ownerCookie(env) } }), env, ctx);
    const j = (await r.json()) as { topClips: { id: string; clicks: number | null; deals_won: number }[]; sent: { posts: { id: string; clicks: number | null }[] } };
    expect(j.topClips.find((t) => t.id === "pst_tt")).toMatchObject({ clicks: 1, deals_won: 0 });
    expect(j.sent.posts.find((t) => t.id === "pst_yt")!.clicks).toBeNull();
  });
});
