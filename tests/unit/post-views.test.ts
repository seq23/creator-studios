// Letter F (21 Dec 2026): view counts read back from Buffer once a day. Every failure shape Buffer can
// give is run through the REAL client over a stubbed network and the real lane over the real schema.
// Docs: developers.buffer.com/guides/post-metrics and examples/get-posts-with-metrics.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readPostViews, sentPostsView, MAX_PAGES } from "@worker/lib/postViews";
import { budgetLow, interpretMetrics, needsRead } from "@worker/domain/postViews";
import { classifyBufferFailure, parseRateLimit, FakeBuffer, resetFakeBuffer, setFakeSent, fakeSentReads } from "@worker/services/buffer";
import { loadObservations } from "@worker/jobs/metrics";
import { loadMemory } from "@worker/domain/studioMemory";
import { saveConnection } from "@worker/lib/connections";
import type { Env } from "@worker/env";
import { Hono } from "hono";
import { fakeServices, type Vars } from "@worker/env";
import { stats } from "@worker/routes/stats";
import { sqliteD1 } from "./helpers/sqlite-d1";
import { ownerCookie } from "./helpers/owner-session";

const KEY = "buffer-key-SECRET-0000";
const NOW = new Date("2026-12-21T14:00:00.000Z");
const m = (type: string, value: number, unit = "count") => ({ type, name: type, value, unit });

let env: Env;
let raw: ReturnType<typeof sqliteD1>["raw"];
let requests: { body: { query: string; variables: { after: string | null } } }[];
type Answer = { status?: number; body?: unknown; headers?: Record<string, string>; throws?: boolean };
let answer: (n: number) => Answer;
const edge = (id: string, metrics: unknown, extra: Record<string, unknown> = {}) => ({ node: { id, dueAt: "2026-12-18T15:00:00.000Z", channelId: "ch_tt", metrics, metricsUpdatedAt: "2026-12-20T09:00:00.000Z", ...extra } });
const page = (edges: unknown[], next: string | null = null) => ({ data: { posts: { edges, pageInfo: { endCursor: next, hasNextPage: !!next } } } });

function seed() {
  raw.exec(`INSERT INTO dumps (id, door, notes, status) VALUES ('dmp_1', 'new', '', 'ready');
    INSERT INTO assets (id, dump_id, file_name, mime_type, r2_key, upload_status) VALUES ('ast_1', 'dmp_1', 'a.mp4', 'video/mp4', 'raw/dmp_1/ast', 'uploaded');
    INSERT INTO clips (id, asset_id, dump_id, start_s, end_s, recipe, hook_text, score, r2_key, status) VALUES ('clp_1', 'ast_1', 'dmp_1', 0, 12, 'montage', 'Three candles', 0.7, 'clips/dmp_1/a.mp4', 'approved');
    INSERT INTO posts (id, clip_id, platform, scheduled_at, buffer_post_id, status, posted_at) VALUES ('pst_tt', 'clp_1', 'tiktok', '2026-12-18T15:00:00.000Z', 'buf_tt', 'posted', '2026-12-18T15:00:00.000Z');
    INSERT INTO photo_packs (id, status) VALUES ('pck_1', 'ready');
    INSERT INTO social_posts (id, pack_id, item_kind, platform, caption, scheduled_at, status, external_id, posted_at) VALUES ('spo_ig', 'pck_1', 'carousel', 'instagram', 'Before and after', '2026-12-19T15:00:00.000Z', 'posted', 'buf_ig', '2026-12-19T15:00:00.000Z');`);
}
const views = (id: string) => raw.prepare("SELECT * FROM post_views WHERE post_id = ?").get(id) as Record<string, any> | undefined;
const status = () => JSON.parse((raw.prepare("SELECT value FROM settings WHERE key = 'post_views_status'").get() as { value: string } | undefined)?.value ?? "null");
const later = (h: number) => new Date(NOW.getTime() + h * 3_600_000);

