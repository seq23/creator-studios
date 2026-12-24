// Creator Studio rebuild, phase 1 (owner, 15 Dec 2026): control, checks, smart fill and one email.
// Every new behavior sits behind a per-studio switch (studios/<slug>.json "upgrades", var UPGRADES),
// so these tests run each one twice where it matters: a studio without the switch behaves exactly
// as before, a studio with it gets the new behavior. Pure rules first, then the real Worker on an
// in-memory D1 and R2 (worker.fetch), the real hourly Buffer lane and the real digest ticks.
import { readdirSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import worker from "@worker/index";
import type { Env } from "@worker/env";
import { sqliteD1 } from "./helpers/sqlite-d1";
import { memoryR2 } from "./helpers/r2-memory";
import { ownerCookie } from "./helpers/owner-session";
import { parseUpgrades, UPGRADE_KEYS } from "@shared/upgrades";
import { checkPost, cleanTagList, isStockCaption } from "@shared/postCheck";
import { retag, replaceWords } from "@shared/retag";
import { hookTokens, inSeason, nearDuplicate, seasonOf } from "@shared/seasons";
import { fillWeek, type ExistingPost, type SmartFill } from "@worker/domain/sync";
import { weekBounds, type SchedulableClip } from "@worker/domain/slotting";
import { DEFAULT_WEEKLY_CAPS, LAUNCH_SLOTS } from "@shared/constants";
import { bufferSync } from "@worker/crons/buffer-sync";
import { resetFakeBuffer } from "@worker/services/buffer";
import { saveConnection } from "@worker/lib/connections";
import { sendEmail } from "@worker/services/email";
import { digestTick, stoppedTick } from "@worker/lib/digest";
// @ts-expect-error plain .mjs module
import { envBlock } from "../../scripts/studio.mjs";

const ALL_ON = JSON.stringify(Object.fromEntries(UPGRADE_KEYS.map((k) => [k, true])));
const only = (...keys: string[]) => JSON.stringify(Object.fromEntries(keys.map((k) => [k, true])));

// ---------------------------------------------------------------- pure rules

describe("per-studio switches", () => {
  it("only a literal true turns a switch on; missing, malformed or unknown is off", () => {
    expect(parseUpgrades(undefined).pausePosting).toBe(false);
    expect(parseUpgrades("").postCheck).toBe(false);
    expect(parseUpgrades("{not json").smartFill).toBe(false);
    expect(parseUpgrades(JSON.stringify({ pausePosting: "true", postCheck: 1, smartFill: true, made_up: true }))).toEqual({ pausePosting: false, bulkCalendar: false, postCheck: false, smartFill: true, emailDigest: false, lanes: false, workView: false, keepPartly: false, calendarQueue: false, liveFeedback: false, brandExamples: false, longEdit: false, voiceWhenChosen: false, fewerClips: false, clipsLink: false, clipBusiness: false, pinnedModels: false });
    expect(Object.values(parseUpgrades(ALL_ON)).every(Boolean)).toBe(true);
  });

  it("the registry's upgrades reach the Worker as UPGRADES, comments left out; a studio without any gets none", () => {
    const themes = JSON.parse(readFileSync("studios/themes.json", "utf8"));
    const base = JSON.parse(readFileSync("studios/sample1.json", "utf8"));
    // Every switch on for Porch & Party but clipsLink, which is off since 21 Dec 2026 (its own Clipping runs; the code stays).
    expect(JSON.parse(envBlock(base, themes).vars.UPGRADES)).toEqual(Object.fromEntries(UPGRADE_KEYS.filter((k) => k !== "clipsLink").map((k) => [k, true])));
    // Owner, 15 Dec 2026: ONE codebase, every studio gets every update at the same time. Every general
    // switch is on in every studio; fewer clips and the Clipping link stay Porch & Party's, the clipping
    // business the Clips Studio's. This list is read from UPGRADE_KEYS, so a new feature added there
    // fails this check (and so cannot deploy) until it is on in every studio's registry.
    const own: Record<string, string[]> = { "sample1.json": ["fewerClips"] };
    const general = UPGRADE_KEYS.filter((k) => !["fewerClips", "clipsLink"].includes(k));
    for (const f of readdirSync("studios").filter((x) => x.endsWith(".json") && x !== "themes.json")) {
      const s = JSON.parse(readFileSync(`studios/${f}`, "utf8"));
      expect(JSON.parse(envBlock(s, themes).vars.UPGRADES), f).toEqual(Object.fromEntries([...general, ...(own[f] ?? [])].map((k) => [k, true])));
    }
    const on = envBlock({ ...base, upgrades: { pausePosting: true, _upgrades: "comment" } }, themes);
    expect(JSON.parse(on.vars.UPGRADES)).toEqual({ pausePosting: true });
    const { upgrades: _u, ...without } = base;
    const off = envBlock(without, themes);
    expect(parseUpgrades(off.vars.UPGRADES)).toEqual(parseUpgrades(undefined));
  });
});

describe("the check before anything goes out (pure)", () => {
  const rules = { approved: [] as string[], placeWords: ["Springfield"], ctaPhrases: ["Book your date"] };

  it("holds stock filler with a plain reason, never posts it", () => {
    expect(isStockCaption("From start to finish. Book your date", rules.ctaPhrases)).toBe(true);
    expect(isStockCaption("Fresh from Porch & Party this week", [])).toBe(true);
    expect(isStockCaption("", [])).toBe(true);
    const r = checkPost({ caption: "A closer look\n\n#porch", hashtags: "" }, rules);
    expect(r.hold).toMatch(/stock filler/);
    expect(r.changed).toBe(false);
  });

  it("takes off generic tags and bare place tags, keeps the rest", () => {
    const r = checkPost({ caption: "Sarah's 40th on the porch, balloons and all.", hashtags: "#creator #behindthescenes #Springfield #porchparty" }, rules);
    expect(r.hold).toBeNull();
    expect(r.hashtags).toBe("#porchparty");
    expect(r.changed).toBe(true);
    expect(r.fixes[0]).toMatch(/#creator/);
  });

  it("with an approved list, only those tags go out, and an empty tag line is topped up from it", () => {
    const list = cleanTagList("#Party Rentals, memphisevents ,#porchparty, #porchparty");
    expect(list).toEqual(["#Party", "#Rentals", "#memphisevents", "#porchparty"]);
    const r = checkPost({ caption: "Sarah's 40th on the porch.", hashtags: "#fyp #viral" }, { ...rules, approved: ["#porchparty", "#memphisevents"] });
    expect(r.hashtags).toBe("#porchparty #memphisevents");
    expect(r.fixes.join(" ")).toMatch(/added/);
    const kept = checkPost({ caption: "Sarah's 40th.", hashtags: "#porchparty #fyp" }, { ...rules, approved: ["#porchparty"] });
    expect(kept.hashtags).toBe("#porchparty");
  });

  it("strips tags inside a final caption without touching the words", () => {
    const r = checkPost({ caption: "Sarah's 40th on the porch.\n\n#creator #porchparty\n\n—\nMade with AI", hashtags: "" }, rules);
    expect(r.caption).toBe("Sarah's 40th on the porch.\n\n#porchparty\n\n—\nMade with AI");
  });
});

describe("bulk words and hashtags (pure)", () => {
  it("replaces words, case kept off, whole text otherwise untouched", () => {
    expect(replaceWords("Book your date today. book your date!", "book your date", "Request a quote")).toBe("Request a quote today. Request a quote!");
  });
  it("adds, removes and replaces hashtags without duplicates", () => {
    expect(retag("Porch day.\n\n#porch #party", ["#party", "#memphis"], "add")).toBe("Porch day.\n\n#porch #party #memphis");
    expect(retag("Porch day.\n\n#porch #party #memphis", ["#party"], "remove")).toBe("Porch day.\n\n#porch #memphis");
    expect(retag("Porch day.\n\n#porch #party", ["#balloons"], "replace")).toBe("Porch day.\n\n#balloons");
    expect(retag("Porch day.\n\n—\nMade with AI", ["#porch"], "add")).toBe("Porch day.\n\n#porch\n\n—\nMade with AI");
  });
});

describe("seasons and the posted-before record (pure)", () => {
  it("reads a clip's season from its words, evergreen when none", () => {
    expect(seasonOf("Christmas porch setup with garland")).toBe("christmas");
    expect(seasonOf("Spooky porch for the kids")).toBe("halloween");
    expect(seasonOf("Sarah's 40th birthday porch")).toBeNull();
    expect(inSeason("christmas", "2026-12-10")).toBe(true);
    expect(inSeason("christmas", "2027-01-10")).toBe(false);
    expect(inSeason("new_year", "2027-01-01")).toBe(true);
  });
  it("near-duplicate hooks are caught, different ones are not", () => {
    expect(nearDuplicate(hookTokens("Watch this porch come together for Sarah"), hookTokens("Watch this porch come together for Sarah!"))).toBe(true);
    expect(nearDuplicate(hookTokens("Watch this porch come together"), hookTokens("Balloon arch in ten minutes flat"))).toBe(false);
  });
});

describe("smart fill (fillWeek with the switch's rules)", () => {
  const TZ = "America/Chicago";
  const JAN = weekBounds(new Date("2027-01-13T12:00:00Z"), TZ);
  const BEFORE = "2027-01-09T12:00:00.000Z";
  const clip = (i: number, extra: Partial<SchedulableClip> = {}): SchedulableClip => ({ id: `c${i}`, asset_id: `a${i}`, score: 1 - i / 100, platforms: ["tiktok"], door: "new", ...extra });
  const smart = (cs: SchedulableClip[], over: Partial<SmartFill> = {}): SmartFill => ({
    restDays: 0,
    sourceGapDays: 14,
    dupDays: 60,
    assetOf: new Map(cs.map((c) => [c.id, c.asset_id])),
    hookOf: new Map(cs.map((c) => [c.id, c.hook ?? ""])),
    ...over,
  });
  const fill = (cs: SchedulableClip[], existing: ExistingPost[] = [], s?: SmartFill) =>
    fillWeek({ clips: cs, existing, weekStart: JAN.start, weekEnd: JAN.end, timeZone: TZ, caps: DEFAULT_WEEKLY_CAPS, slots: LAUNCH_SLOTS, now: BEFORE, smart: s });

  it("last year's Christmas clip waits for its season; evergreen clips fill January", () => {
    const cs = [clip(0, { season: "christmas", hook: "Christmas porch" }), ...Array.from({ length: 12 }, (_, i) => clip(i + 1, { season: null, hook: `Porch ${i + 1} ${"abcdefghijklmnop"[i]}` }))];
    const planned = fill(cs, [], smart(cs));
    expect(planned.length).toBeGreaterThan(0);
    expect(planned.map((p) => p.clip_id)).not.toContain("c0");
    // Without the switch the planner behaves as before (no season rule): the top-scored clip goes in.
    expect(fill(cs).map((p) => p.clip_id)).toContain("c0");
  });

  it("one clip per source video per platform per 14 days", () => {
    const cs = Array.from({ length: 6 }, (_, i) => clip(i, { asset_id: "same_video", hook: `Hook ${"abcdef"[i]} unique ${i}` }));
    const planned = fill(cs, [], smart(cs));
    expect(planned.length).toBe(1);
    // A clip from that video posted a week ago keeps the rest off until two weeks have passed.
    const past: ExistingPost[] = [{ id: "p0", clip_id: "old", platform: "tiktok", scheduled_at: "2027-01-05T17:00:00.000Z", status: "posted" }];
    const s = smart(cs, { assetOf: new Map([...cs.map((c) => [c.id, c.asset_id] as [string, string]), ["old", "same_video"]]) });
    const firstDay = Date.parse("2027-01-19T00:00:00.000Z");
    for (const p of fill(cs, past, s)) expect(Date.parse(p.scheduled_at)).toBeGreaterThanOrEqual(firstDay);
  });

  it("a near-duplicate of a hook posted in the last 60 days stays off", () => {
    const cs = [clip(0, { hook: "Watch this porch come together for Sarah" }), clip(1, { hook: "Balloon arch in ten minutes flat" })];
    const past: ExistingPost[] = [{ id: "p0", clip_id: "old", platform: "tiktok", scheduled_at: "2026-12-20T17:00:00.000Z", status: "posted" }];
    const s = smart(cs, { assetOf: new Map([["c0", "a0"], ["c1", "a1"], ["old", "a9"]]), hookOf: new Map([["c0", cs[0]!.hook!], ["c1", cs[1]!.hook!], ["old", "Watch this porch come together for Sarah!"]]) });
    const ids = fill(cs, past, s).map((p) => p.clip_id);
    expect(ids).toContain("c1");
    expect(ids).not.toContain("c0");
  });
});

// ---------------------------------------------------------------- through the real Worker

const BASE = "https://studio.example";
const ctx = { waitUntil() {}, passThroughOnException() {} } as unknown as ExecutionContext;
const DAY = 86_400_000;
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

async function call<T = Record<string, unknown>>(method: string, p: string, body?: unknown): Promise<{ status: number; json: T }> {
  const r = await worker.fetch(new Request(`${BASE}${p}`, { method, headers: { cookie: await ownerCookie(env), "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) }), env, ctx);
  return { status: r.status, json: (await r.json().catch(() => ({}))) as T };
}

/** Approved reels with their files in storage; words per clip can be given. */
async function seedClips(n: number, words: (i: number) => { caption: string; hashtags: string; hook?: string } = (i) => ({ caption: `Sarah's party number ${i}, porch ready`, hashtags: "#porchparty" })) {
  raw.exec("INSERT OR IGNORE INTO dumps (id, door, notes, status) VALUES ('dmp_t', 'new', '', 'reviewed')");
  for (let i = 0; i < n; i++) {
    const w = words(i);
    raw.exec(`INSERT INTO assets (id, dump_id, file_name, mime_type, r2_key, upload_status) VALUES ('ast_${i}', 'dmp_t', 'a${i}.mp4', 'video/mp4', 'raw/dmp_t/ast_${i}', 'uploaded')`);
    raw.prepare(`INSERT INTO clips (id, asset_id, dump_id, start_s, end_s, recipe, hook_text, caption, hashtags, score, r2_key, cover_r2_key, media_token, status) VALUES (?, ?, 'dmp_t', 0, 20, 'hook_first', ?, ?, ?, ?, ?, ?, ?, 'approved')`).run(
      `clp_${i}`, `ast_${i}`, w.hook ?? `Hook ${i} ${"abcdefghijklmnopqrstuvwxyz"[i % 26]}${i}`, w.caption, w.hashtags, 90 - i, `clips/dmp_t/clp_${i}.mp4`, `clips/dmp_t/clp_${i}.jpg`, `tok${i}`.padEnd(40, "x"),
    );
    await env.FILES.put(`raw/dmp_t/ast_${i}`, new Uint8Array([1]));
    await env.FILES.put(`clips/dmp_t/clp_${i}.mp4`, new Uint8Array([2]));
    await env.FILES.put(`clips/dmp_t/clp_${i}.jpg`, new Uint8Array([3]));
  }
}

const posts = () => raw.prepare("SELECT id, clip_id, platform, scheduled_at, status, error, buffer_post_id FROM posts ORDER BY scheduled_at, id").all() as { id: string; clip_id: string; platform: string; scheduled_at: string; status: string; error: string | null; buffer_post_id: string | null }[];
const active = () => posts().filter((p) => p.status === "planned" || p.status === "in_buffer");
const events = (kind: string) => (raw.prepare("SELECT COUNT(*) AS n FROM events WHERE kind = ?").get(kind) as { n: number }).n;
const sentKinds = () => (raw.prepare("SELECT kind, provider_id FROM emails_sent ORDER BY rowid").all() as { kind: string; provider_id: string }[]);

describe("Posting on switch (pausePosting)", () => {
  it("a studio without the switch cannot turn posting off, and its Settings read as before", async () => {
    env = makeEnv(undefined);
    const s = await call<{ posting_on: boolean; upgrades: Record<string, boolean> }>("GET", "/api/settings");
    expect(s.json.posting_on).toBe(true);
    expect(Object.values(s.json.upgrades).some(Boolean)).toBe(false);
    expect((await call("PATCH", "/api/settings", { posting_on: false })).status).toBe(422);
    expect((await call("PATCH", "/api/settings", { approved_hashtags: ["#x"] })).status).toBe(422);
    expect((await call("PATCH", "/api/settings", { digest_hour: 9 })).status).toBe(422);
  });

  it("off pulls what is waiting in Buffer back onto the calendar and loads nothing; on again loads it", async () => {
    env = makeEnv(only("pausePosting"));
    resetFakeBuffer();
    await saveConnection(env, "buffer", "good-key-000000", "ok", {});
    await seedClips(2);
    const soon = (h: number) => new Date(Date.now() + h * 3600_000).toISOString();
    raw.exec(`INSERT INTO posts (id, clip_id, platform, scheduled_at) VALUES ('pst_a', 'clp_0', 'tiktok', '${soon(3)}'), ('pst_b', 'clp_1', 'tiktok', '${soon(30)}')`);
    await bufferSync(env, { force: true });
    expect(posts().find((p) => p.id === "pst_a")!.status).toBe("in_buffer");

    expect((await call("PATCH", "/api/settings", { posting_on: false })).status).toBe(200);
    expect((await call<{ posting_on: boolean }>("GET", "/api/settings")).json.posting_on).toBe(false);
    expect(events("posting.paused")).toBe(1);
    await bufferSync(env, { force: true });
    const paused = posts();
    // Anything due within ten minutes is already on its way and is left alone; everything later is pulled back.
    const tooLate = Date.now() + 10 * 60_000;
    expect(paused.filter((p) => p.status === "in_buffer" && Date.parse(p.scheduled_at) > tooLate)).toEqual([]);
    expect(paused.find((p) => p.id === "pst_a")).toMatchObject({ status: "planned", buffer_post_id: null });
    // Every slot is kept: nothing was taken off the calendar.
    expect(paused.find((p) => p.id === "pst_b")!.status).toBe("planned");

    await call("PATCH", "/api/settings", { posting_on: true });
    await bufferSync(env, { force: true });
    expect(posts().find((p) => p.id === "pst_a")!.status).toBe("in_buffer");
  });

  it("a pause with a return day sends nothing before it, then sends by itself; her own tap clears the day", async () => {
    env = makeEnv(only("pausePosting"));
    resetFakeBuffer();
    await saveConnection(env, "buffer", "good-key-000000", "ok", {});
    await seedClips(1);
    raw.exec(`INSERT INTO posts (id, clip_id, platform, scheduled_at) VALUES ('pst_a', 'clp_0', 'tiktok', '${new Date(Date.now() + 3 * 3600_000).toISOString()}')`);
    const day = (shift: number) => new Intl.DateTimeFormat("en-CA", { timeZone: "America/Chicago" }).format(new Date(Date.now() + shift * DAY));
    const back = (value: string) => raw.prepare("INSERT INTO settings (key, value) VALUES ('posting_back_on', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(value);
    const says = async () => (await call<{ posting_on: boolean; posting_back_on: string | null }>("GET", "/api/settings")).json;
    const status = async () => {
      await bufferSync(env, { force: true });
      return posts().find((p) => p.id === "pst_a")!.status;
    };
    raw.exec("INSERT INTO settings (key, value) VALUES ('posting_on', 'false') ON CONFLICT(key) DO UPDATE SET value = 'false'");

    back(JSON.stringify(day(2)));
    expect(await says()).toMatchObject({ posting_on: false, posting_back_on: day(2) });
    expect(await status()).toBe("planned");
    // A day that cannot be read never turns posting on.
    for (const bad of ['"soon"', "{broken", "20261228"]) {
      back(bad);
      expect(await says()).toMatchObject({ posting_on: false, posting_back_on: null });
    }
    expect(await status()).toBe("planned");

    back(JSON.stringify(day(0)));
    expect(await says()).toMatchObject({ posting_on: true, posting_back_on: null });
    expect(await status()).toBe("in_buffer");

    // Turned off by hand after that day: it stays off.
    await call("PATCH", "/api/settings", { posting_on: false });
    expect(await says()).toMatchObject({ posting_on: false, posting_back_on: null });
  });
});

describe("the check runs right before Buffer (postCheck)", () => {
  it("holds a stock caption with the reason and fixes generic tags on the clip itself", async () => {
    env = makeEnv(only("postCheck"));
    resetFakeBuffer();
    await saveConnection(env, "buffer", "good-key-000000", "ok", {});
    await seedClips(2, (i) => (i === 0 ? { caption: "From start to finish", hashtags: "#creator" } : { caption: "Sarah's 40th on the porch, balloons and all.", hashtags: "#behindthescenes #porchparty" }));
    const soon = new Date(Date.now() + 3 * 3600_000).toISOString();
    raw.exec(`INSERT INTO posts (id, clip_id, platform, scheduled_at) VALUES ('pst_stock', 'clp_0', 'tiktok', '${soon}'), ('pst_good', 'clp_1', 'tiktok', '${soon}')`);
    await bufferSync(env, { force: true });
    const all = posts();
    const stock = all.find((p) => p.id === "pst_stock")!;
    expect(stock.status).toBe("unscheduled");
    expect(stock.error).toMatch(/^HELD_BY_CHECK: .*stock filler/);
    expect(all.find((p) => p.id === "pst_good")!.status).toBe("in_buffer");
    const clip = raw.prepare("SELECT hashtags FROM clips WHERE id = 'clp_1'").get() as { hashtags: string };
    expect(clip.hashtags).toBe("#porchparty");
    // Every post of the stock clip is held (one per platform it was planned on), none went to Buffer.
    const stockPosts = all.filter((p) => p.clip_id === "clp_0");
    expect(stockPosts.every((p) => p.status === "unscheduled" && p.error?.startsWith("HELD_BY_CHECK"))).toBe(true);
    expect(events("post.held_by_check")).toBe(stockPosts.length);
    expect(events("post.fixed_by_check")).toBeGreaterThanOrEqual(1);
    // A held clip is not planned again on the next hourly run.
    await bufferSync(env, { force: true });
    expect(active().filter((p) => p.clip_id === "clp_0")).toEqual([]);
    expect(events("post.held_by_check")).toBe(stockPosts.length);
  });

  it("without the switch the same words go to Buffer untouched (as before)", async () => {
    env = makeEnv(undefined);
    resetFakeBuffer();
    await saveConnection(env, "buffer", "good-key-000000", "ok", {});
    await seedClips(1, () => ({ caption: "Sarah's 40th on the porch.", hashtags: "#behindthescenes #porchparty" }));
    raw.exec(`INSERT INTO posts (id, clip_id, platform, scheduled_at) VALUES ('pst_x', 'clp_0', 'tiktok', '${new Date(Date.now() + 3 * 3600_000).toISOString()}')`);
    await bufferSync(env, { force: true });
    expect(posts().find((p) => p.id === "pst_x")!.status).toBe("in_buffer");
    expect((raw.prepare("SELECT hashtags FROM clips WHERE id = 'clp_0'").get() as { hashtags: string }).hashtags).toBe("#behindthescenes #porchparty");
  });

  it("the approved hashtag list is saved cleaned", async () => {
    env = makeEnv(only("postCheck"));
    expect((await call("PATCH", "/api/settings", { approved_hashtags: "#Porch Party, memphisevents" })).status).toBe(200);
    expect((await call<{ approved_hashtags: string[] }>("GET", "/api/settings")).json.approved_hashtags).toEqual(["#Porch", "#Party", "#memphisevents"]);
  });
});

describe("select several posts on the calendar (bulkCalendar)", () => {
  async function planned() {
    resetFakeBuffer();
    await saveConnection(env, "buffer", "good-key-000000", "ok", {});
    await seedClips(4);
    expect((await call("POST", "/api/posts/plan", { start_week: 1, weeks: 1 })).status).toBe(200);
    return active();
  }

  it("is refused for a studio without the switch", async () => {
    env = makeEnv(undefined);
    const ps = await planned();
    expect((await call("POST", "/api/posts/bulk", { ids: [ps[0]!.id], action: "take_off" })).status).toBe(422);
  });

  it("Take off sticks: Fill the calendar does not put them back on that platform", async () => {
    env = makeEnv(only("bulkCalendar"));
    const ps = await planned();
    const tt = ps.filter((p) => p.platform === "tiktok");
    expect(tt.length).toBeGreaterThan(0);
    const r = await call<{ done: number; skipped: unknown[] }>("POST", "/api/posts/bulk", { ids: tt.map((p) => p.id), action: "take_off" });
    expect(r.status).toBe(200);
    expect(r.json.done).toBe(tt.length);
    const offClips = new Set(tt.map((p) => p.clip_id));
    await call("POST", "/api/posts/plan", { start_week: 1, weeks: 4 });
    expect(active().filter((p) => p.platform === "tiktok" && offClips.has(p.clip_id))).toEqual([]);
    // The hourly lane respects them too.
    await bufferSync(env, { force: true });
    expect(active().filter((p) => p.platform === "tiktok" && offClips.has(p.clip_id))).toEqual([]);
  });

  it("Move shifts the posts by whole days; Skip takes them off for a week; an already-off post is skipped with a reason", async () => {
    env = makeEnv(only("bulkCalendar"));
    const ps = await planned();
    const [a, b] = ps;
    const moved = await call<{ done: number }>("POST", "/api/posts/bulk", { ids: [a!.id], action: "move", days: 2 });
    expect(moved.json.done).toBe(1);
    expect(Date.parse(posts().find((p) => p.id === a!.id)!.scheduled_at) - Date.parse(a!.scheduled_at)).toBe(2 * DAY);
    expect((await call("POST", "/api/posts/bulk", { ids: [a!.id], action: "move", days: 0 })).status).toBe(400);

    await call("POST", "/api/posts/bulk", { ids: [b!.id], action: "skip" });
    expect(posts().find((p) => p.id === b!.id)!.error).toMatch(/^SKIPPED_UNTIL:/);
    const again = await call<{ done: number; skipped: { id: string; reason: string }[] }>("POST", "/api/posts/bulk", { ids: [b!.id], action: "take_off" });
    expect(again.json.done).toBe(0);
    expect(again.json.skipped[0]!.reason).toMatch(/already off/);
  });

  it("Change words and Change hashtags edit every selected clip's words once", async () => {
    env = makeEnv(only("bulkCalendar"));
    const ps = await planned();
    const one = ps[0]!;
    const w = await call<{ done: number }>("POST", "/api/posts/bulk", { ids: [one.id], action: "edit_words", find: "porch ready", replace: "ready for guests" });
    expect(w.status).toBe(200);
    const c1 = raw.prepare("SELECT caption FROM clips WHERE id = ?").get(one.clip_id) as { caption: string };
    expect(c1.caption).toMatch(/ready for guests/);
    await call("POST", "/api/posts/bulk", { ids: [one.id], action: "hashtags", tags: ["#memphisevents"], mode: "add" });
    const c2 = raw.prepare("SELECT caption, hashtags FROM clips WHERE id = ?").get(one.clip_id) as { caption: string; hashtags: string };
    expect(`${c2.caption} ${c2.hashtags}`).toMatch(/#memphisevents/);
    expect(events("posts.bulk")).toBe(2);
  });
});

describe("one email a day (emailDigest)", () => {
  const notice = (kind: string, subject: string) => sendEmail(env, { kind: kind as never, to: ["owner@studio.example"], subject, html: "", text: `${subject}\nThe details.` });

  it("without the switch every notice goes out on its own, as before", async () => {
    env = makeEnv(undefined);
    await notice("clips_ready", "3 clips are ready");
    expect(sentKinds()).toEqual([{ kind: "clips_ready", provider_id: expect.stringMatching(/^fake_/) }]);
    expect(await digestTick(env)).toBe("off");
  });

  it("notices wait for the day's digest; one digest goes out at her hour, only on days with news", async () => {
    env = makeEnv(only("emailDigest"));
    expect((await call("PATCH", "/api/settings", { digest_days: "daily" })).status).toBe(200);
    // 7am Central on a Tuesday: before the default 8am digest hour.
    const early = Date.parse("2026-12-15T13:00:00.000Z");
    const late = Date.parse("2026-12-15T15:00:00.000Z");
    expect(await digestTick(env, late)).toBe("nothing"); // no news, no email
    await notice("clips_ready", "3 clips are ready");
    await notice("weekly_recap", "Your week");
    expect(sentKinds().every((r) => r.provider_id.startsWith("digest_"))).toBe(true);
    expect(await digestTick(env, early)).toBe("not_time");
    expect(await digestTick(env, late)).toBe("sent");
    expect(await digestTick(env, late + 3600_000)).toBe("already");
    expect(sentKinds().filter((r) => r.kind === "digest").length).toBe(1);
  });

  it("login codes go on their own; posting-stopped notices are grouped to one email an hour", async () => {
    env = makeEnv(only("emailDigest"));
    await notice("login_code", "Your code");
    expect(sentKinds()[0]).toMatchObject({ kind: "login_code", provider_id: expect.stringMatching(/^fake_/) });
    await notice("posting_problem", "TikTok refused a post");
    await notice("connection_needs_you", "Buffer needs you");
    const now = Date.parse("2026-12-15T15:10:00.000Z");
    expect(await stoppedTick(env, now)).toBe("sent");
    expect(sentKinds().filter((r) => r.kind === "posting_stopped").length).toBe(1);
    await notice("posting_problem", "Instagram refused a post");
    expect(await stoppedTick(env, now + 10 * 60_000)).toBe("already"); // same hour: waits
    expect(await stoppedTick(env, now + 60 * 60_000)).toBe("sent");
    expect(sentKinds().filter((r) => r.kind === "posting_stopped").length).toBe(2);
  });

  it("Settings can move the digest hour or make it Mondays only", async () => {
    env = makeEnv(only("emailDigest"));
    expect((await call("PATCH", "/api/settings", { digest_hour: 4 })).status).toBe(422);
    expect((await call("PATCH", "/api/settings", { digest_hour: 18, digest_days: "monday" })).status).toBe(200);
    const s = (await call<{ digest_hour: number; digest_days: string }>("GET", "/api/settings")).json;
    expect(s).toMatchObject({ digest_hour: 18, digest_days: "monday" });
    await notice("clips_ready", "3 clips are ready");
    expect(await digestTick(env, Date.parse("2026-12-16T01:00:00.000Z"))).toBe("not_time"); // Tue 7pm Central
    expect(await digestTick(env, Date.parse("2026-12-22T01:00:00.000Z"))).toBe("sent"); // Mon 7pm Central
  });
});