beforeEach(async () => {
  const d = sqliteD1();
  raw = d.raw;
  env = { DB: d.DB, FAKE_SERVICES: "0", SECRETS_KEY: "YcLVEjArFviauClfN6thsYumeyr3wqfUT9D2VnMNTm0=", OWNER_EMAIL: "owner@studio.example", SESSION_SECRET: "session-secret-for-tests", APP_NAME: "Sample Studio", AUTH_MODE: "code", PUBLIC_BASE_URL: "http://w.example" } as unknown as Env;
  await saveConnection(env, "buffer", KEY, "ok", { organization_id: "org1", channels: [{ id: "ch_tt", platform: "tiktok", handle: "@a", connected: true }, { id: "ch_ig", platform: "instagram", handle: "@b", connected: true }] });
  seed();
  requests = [];
  answer = () => ({ body: page([edge("buf_tt", [m("views", 480), m("reactions", 31)]), edge("buf_ig", [m("impressions", 900), m("views", 0)], { channelId: "ch_ig" })]) });
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init?: RequestInit) => {
      if (!String(url).startsWith("https://api.buffer.com")) throw new Error("only Buffer is called");
      requests.push({ body: JSON.parse(String(init?.body)) });
      const a = answer(requests.length);
      if (a.throws) throw new Error("network down");
      return new Response(JSON.stringify(a.body ?? {}), { status: a.status ?? 200, headers: a.headers });
    }),
  );
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("what a number from Buffer means (zero is not a number)", () => {
  it("a 0 views next to other numbers is unknown, not zero (the network never reported it)", () => {
    expect(interpretMetrics([m("views", 0), m("reactions", 12), m("reach", 0)])).toMatchObject({ state: "numbers", views: null, likes: 12 });
  });
  it("all zeros, no metrics yet and an empty list all say 'no numbers yet'", () => {
    for (const x of [[m("views", 0), m("reactions", 0)], null, []]) expect(interpretMetrics(x)).toMatchObject({ state: "no_numbers_yet", views: null, likes: null });
  });
  it("a positive views is a number; impressions stand in only when views is missing and say so; a percentage is no count", () => {
    expect(interpretMetrics([m("views", 480)])).toMatchObject({ views: 480, views_basis: "views" });
    expect(interpretMetrics([m("impressions", 900)])).toMatchObject({ views: 900, views_basis: "impressions" });
    expect(interpretMetrics([m("views", 12, "percentage")])).toMatchObject({ views: null });
  });
});

describe("Buffer's failure shapes are told apart, never a zero", () => {
  it("classifies the status and the error code (docs: UNAUTHORIZED, FORBIDDEN, RATE_LIMIT_EXCEEDED)", () => {
    expect(classifyBufferFailure(401, undefined)).toBe("bad_key");
    expect(classifyBufferFailure(200, [{ extensions: { code: "UNAUTHORIZED" } }])).toBe("bad_key");
    expect(classifyBufferFailure(429, undefined)).toBe("rate_limited");
    expect(classifyBufferFailure(200, [{ extensions: { code: "RATE_LIMIT_EXCEEDED" } }])).toBe("rate_limited");
    expect(classifyBufferFailure(200, [{ extensions: { code: "FORBIDDEN" } }])).toBe("no_access");
    expect(classifyBufferFailure(200, [{ message: "Your key does not include the insights scope" }])).toBe("no_access");
    expect(classifyBufferFailure(500, undefined)).toBe("unavailable");
    expect(classifyBufferFailure(200, [{ message: "Something odd" }])).toBe("unavailable");
  });
  it("reads the remaining requests from the RateLimit headers", () => {
    expect(parseRateLimit('"15m"; r=140; t=300, "24h"; r=590; t=3600, "30d"; r=900; t=86400')).toEqual({ r15m: 140, r24h: 590, r30d: 900 });
    expect(parseRateLimit(null)).toEqual({ r15m: null, r24h: null, r30d: null });
  });
});

describe("the daily read (real client, real lane, real schema)", () => {
  it("stores a clip's and a photo post's numbers, labelled with when they were read; a zero views stays unknown", async () => {
    const st = await readPostViews(env, { now: NOW });
    expect(st).toMatchObject({ ok: true, kind: null, posts: 2, ok_at: NOW.toISOString() });
    expect(views("pst_tt")).toMatchObject({ state: "numbers", views: 480, views_basis: "views", likes: 31, read_at: NOW.toISOString(), network_at: "2026-12-20T09:00:00.000Z" });
    // The photo post: Buffer said views 0 and impressions 900: the impressions are kept AS impressions, views is not 0.
    expect(views("spo_ig")).toMatchObject({ state: "numbers", views: 900, views_basis: "impressions" });
    const sent = await sentPostsView(env, later(2));
    expect(sent.posts.map((p) => [p.kind, p.state, p.views])).toEqual([["photo", "numbers", 900], ["clip", "numbers", 480]]);
    expect(sent.status).toMatchObject({ ok: true, kind: null });
  });
  it("the request asks only for sent posts of this studio's channels, with no key in the query or the logs", async () => {
    const lines: string[] = [];
    vi.spyOn(console, "log").mockImplementation((l: string) => void lines.push(String(l)));
    vi.spyOn(console, "warn").mockImplementation((l: string) => void lines.push(String(l)));
    await readPostViews(env, { now: NOW });
    const q = requests[0]!.body.query;
    expect(q).toContain("status: [sent]");
    expect(q).toContain('"ch_tt"');
    expect(q).toContain("metricsUpdatedAt");
    expect(JSON.stringify(requests)).not.toContain(KEY);
    expect(lines.join("\n")).not.toContain(KEY);
  });
  it("a post Buffer has no numbers for yet is 'no numbers yet', never 0", async () => {
    answer = () => ({ body: page([edge("buf_tt", null, { metricsUpdatedAt: null }), edge("buf_ig", [m("views", 0), m("reactions", 0)], { channelId: "ch_ig" })]) });
    await readPostViews(env, { now: NOW });
    expect(views("pst_tt")).toMatchObject({ state: "no_numbers_yet", views: null, likes: null });
    expect(views("spo_ig")).toMatchObject({ state: "no_numbers_yet", views: null });
  });

  const shapes: [string, Answer, string][] = [
    ["Buffer down (500)", { status: 500, body: {} }, "unavailable"],
    ["the network drops", { throws: true }, "unavailable"],
    ["rate limited (429)", { status: 429, body: { errors: [{ extensions: { code: "RATE_LIMIT_EXCEEDED" } }] } }, "rate_limited"],
    ["a key without the insights scope", { status: 200, body: { errors: [{ message: "Missing scope", extensions: { code: "FORBIDDEN" } }], data: null } }, "no_access"],
    ["a revoked key (401)", { status: 401, body: {} }, "bad_key"],
    ["an answer that is not the list at all", { status: 200, body: { data: {} } }, "unavailable"],
  ];
  for (const [name, bad, kind] of shapes) {
    it(`${name}: says could not check, changes no number, keeps the last good one`, async () => {
      await readPostViews(env, { now: NOW });
      const before = [views("pst_tt"), views("spo_ig")];
      answer = () => bad;
      const st = await readPostViews(env, { now: later(24) });
      expect(st).toMatchObject({ ok: false, kind, ok_at: NOW.toISOString() });
      expect([views("pst_tt"), views("spo_ig")]).toEqual(before);
      const shown = await sentPostsView(env, later(25));
      expect(shown.status).toMatchObject({ ok: false, kind });
      expect(shown.posts.find((p) => p.id === "pst_tt")).toMatchObject({ state: "numbers", views: 480 });
    });
  }
  it("a failure on the very first read leaves posts 'unread', not zero", async () => {
    answer = () => ({ status: 429, body: {} });
    await readPostViews(env, { now: NOW });
    expect(views("pst_tt")).toBeUndefined();
    expect((await sentPostsView(env, later(1))).posts.every((p) => p.state === "unread" && p.views === null)).toBe(true);
  });
  it("a later read with no numbers (or zeros) never wipes numbers already read; a newer positive number replaces", async () => {
    await readPostViews(env, { now: NOW });
    answer = () => ({ body: page([edge("buf_tt", [m("views", 0), m("reactions", 0)]), edge("buf_ig", null, { channelId: "ch_ig" })]) });
    await readPostViews(env, { now: later(24) });
    expect(views("pst_tt")).toMatchObject({ state: "numbers", views: 480, read_at: NOW.toISOString() });
    answer = () => ({ body: page([edge("buf_tt", [m("views", 650)]), edge("buf_ig", [m("impressions", 1200)], { channelId: "ch_ig" })]) });
    await readPostViews(env, { now: later(48) });
    expect(views("pst_tt")).toMatchObject({ views: 650, likes: 31, read_at: later(48).toISOString() }); // likes this read lacked: last good kept
  });
  it("a later read that has other numbers but no views keeps the views already read (each number keeps its last good value)", async () => {
    await readPostViews(env, { now: NOW });
    answer = () => ({ body: page([edge("buf_tt", [m("views", 0), m("reactions", 40), m("comments", 9)]), edge("buf_ig", null, { channelId: "ch_ig" })]) });
    await readPostViews(env, { now: later(24) });
    expect(views("pst_tt")).toMatchObject({ state: "numbers", views: 480, likes: 40, comments: 9, read_at: later(24).toISOString() });
  });
  it("a post missing from a complete list is 'not found' (deleted or never sent), never zero, and keeps numbers it had", async () => {
    answer = () => ({ body: page([edge("buf_tt", [m("views", 480)])]) });
    await readPostViews(env, { now: NOW });
    expect(views("spo_ig")).toMatchObject({ state: "not_found", views: null });
    answer = () => ({ body: page([]) });
    await readPostViews(env, { now: later(24) });
    expect(views("pst_tt")).toMatchObject({ state: "numbers", views: 480 });
  });
  it("pages through the list by cursor, and stops at once when every wanted post is found", async () => {
    answer = (n) => (n === 1 ? { body: page([edge("other_1", [m("views", 5)])], "cur1") } : { body: page([edge("buf_tt", [m("views", 480)]), edge("buf_ig", [m("views", 90)], { channelId: "ch_ig" })]) });
    await readPostViews(env, { now: NOW });
    expect(requests.map((r) => r.body.variables.after)).toEqual([null, "cur1"]);
    expect(views("pst_tt")?.views).toBe(480);
    // found on page 1 with more pages waiting: no second request
    requests.length = 0;
    answer = () => ({ body: page([edge("buf_tt", [m("views", 480)]), edge("buf_ig", [m("views", 90)], { channelId: "ch_ig" })], "more") });
    await readPostViews(env, { now: later(24) });
    expect(requests).toHaveLength(1);
  });
  it("never pages past the cap, and an unfinished list never marks a post 'not found'", async () => {
    answer = (n) => ({ body: page([edge(`other_${n}`, [m("views", 1)])], `cur${n}`) });
    const st = await readPostViews(env, { now: NOW });
    expect(requests).toHaveLength(4); // the studio's share of Buffer's call limit: never more than 4 a day
    expect(MAX_PAGES).toBe(4);
    expect(st).toMatchObject({ ok: true, pages: MAX_PAGES });
    expect(views("pst_tt")).toBeUndefined();
  });
  it("an idle studio (nothing sent through Buffer, or nothing still readable) makes no request at all", async () => {
    raw.exec("DELETE FROM social_posts; UPDATE posts SET buffer_post_id = NULL");
    expect(await readPostViews(env, { now: NOW })).toBeNull();
    raw.exec("UPDATE posts SET buffer_post_id = 'buf_tt', posted_at = '2026-05-01T00:00:00.000Z', scheduled_at = '2026-05-01T00:00:00.000Z'");
    await saveViewsRow();
    expect(await readPostViews(env, { now: NOW })).toBeNull(); // 7 months old and already read: Buffer stopped refreshing it
    expect(requests).toHaveLength(0);
  });
  it("a post sent in the last hour, a direct Facebook Page post and a Pinterest pin are not asked about", async () => {
    raw.exec("DELETE FROM social_posts; UPDATE posts SET posted_at = '2026-12-21T13:30:00.000Z', scheduled_at = '2026-12-21T13:30:00.000Z'");
    raw.exec("INSERT INTO social_posts (id, pack_id, item_kind, platform, scheduled_at, status, external_id) VALUES ('spo_pin', 'pck_1', 'carousel', 'pinterest', '2026-12-19T15:00:00.000Z', 'posted', 'pin_1')");
    expect(await readPostViews(env, { now: NOW })).toBeNull();
    expect(requests).toHaveLength(0);
  });
  it("runs once a day: a second run inside 12 hours makes no request", async () => {
    await readPostViews(env, { now: NOW });
    const n = requests.length;
    await readPostViews(env, { now: later(3) });
    expect(requests).toHaveLength(n);
    await readPostViews(env, { now: later(24) });
    expect(requests).toHaveLength(n + 1);
  });
  it("posting comes first: when Buffer says the budget is thin, the next day's read steps aside", async () => {
    answer = () => ({ body: page([edge("buf_tt", [m("views", 480)])]), headers: { RateLimit: '"24h"; r=300; t=100, "30d"; r=120; t=100' } });
    await readPostViews(env, { now: NOW });
    expect(status().limits.r30d).toBe(120);
    const n = requests.length;
    const st = await readPostViews(env, { now: later(24) });
    expect(requests).toHaveLength(n);
    expect(st).toMatchObject({ ok: false, kind: "low_budget" });
    expect(budgetLow({ r24h: 590, r30d: 900 })).toBe(false);
    expect(budgetLow({ r24h: 59, r30d: 900 })).toBe(true);
    // after 3 days it looks again (the window moves)
    await readPostViews(env, { now: later(24 * 4) });
    expect(requests).toHaveLength(n + 1);
  });
  it("a studio with no Buffer key, or no cached channels yet, reads nothing and says 'not ready' rather than zero", async () => {
    raw.exec("UPDATE connections SET meta = '{}' WHERE service = 'buffer'");
    expect(await readPostViews(env, { now: NOW })).toBeNull(); // no channel known: no post is eligible
    expect(requests).toHaveLength(0);
    raw.exec("DELETE FROM connections WHERE service = 'buffer'");
    expect(await readPostViews(env, { now: NOW })).toBeNull();
  });
  it("needsRead: the 30-day (YouTube 90-day) refresh window and the one-time history read", () => {
    const sent = (days: number) => new Date(NOW.getTime() - days * 86_400_000).toISOString();
    expect(needsRead({ platform: "tiktok", sentAt: sent(10), everRead: true }, NOW)).toBe(true);
    expect(needsRead({ platform: "tiktok", sentAt: sent(33), everRead: true }, NOW)).toBe(false);
    expect(needsRead({ platform: "tiktok", sentAt: sent(33), everRead: false }, NOW)).toBe(true);
    expect(needsRead({ platform: "youtube", sentAt: sent(60), everRead: true }, NOW)).toBe(true);
    expect(needsRead({ platform: "tiktok", sentAt: sent(200), everRead: false }, NOW)).toBe(false);
  });
});
async function saveViewsRow() {
  raw.exec("INSERT INTO post_views (kind, post_id, buffer_post_id, platform, state, views, views_basis, read_at) VALUES ('clip', 'pst_tt', 'buf_tt', 'tiktok', 'numbers', 5, 'views', '2026-05-02T00:00:00.000Z')");
}

describe("the learning step reads only real numbers", () => {
  it("a post with unknown numbers teaches nothing (not a 0); a known views count and a photo post do", async () => {
    answer = () => ({ body: page([edge("buf_tt", [m("views", 480)]), edge("buf_ig", [m("views", 0)], { channelId: "ch_ig" })]) });
    await readPostViews(env, { now: NOW });
    let obs = await loadObservations(env);
    expect(obs).toEqual([{ platform: "tiktok", posted_at: "2026-12-18T15:00:00.000Z", views: 480, recipe: "montage" }]);
    // impressions are not views: a photo post with only impressions is left out too
    answer = () => ({ body: page([edge("buf_tt", [m("views", 480)]), edge("buf_ig", [m("impressions", 900)], { channelId: "ch_ig" })]) });
    await readPostViews(env, { now: later(24) });
    obs = await loadObservations(env);
    expect(obs).toHaveLength(1);
    answer = () => ({ body: page([edge("buf_tt", [m("views", 480)]), edge("buf_ig", [m("views", 77)], { channelId: "ch_ig" })]) });
    await readPostViews(env, { now: later(48) });
    obs = await loadObservations(env);
    expect(obs.map((o) => [o.platform, o.views]).sort()).toEqual([["instagram", 77], ["tiktok", 480]]);
  });
  it("a platform_videos row from a sign-in keeps counting as before", async () => {
    raw.exec("INSERT INTO platform_videos (id, platform, external_id, posted_at, views, source, captured_at) VALUES ('pv1', 'youtube', 'x', '2026-12-10T10:00:00.000Z', 0, 'api', '2026-12-11T00:00:00.000Z')");
    expect((await loadObservations(env)).map((o) => o.views)).toEqual([0]);
  });
});

describe("the cutter's memory counts the views Buffer gave", () => {
  it("a clip's read views count toward its shape; unknown and impressions add nothing", async () => {
    raw.exec(`UPDATE clips SET shape = 'montage', reviewed_at = '${new Date().toISOString()}'`);
    const day = () => new Date();
    const total = async () => (await loadMemory(env)).shapes.montage?.views;
    await readPostViews(env, { now: day() });
    expect(await total()).toBe(480);
    raw.exec("UPDATE post_views SET views = 900, views_basis = 'impressions' WHERE post_id = 'pst_tt'");
    expect(await total()).toBe(0);
  });
});

describe("the stand-in client answers the same shapes (for the screens in practice mode)", () => {
  beforeEach(() => resetFakeBuffer());
  it("key shapes give each failure kind; paging counts one request a page", async () => {
    const args = { organizationId: "o", channelIds: ["ch_tiktok"], startDate: "2026-01-01T00:00:00Z", maxPages: 4, wanted: new Set(["a"]) };
    for (const [key, kind] of [["insights-missing", "no_access"], ["rate-limited", "rate_limited"], ["buffer-down", "unavailable"], ["bad-key", "bad_key"]] as const) {
      expect(await new FakeBuffer(key).readSentPosts(args)).toMatchObject({ ok: false, kind });
    }
    setFakeSent("a", { metrics: [m("views", 10)] });
    setFakeSent("b", {});
    expect(await new FakeBuffer("good").readSentPosts(args)).toMatchObject({ ok: true, complete: true });
    expect(fakeSentReads.n).toBe(5);
  });
});

describe("GET /api/stats carries what she posted (the route the screen reads)", () => {
  it("returns the sent list and the last check, behind the owner's session; a failed check is flagged, never zero", async () => {
    const app = new Hono<{ Bindings: Env; Variables: Vars }>();
    app.use("*", async (c, next) => {
      c.set("fake", fakeServices(c.env));
      await next();
    });
    app.route("/api/stats", stats);
    const get = async (cookie: boolean) => app.request("http://w.example/api/stats", { headers: cookie ? { cookie: await ownerCookie(env) } : {} }, env);
    expect((await get(false)).status).toBe(401);
    answer = () => ({ status: 429, body: {} });
    await readPostViews(env, { now: new Date() });
    const res = await get(true);
    expect(res.status).toBe(200);
    const body = (await res.json()) as { sent: { posts: { state: string; views: number | null }[]; status: { ok: boolean; kind: string } } };
    expect(body.sent.status).toMatchObject({ ok: false, kind: "rate_limited" });
    expect(body.sent.posts.length).toBe(2);
    expect(body.sent.posts.every((p) => p.state === "unread" && p.views === null)).toBe(true);
  });
});
