// A Buffer delete that Buffer does not confirm (refused, rate limited, outage) changes nothing about
// the post: it keeps its Buffer id and stays "in Buffer", is asked again, is reported, and the same
// clip is never sent a second time while the first copy may still be there.
import { afterEach, describe, expect, it, vi } from "vitest";
import worker from "@worker/index";
import type { Env } from "@worker/env";
import { bufferSync } from "@worker/crons/buffer-sync";
import { pullBack } from "@worker/lib/clipping";
import { disconnect, saveConnection } from "@worker/lib/connections";
import { applyDumpClips } from "@worker/jobs/cut";
import fixtureJson from "./fixtures/cut-result.sample.json";
import { setSetting } from "@worker/lib/db";
import { POSTING_ON_KEY } from "@worker/lib/upgrades";
import { planAhead } from "@worker/routes/posts";
import { FakeBuffer, getBuffer, resetFakeBuffer } from "@worker/services/buffer";
import { sqliteD1 } from "./helpers/sqlite-d1";
import { memoryR2 } from "./helpers/r2-memory";
import { ownerCookie } from "./helpers/owner-session";

const BASE = "https://studio.example";
const ctx = { waitUntil() {}, passThroughOnException() {} } as unknown as ExecutionContext;
let env: Env;
let raw: ReturnType<typeof sqliteD1>["raw"];

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const HOURS = 3600_000;
const at = (ms: number) => new Date(Date.now() + ms).toISOString();

/** One approved clip with one TikTok post; `inBuffer` = it already waits in Buffer as that id. */
async function studio(opts: { when?: string; inBuffer?: string; hook?: string } = {}) {
  const d = sqliteD1();
  raw = d.raw;
  env = {
    DB: d.DB, FILES: memoryR2().FILES, ASSETS: { fetch: async () => new Response("") }, APP_NAME: "Demo Studio",
    OWNER_EMAIL: "owner@studio.example", STUDIO_SLUG: "demo", FAKE_SERVICES: "1", PUBLIC_BASE_URL: BASE,
    AUDIENCE_TIMEZONE: "America/Chicago", SESSION_SECRET: "s", SECRETS_KEY: "YcLVEjArFviauClfN6thsYumeyr3wqfUT9D2VnMNTm0=",
    JOB_SHARED_SECRET: "j", UPGRADES: JSON.stringify({ pausePosting: true, bulkCalendar: true, calendarQueue: true, smartFill: true }),
  } as unknown as Env;
  resetFakeBuffer();
  await saveConnection(env, "buffer", "good-key-000000", "ok", {});
  raw.exec("INSERT INTO dumps (id, door, notes, status) VALUES ('dmp_t', 'new', '', 'reviewed')");
  raw.exec("INSERT INTO assets (id, dump_id, file_name, mime_type, r2_key, upload_status) VALUES ('ast_0', 'dmp_t', 'a.mp4', 'video/mp4', 'raw/a', 'uploaded')");
  raw.prepare("INSERT INTO clips (id, asset_id, dump_id, start_s, end_s, recipe, hook_text, caption, hashtags, score, r2_key, cover_r2_key, media_token, status, platforms) VALUES ('clp_0', 'ast_0', 'dmp_t', 0, 20, 'hook_first', ?, 'Sarah party, porch ready', '#porchparty', 90, 'clips/c.mp4', 'clips/c.jpg', ?, 'approved', '[\"tiktok\"]')").run(opts.hook ?? "Watch this porch", "tok0".padEnd(32, "x"));
  await env.FILES.put("raw/a", new Uint8Array([1]));
  await env.FILES.put("clips/c.mp4", new Uint8Array([2]));
  await env.FILES.put("clips/c.jpg", new Uint8Array([3]));
  raw.prepare("INSERT INTO posts (id, clip_id, platform, scheduled_at, status, buffer_post_id) VALUES ('pst_a', 'clp_0', 'tiktok', ?, ?, ?)").run(opts.when ?? at(3 * HOURS), opts.inBuffer ? "in_buffer" : "planned", opts.inBuffer ?? null);
}

type Row = { status: string; buffer_post_id: string | null; error: string | null; scheduled_at: string };
const post = () => raw.prepare("SELECT status, buffer_post_id, error, scheduled_at FROM posts WHERE id = 'pst_a'").get() as Row;
const light = () => raw.prepare("SELECT light, note FROM health WHERE name = 'Buffer take-backs'").get() as { light: string; note: string } | undefined;
const run = () => bufferSync(env, { force: true });
const refuse = () => vi.spyOn(FakeBuffer.prototype, "deletePost").mockResolvedValue(false);
const creates = () => vi.spyOn(FakeBuffer.prototype, "createPost");
const answers = (status: "queued" | "posted" | "failed" | "unknown", more: { error?: string; gone?: boolean } = {}) =>
  vi.spyOn(FakeBuffer.prototype, "getPost").mockImplementation(async (id) => ({ id, status, url: null, error: more.error ?? null, ...(more.gone && { gone: true }) }));
const call = async (method: string, path: string, body?: unknown) =>
  worker.fetch(new Request(`${BASE}${path}`, { method, headers: { cookie: await ownerCookie(env), "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) }), env, ctx);
const untouched = (when: string) => expect(post()).toMatchObject({ status: "in_buffer", buffer_post_id: "bp_1", scheduled_at: when });

describe("the real Buffer client confirms a delete or answers false", () => {
  const real = { FAKE_SERVICES: "0" } as unknown as Env;
  /** Each fetch takes the next answer; returns how many were asked. */
  function buffer(...answersInOrder: (object | number | Error)[]) {
    const asked = vi.fn(async () => {
      const a = answersInOrder[asked.mock.calls.length - 1]!;
      if (a instanceof Error) throw a;
      return typeof a === "number" ? new Response("{}", { status: a }) : new Response(JSON.stringify(a), { status: 200 });
    });
    vi.stubGlobal("fetch", asked);
    return asked;
  }
  const del = async () => (await getBuffer(real, "k")).deletePost("p1");
  const refused = { data: { deletePost: { __typename: "VoidMutationError", message: "Could not delete." } } };
  const notFound = { errors: [{ message: "Post not found", extensions: { code: "NOT_FOUND" } }], data: null };

  it("DeletePostSuccess is true", async () => {
    buffer({ data: { deletePost: { __typename: "DeletePostSuccess" } } });
    expect(await del()).toBe(true);
  });
  it("NOT_FOUND on the delete is true: already gone", async () => {
    buffer(notFound);
    expect(await del()).toBe(true);
  });
  it("a refusal for a post Buffer no longer has is true", async () => {
    buffer(refused, notFound);
    expect(await del()).toBe(true);
  });
  it("a refusal for a post Buffer still has is false", async () => {
    buffer(refused, { data: { post: { id: "p1", status: "scheduled", error: null, externalLink: null } } });
    expect(await del()).toBe(false);
  });
  it("a refusal and then no answer is false", async () => {
    buffer(refused, new Error("offline"));
    expect(await del()).toBe(false);
  });
  it.each([
    ["a rate limit", 429 as const],
    ["a server error", 503 as const],
    ["a dead network", new Error("offline")],
    ["Buffer's own error", { errors: [{ message: "Something went wrong", extensions: { code: "UNEXPECTED" } }], data: null }],
    ["a bad key", { errors: [{ message: "no", extensions: { code: "UNAUTHORIZED" } }], data: null }],
  ])("%s is false", async (_name, answer) => {
    buffer(answer);
    expect(await del()).toBe(false);
  });
});

describe("posting switched off", () => {
  it("a refused delete keeps the id, says so, is asked once a run, and posting back on sends no second copy", async () => {
    await studio();
    await run();
    const id = post().buffer_post_id!;
    expect(post().status).toBe("in_buffer");
    const del = refuse();
    const made = creates();
    await setSetting(env.DB, POSTING_ON_KEY, false);
    await run();
    await run();
    expect(post()).toMatchObject({ status: "in_buffer", buffer_post_id: id });
    expect(del).toHaveBeenCalledTimes(2);
    expect(light()).toMatchObject({ light: "red" });
    expect(light()!.note).toMatch(/1 post\(s\).*may still go out/);

    await setSetting(env.DB, POSTING_ON_KEY, true);
    await run();
    expect(made).not.toHaveBeenCalled();
    expect(post()).toMatchObject({ status: "in_buffer", buffer_post_id: id });
  });

  it("once Buffer confirms, the post waits on the calendar, the light goes, and it is sent once", async () => {
    await studio();
    await run();
    const del = refuse();
    await setSetting(env.DB, POSTING_ON_KEY, false);
    await run();
    del.mockRestore();
    await run();
    expect(post()).toMatchObject({ status: "planned", buffer_post_id: null });
    expect(light()).toBeUndefined();
    const made = creates();
    await setSetting(env.DB, POSTING_ON_KEY, true);
    await run();
    await run();
    expect(made).toHaveBeenCalledTimes(1);
  });
});

describe("a clip that is no longer approved", () => {
  const draft = () => raw.exec("UPDATE clips SET status = 'draft'");

  it("a refused delete keeps the id; the next run asks again and then takes it off", async () => {
    await studio({ inBuffer: "bp_1" });
    draft();
    const when = post().scheduled_at;
    const del = refuse();
    await run();
    untouched(when);
    expect(light()).toMatchObject({ light: "red" });
    del.mockRestore();
    await run();
    expect(post()).toMatchObject({ status: "unscheduled", buffer_post_id: null });
    expect(light()).toBeUndefined();
  });

  it("past its time and already sent: never deleted, recorded as posted", async () => {
    await studio({ inBuffer: "bp_1", when: at(-HOURS) });
    draft();
    answers("posted");
    const del = vi.spyOn(FakeBuffer.prototype, "deletePost");
    await run();
    expect(del).not.toHaveBeenCalled();
    expect(post()).toMatchObject({ status: "posted", buffer_post_id: "bp_1" });
  });

  it("past its time and Buffer cannot say: kept as it is", async () => {
    await studio({ inBuffer: "bp_1", when: at(-HOURS) });
    draft();
    answers("unknown");
    const del = vi.spyOn(FakeBuffer.prototype, "deletePost");
    await run();
    expect(del).not.toHaveBeenCalled();
    expect(post()).toMatchObject({ status: "in_buffer", buffer_post_id: "bp_1" });
    expect(light()).toMatchObject({ light: "red" });
  });
});

describe("a post that errored and whose copy Buffer will not clear", () => {
  it("is never sent again while the copy is there, and is retried once Buffer no longer has it", async () => {
    await studio({ inBuffer: "bp_1", when: at(-HOURS) });
    const got = answers("failed", { error: "Video too long" });
    const del = refuse();
    const made = creates();
    await run();
    await run();
    expect(made).not.toHaveBeenCalled();
    expect(del).toHaveBeenCalledTimes(2);
    expect(post()).toMatchObject({ status: "in_buffer", buffer_post_id: "bp_1", error: "TAKE_BACK: Video too long" });
    expect(light()).toMatchObject({ light: "red" });

    // She deleted it in Buffer herself: Buffer now answers "not found".
    got.mockRestore();
    del.mockRestore();
    answers("unknown", { gone: true });
    await run();
    expect(made).toHaveBeenCalledTimes(1);
    expect(post().buffer_post_id).not.toBe("bp_1");
    expect(light()).toBeUndefined();
  });

  it("an unapproved clip's errored copy gets one try a run and no second copy", async () => {
    await studio({ inBuffer: "bp_1", when: at(-HOURS) });
    raw.exec("UPDATE clips SET status = 'draft'");
    answers("failed", { error: "Video too long" });
    const del = refuse();
    const made = creates();
    await run();
    expect(del).toHaveBeenCalledTimes(1);
    expect(made).not.toHaveBeenCalled();
    expect(post()).toMatchObject({ status: "in_buffer", buffer_post_id: "bp_1" });
  });
});

describe("out of season and campaign posts the run pulls", () => {
  it("a refused delete keeps an out-of-season post in Buffer and hands its id to the run", async () => {
    await studio({ inBuffer: "bp_1", when: "2035-07-10T17:00:00.000Z", hook: "Christmas porch" });
    refuse();
    const kept = new Set<string>();
    await planAhead(env, { respectHeld: true, kept });
    expect(post()).toMatchObject({ status: "in_buffer", buffer_post_id: "bp_1" });
    expect([...kept]).toEqual(["pst_a"]);
  });

  it("pull it back: a post that already went out is reported as out, not deleted", async () => {
    await studio({ inBuffer: "bp_1", when: at(-HOURS) });
    raw.exec("PRAGMA foreign_keys = OFF");
    raw.exec("UPDATE clips SET campaign_id = 'cmp_1'");
    const del = vi.spyOn(FakeBuffer.prototype, "deletePost");
    expect(await pullBack(env, "clp_0", await getBuffer(env), "owner")).toMatchObject({ ok: true, pulled: 0, alreadyOut: ["tiktok"] });
    expect(del).not.toHaveBeenCalled();
    expect(post()).toMatchObject({ status: "in_buffer", buffer_post_id: "bp_1" });
  });
});

describe("the owner's taps when Buffer refuses", () => {
  const later = () => {
    const d = new Date(post().scheduled_at);
    d.setUTCDate(d.getUTCDate() + 2);
    return d.toISOString();
  };
  const message = async (r: Response) => ((await r.json()) as { error: string }).error;

  it.each([
    ["take off", () => call("POST", "/api/posts/pst_a/unschedule")],
    ["move", () => call("PATCH", "/api/posts/pst_a", { scheduled_at: later() })],
    ["redo now", () => call("POST", "/api/posts/pst_a/redo-now", { parts: ["caption"] })],
  ])("%s: 502, says to delete it in Buffer, changes nothing", async (_name, tap) => {
    await studio({ inBuffer: "bp_1" });
    const when = post().scheduled_at;
    refuse();
    const r = await tap();
    expect(r.status).toBe(502);
    expect(await message(r)).toMatch(/Delete it in Buffer now/);
    untouched(when);
    expect(raw.prepare("SELECT redo_now FROM clips").get()).toEqual({ redo_now: null });
  });

  it.each([
    ["take off", () => call("POST", "/api/posts/pst_a/unschedule")],
    ["move", () => call("PATCH", "/api/posts/pst_a", { scheduled_at: at(48 * HOURS) })],
    ["redo now", () => call("POST", "/api/posts/pst_a/redo-now", { parts: ["caption"] })],
  ])("%s after it already went out: 409, nothing deleted", async (_name, tap) => {
    await studio({ inBuffer: "bp_1", when: at(-HOURS) });
    const when = post().scheduled_at;
    answers("posted");
    const del = vi.spyOn(FakeBuffer.prototype, "deletePost");
    const r = await tap();
    expect(r.status).toBe(409);
    expect(await message(r)).toMatch(/already went out/);
    expect(del).not.toHaveBeenCalled();
    untouched(when);
  });

  async function pair() {
    await studio({ inBuffer: "bp_1" });
    raw.prepare("INSERT INTO posts (id, clip_id, platform, scheduled_at, status, buffer_post_id) VALUES ('pst_b', 'clp_0', 'instagram', ?, 'in_buffer', 'bp_2')").run(at(5 * HOURS));
  }
  const both = () => raw.prepare("SELECT id, status, buffer_post_id, scheduled_at FROM posts ORDER BY id").all() as Row[];

  it("swap, first one refused: neither changes", async () => {
    await pair();
    const before = both();
    refuse();
    expect((await call("POST", "/api/posts/swap", { a: "pst_a", b: "pst_b" })).status).toBe(502);
    expect(both()).toEqual(before);
  });

  it("swap, second one refused: the first is recorded as out of Buffer, times unchanged", async () => {
    await pair();
    const [a, b] = both();
    vi.spyOn(FakeBuffer.prototype, "deletePost").mockImplementation(async (id) => id === "bp_1");
    expect((await call("POST", "/api/posts/swap", { a: "pst_a", b: "pst_b" })).status).toBe(502);
    expect(both()).toEqual([{ ...a, status: "planned", buffer_post_id: null }, b]);
  });

  it.each([
    ["take_off", {}],
    ["skip", {}],
    ["move", { days: 2 }],
    ["redo", { notes: "Shorter, please" }],
    ["edit_words", { find: "porch", replace: "patio" }],
    ["hashtags", { mode: "add", tags: "#patio" }],
  ])("bulk %s: left as it is and named as skipped", async (action, more) => {
    await studio({ inBuffer: "bp_1" });
    const when = post().scheduled_at;
    const clip = () => raw.prepare("SELECT status, caption, hashtags FROM clips WHERE id = 'clp_0'").get();
    const before = clip();
    refuse();
    const r = (await (await call("POST", "/api/posts/bulk", { ids: ["pst_a"], action, ...more })).json()) as { done: number; skipped: { reason: string }[] };
    expect(r.done).toBe(0);
    expect(r.skipped).toHaveLength(1);
    expect(r.skipped[0]!.reason).toMatch(/Delete it in Buffer now/);
    untouched(when);
    expect(clip()).toEqual(before);
  });
});

const draftClip = () => raw.exec("UPDATE clips SET status = 'draft'");
const campaignClip = () => {
  raw.exec("PRAGMA foreign_keys = OFF");
  raw.exec("UPDATE clips SET campaign_id = 'cmp_1'");
};
const second = (when: string) => raw.prepare("INSERT INTO posts (id, clip_id, platform, scheduled_at, status, buffer_post_id) VALUES ('pst_b', 'clp_0', 'instagram', ?, 'in_buffer', 'bp_2')").run(when);
const ids = () => (raw.prepare("SELECT buffer_post_id AS id FROM posts ORDER BY id").all() as { id: string | null }[]).map((r) => r.id);
/** The studio goes live: every request out is counted, and Buffer's get the given answer. */
function live(answer: () => Response) {
  (env as unknown as { FAKE_SERVICES: string }).FAKE_SERVICES = "0";
  const asked = vi.fn(async (_url: unknown) => answer());
  vi.stubGlobal("fetch", asked);
  return () => asked.mock.calls.filter((c) => String(c[0]).includes("buffer.com")).length;
}

describe("a live studio with Buffer disconnected", () => {
  async function disconnected(when?: string) {
    await studio({ inBuffer: "bp_1", when });
    await disconnect(env, "buffer");
    live(() => new Response("{}", { status: 500 }));
  }

  it.each([
    ["take off", () => call("POST", "/api/posts/pst_a/unschedule")],
    ["move", () => call("PATCH", "/api/posts/pst_a", { scheduled_at: at(48 * HOURS) })],
  ])("%s: 502 and the id stays", async (_name, tap) => {
    await disconnected();
    const when = post().scheduled_at;
    expect((await tap()).status).toBe(502);
    untouched(when);
  });

  it("the posting-off run keeps the id and lights red", async () => {
    await disconnected();
    const when = post().scheduled_at;
    await setSetting(env.DB, POSTING_ON_KEY, false);
    await run();
    untouched(when);
    expect(light()).toMatchObject({ light: "red" });
  });

  it("past its time, the post is read as unknown: not posted, not gone", async () => {
    await disconnected(at(-HOURS));
    const when = post().scheduled_at;
    draftClip();
    await run();
    untouched(when);
    expect(light()).toMatchObject({ light: "red" });
  });
});

describe("after Buffer says we asked too often, nothing more is asked that run", () => {
  const status429 = () => new Response("{}", { status: 429 });
  const code = () => new Response(JSON.stringify({ errors: [{ message: "slow down", extensions: { code: "RATE_LIMIT_EXCEEDED" } }], data: null }));

  it.each([
    ["a 429", status429, "Watch this porch", "2035-03-10T17:00:00.000Z"],
    ["the rate limit code", code, "Watch this porch", "2035-03-10T17:00:00.000Z"],
    ["a 429 on an out-of-season post", status429, "Christmas porch", "2035-07-10T17:00:00.000Z"],
  ])("%s: one request, both posts kept", async (_name, answer, hook, when) => {
    await studio({ inBuffer: "bp_1", when, hook });
    second(when);
    const asked = live(answer);
    await setSetting(env.DB, POSTING_ON_KEY, false);
    await run();
    expect(asked()).toBe(1);
    expect(ids()).toEqual(["bp_1", "bp_2"]);
  });
});

describe("a post a day past its time that Buffer keeps is asked about every six hours", () => {
  afterEach(() => vi.useRealTimers());
  const hour = (h: number) => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date(Date.UTC(2035, 0, 10, h)));
  };
  const old = "2035-01-08T17:00:00.000Z";

  it("unapproved: skipped between the six-hour slots, still on the red light", async () => {
    hour(7);
    await studio({ inBuffer: "bp_1", when: old });
    draftClip();
    answers("queued");
    const del = refuse();
    await bufferSync(env);
    expect(del).not.toHaveBeenCalled();
    expect(post()).toMatchObject({ status: "in_buffer", buffer_post_id: "bp_1" });
    expect(light()).toMatchObject({ light: "red" });
    hour(12);
    await bufferSync(env);
    expect(del).toHaveBeenCalledTimes(1);
  });

  it("less than a day past its time: asked every hour", async () => {
    hour(7);
    await studio({ inBuffer: "bp_1", when: "2035-01-10T05:00:00.000Z" });
    draftClip();
    answers("queued");
    const del = refuse();
    await bufferSync(env);
    expect(del).toHaveBeenCalledTimes(1);
  });

  it("an errored copy already refused: not read again until the slot", async () => {
    hour(7);
    await studio({ inBuffer: "bp_1", when: old });
    raw.exec("UPDATE posts SET error = 'TAKE_BACK: Instagram said no'");
    const read = answers("failed", { error: "Instagram said no" });
    refuse();
    await bufferSync(env);
    expect(read).not.toHaveBeenCalled();
    expect(light()).toMatchObject({ light: "red" });
    hour(12);
    await bufferSync(env);
    expect(read).toHaveBeenCalled();
  });

  it("a campaign post is taken back at once the first time, then only in the slot", async () => {
    hour(7);
    await studio({ inBuffer: "bp_1", when: old });
    campaignClip();
    const read = answers("queued");
    const del = refuse();
    await bufferSync(env);
    expect(del).toHaveBeenCalledTimes(1);
    const reads = read.mock.calls.length;
    hour(8);
    await bufferSync(env);
    expect(del).toHaveBeenCalledTimes(1);
    expect(read.mock.calls.length).toBe(reads);
    hour(12);
    await bufferSync(env);
    expect(del).toHaveBeenCalledTimes(2);
  });
});

describe("an update after a delete never wipes a newer Buffer id", () => {
  /** Buffer confirms, but by then the row holds another copy's id. */
  const raced = () => vi.spyOn(FakeBuffer.prototype, "deletePost").mockImplementation(async (id) => {
    raw.prepare("UPDATE posts SET buffer_post_id = 'bp_new' WHERE buffer_post_id = ?").run(id);
    return true;
  });
  const postingOff = async () => {
    await setSetting(env.DB, POSTING_ON_KEY, false);
    await run();
  };

  it.each<[string, () => unknown, { when?: string; hook?: string }?]>([
    ["take off", () => call("POST", "/api/posts/pst_a/unschedule")],
    ["move", () => call("PATCH", "/api/posts/pst_a", { scheduled_at: at(48 * HOURS) })],
    ["redo now", () => call("POST", "/api/posts/pst_a/redo-now", { parts: ["caption"] })],
    ["bulk take off", () => call("POST", "/api/posts/bulk", { ids: ["pst_a"], action: "take_off" })],
    ["bulk move", () => call("POST", "/api/posts/bulk", { ids: ["pst_a"], action: "move", days: 2 })],
    ["bulk edit", () => call("POST", "/api/posts/bulk", { ids: ["pst_a"], action: "edit_words", find: "porch", replace: "patio" })],
    ["unapproved clip", async () => { draftClip(); await run(); }],
    ["posting off", postingOff],
    ["out of season", () => planAhead(env, { respectHeld: true }), { when: "2035-07-10T17:00:00.000Z", hook: "Christmas porch" }],
    ["campaign hold", async () => { campaignClip(); await run(); }],
    ["pull it back", async () => { campaignClip(); await pullBack(env, "clp_0", await getBuffer(env), "owner"); }],
    ["errored copy", async () => { answers("failed", { error: "no" }); creates().mockResolvedValue({ ok: false, error: "no" } as never); await run(); }, { when: at(-HOURS) }],
  ])("%s", async (_name, act, opts) => {
    await studio({ inBuffer: "bp_1", ...opts });
    raced();
    await act();
    expect(post().buffer_post_id).toBe("bp_new");
  });

  it("swap: says the post changed", async () => {
    await studio({ inBuffer: "bp_1" });
    second(at(5 * HOURS));
    raced();
    expect((await call("POST", "/api/posts/swap", { a: "pst_a", b: "pst_b" })).status).toBe(409);
    expect(ids()[0]).toBe("bp_new");
  });
});

describe("a re-cut", () => {
  it("does not delete a clip whose post still waits in Buffer", async () => {
    await studio({ inBuffer: "bp_1" });
    draftClip();
    raw.exec("UPDATE assets SET duration_s = 60");
    await env.FILES.put("clips/dmp_t/new.mp4", new Uint8Array([4]));
    await env.FILES.put("clips/dmp_t/new.jpg", new Uint8Array([5]));
    const clip = { ...fixtureJson.result.clips[0]!, asset_id: "ast_0", r2_key: "clips/dmp_t/new.mp4", cover_r2_key: "clips/dmp_t/new.jpg", start_s: 0, end_s: 10, parts: null, part_assets: null, hero_asset_id: "ast_0", files_used: ["ast_0"] };
    await applyDumpClips(env, "job_1", "dmp_t", { engine: fixtureJson.result.engine, clips: [clip] }, {});
    expect(post()).toMatchObject({ status: "in_buffer", buffer_post_id: "bp_1" });
    expect(raw.prepare("SELECT COUNT(*) AS n FROM clips").get()).toEqual({ n: 2 });
  });
});

describe("a send Buffer never answered", () => {
  const send = FakeBuffer.prototype.createPost;
  /** The next send gets no answer; `made` = Buffer took the post before the reply was lost. */
  const lose = (made = true) =>
    creates().mockImplementationOnce(async function (this: FakeBuffer, input) {
      if (made) await send.call(this, input);
      return { ok: false, id: null, error: "Buffer did not answer.", unanswered: true };
    });
  const marker = () => (raw.prepare("SELECT create_unanswered AS m, retries FROM posts WHERE id = 'pst_a'").get() as { m: string | null; retries: number });
  /** The ids of the live copies Buffer holds of the send on the row, or of `sent`. */
  const copies = async (sent: string) => {
    const m = JSON.parse(sent) as { channel: string; text: string; due: string };
    return (await new FakeBuffer("good-key").findPosts({ channelId: m.channel, text: m.text, due: m.due }))!.filter((p) => p.same).map((p) => p.id);
  };
  const sendsLight = () => raw.prepare("SELECT light, note FROM health WHERE name = 'Buffer sends'").get() as { light: string; note: string } | undefined;

  it("that Buffer took is found and kept, not sent again", async () => {
    await studio();
    const made = lose();
    await run();
    expect(post()).toMatchObject({ status: "planned", buffer_post_id: null });
    expect(post().error).toMatch(/do not know if it has this post/);
    expect(sendsLight()).toMatchObject({ light: "red" });
    const [id] = await copies(marker().m!);
    await run();
    expect(made).toHaveBeenCalledTimes(1);
    expect(post()).toMatchObject({ status: "in_buffer", buffer_post_id: id, error: null });
    expect(marker().m).toBeNull();
    expect(sendsLight()).toBeUndefined();
  });

  it("that Buffer never got is sent once more", async () => {
    await studio();
    const made = lose(false);
    await run();
    await run();
    expect(made).toHaveBeenCalledTimes(2);
    expect(post().status).toBe("in_buffer");
    expect(marker().m).toBeNull();
  });

  it("is held while Buffer cannot be read: never sent, never failed, and it says so", async () => {
    await studio();
    const made = lose();
    await run();
    vi.spyOn(FakeBuffer.prototype, "findPosts").mockResolvedValue(null);
    await run();
    await run();
    await run();
    expect(made).toHaveBeenCalledTimes(1);
    expect(post()).toMatchObject({ status: "planned", buffer_post_id: null });
    expect(marker()).toMatchObject({ retries: 0 });
    expect(marker().m).not.toBeNull();
    expect(sendsLight()!.note).toMatch(/1 post\(s\).*not sent again/);
  });

  it("then taken off the calendar: the copy Buffer holds is taken back", async () => {
    await studio();
    lose();
    await run();
    const sent = marker().m!;
    expect((await call("POST", "/api/posts/pst_a/unschedule")).status).toBe(200);
    await run();
    expect(await copies(sent)).toHaveLength(0);
    expect(post()).toMatchObject({ status: "unscheduled", buffer_post_id: null });
    expect(marker().m).toBeNull();
  });

  it("then moved: the copy at the old time is taken back and one goes at the new time", async () => {
    await studio();
    const made = lose();
    await run();
    const sent = marker().m!;
    expect((await call("PATCH", "/api/posts/pst_a", { scheduled_at: at(48 * HOURS) })).status).toBe(200);
    await run();
    expect(await copies(sent)).toHaveLength(0);
    expect(made).toHaveBeenCalledTimes(2);
    expect(post().status).toBe("in_buffer");
    expect(post().buffer_post_id).not.toBeNull();
  });

  it("that Buffer answered with a refusal is tried again as before", async () => {
    await studio();
    const made = creates().mockResolvedValueOnce({ ok: false, id: null, error: "Too long." });
    await run();
    expect(marker().m).toBeNull();
    expect(post().error).toBe("Too long.");
    await run();
    expect(made).toHaveBeenCalledTimes(2);
    expect(post().status).toBe("in_buffer");
  });

  it("of a second try, after an errored copy, is found too", async () => {
    await studio({ inBuffer: "bp_1", when: at(-HOURS) });
    const read = answers("failed", { error: "no" });
    const made = lose();
    await run();
    read.mockRestore();
    answers("queued");
    const [id] = await copies(marker().m!);
    await run();
    expect(made).toHaveBeenCalledTimes(1);
    expect(post()).toMatchObject({ status: "in_buffer", buffer_post_id: id });
  });

  it("keeps its words and video until it is settled: edit, Redo now and bulk edit are refused", async () => {
    await studio();
    lose();
    await run();
    const clip = () => raw.prepare("SELECT caption, hashtags, hook_text, words_pending, redo_now FROM clips WHERE id = 'clp_0'").get();
    const before = clip();
    expect((await call("PATCH", "/api/clips/clp_0", { caption: "New words" })).status).toBe(409);
    expect((await call("POST", "/api/posts/pst_a/redo-now", { parts: ["caption"] })).status).toBe(409);
    const bulk = (await (await call("POST", "/api/posts/bulk", { ids: ["pst_a"], action: "edit_words", find: "porch", replace: "patio" })).json()) as { done: number };
    expect(bulk.done).toBe(0);
    expect(clip()).toEqual(before);
    await run();
    expect((await call("PATCH", "/api/clips/clp_0", { caption: "New words" })).status).toBe(409); // now in Buffer
  });

  it("is held while Buffer has a post at that time with other words: no second copy", async () => {
    await studio();
    const made = creates().mockImplementationOnce(async function (this: FakeBuffer, input) {
      await send.call(this, { ...input, text: `${input.text} (changed)` });
      return { ok: false, id: null, error: "Buffer did not answer.", unanswered: true };
    });
    await run();
    await run();
    expect(made).toHaveBeenCalledTimes(1);
    expect(post()).toMatchObject({ status: "planned", buffer_post_id: null });
    expect(marker().m).not.toBeNull();
    expect(sendsLight()!.note).toMatch(/may still go out/);
  });

  /** Buffer takes the send with other words and the reply is lost: only she can say whose it is. */
  const lookAlike = () =>
    creates().mockImplementationOnce(async function (this: FakeBuffer, input) {
      await send.call(this, { ...input, text: `${input.text} (changed)` });
      return { ok: false, id: null, error: "Buffer did not answer.", unanswered: true };
    });
  const see = async () => (await (await call("GET", "/api/posts/item/pst_a/buffer")).json()) as { result: string; posts?: { id: string; text: string }[] };
  const notMine = async (seen: string[]) => (await call("POST", "/api/posts/item/pst_a/not-mine", { seen })).status;

  it("with other words at that time: she is shown them, and only what she saw lets hers go, once", async () => {
    await studio();
    const made = lookAlike();
    await run();
    expect(await (await call("GET", "/api/posts/item/pst_a")).json()).toMatchObject({ held: true });
    const look = await see();
    expect(look).toMatchObject({ result: "other", posts: [{ text: expect.stringMatching(/\(changed\)$/) }] });
    expect(await notMine([])).toBe(409);
    expect(marker().m).not.toBeNull();
    const answer = await call("POST", "/api/posts/item/pst_a/not-mine", { seen: look.posts!.map((p) => p.id) });
    expect(answer.status).toBe(200);
    // She is told it waits on posting being on and on room in Buffer, never just "the next check".
    expect(await answer.json()).toMatchObject({ said: expect.stringMatching(/posting is on.*room/) });
    expect(marker().m).toBeNull();
    await run();
    await run();
    expect(made).toHaveBeenCalledTimes(2);
    expect(post()).toMatchObject({ status: "in_buffer", error: null });
    expect(await notMine([])).toBe(409);
  });

  it("stays held when Buffer cannot be read, or has a copy with our words", async () => {
    await studio();
    const made = lose();
    await run();
    const unread = vi.spyOn(FakeBuffer.prototype, "findPosts").mockResolvedValue(null);
    expect((await see()).result).toBe("unreadable");
    expect(await notMine([])).toBe(502);
    unread.mockRestore();
    expect((await see()).result).toBe("ours");
    expect(await notMine([])).toBe(409);
    expect(marker().m).not.toBeNull();
    expect(made).toHaveBeenCalledTimes(1);
  });

  it("and taken off: clearing the warning sends nothing", async () => {
    await studio();
    const made = lookAlike();
    await run();
    expect((await call("POST", "/api/posts/pst_a/unschedule")).status).toBe(200);
    await run();
    const look = await see();
    expect(await notMine(look.posts!.map((p) => p.id))).toBe(200);
    await run();
    expect(made).toHaveBeenCalledTimes(1);
    expect(post().status).toBe("unscheduled");
    expect(marker().m).toBeNull();
  });

  it("then removed and added again: refused until the send is settled, so one copy goes", async () => {
    await studio();
    const made = lose();
    await run();
    const sent = marker().m!;
    expect((await call("POST", "/api/posts/pst_a/unschedule")).status).toBe(200);
    const again = () => call("POST", "/api/posts", { clip_id: "clp_0", platform: "tiktok", scheduled_at: at(48 * HOURS) });
    const refused = await again();
    expect(refused.status).toBe(409);
    expect(await refused.text()).toMatch(/may already have it/);
    await run();
    expect(await copies(sent)).toHaveLength(0);
    expect((await again()).status).toBe(200);
    await run();
    expect(made).toHaveBeenCalledTimes(2);
  });

  it("holds a second row for that clip and platform while Buffer cannot say, and drops it once the first copy is out", async () => {
    await studio();
    const made = lose();
    await run();
    expect((await call("POST", "/api/posts/pst_a/unschedule")).status).toBe(200);
    // As a calendar fill would leave it.
    raw.prepare("INSERT INTO posts (id, clip_id, platform, scheduled_at, status) VALUES ('pst_b', 'clp_0', 'tiktok', ?, 'planned')").run(at(48 * HOURS));
    const second = () => raw.prepare("SELECT status, buffer_post_id FROM posts WHERE id = 'pst_b'").get();
    const unread = vi.spyOn(FakeBuffer.prototype, "findPosts").mockResolvedValue(null);
    await run();
    expect(made).toHaveBeenCalledTimes(1);
    expect(second()).toMatchObject({ status: "planned", buffer_post_id: null });
    unread.mockRestore();
    // Its time has passed and Buffer says it published.
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(Date.now() + 4 * HOURS);
    await run();
    expect(made).toHaveBeenCalledTimes(1);
    expect(marker().m).toBeNull();
    expect(second()).toMatchObject({ status: "unscheduled", buffer_post_id: null });
  });

  it("keeps its clip through a re-cut", async () => {
    await studio();
    lose();
    await run();
    draftClip();
    raw.exec("UPDATE assets SET duration_s = 60");
    await env.FILES.put("clips/dmp_t/new.mp4", new Uint8Array([4]));
    await env.FILES.put("clips/dmp_t/new.jpg", new Uint8Array([5]));
    const clip = { ...fixtureJson.result.clips[0]!, asset_id: "ast_0", r2_key: "clips/dmp_t/new.mp4", cover_r2_key: "clips/dmp_t/new.jpg", start_s: 0, end_s: 10, parts: null, part_assets: null, hero_asset_id: "ast_0", files_used: ["ast_0"] };
    await applyDumpClips(env, "job_1", "dmp_t", { engine: fixtureJson.result.engine, clips: [clip] }, {});
    expect(marker()?.m).toBeTruthy();
    expect(raw.prepare("SELECT COUNT(*) AS n FROM clips").get()).toEqual({ n: 2 });
  });
});

describe("the real Buffer client says when a send went unanswered", () => {
  const real = { FAKE_SERVICES: "0" } as unknown as Env;
  const input = { channelId: "ch_1", platform: "tiktok" as const, title: "t", text: "words", mediaUrl: `${BASE}/m`, scheduledAt: "2035-07-10T17:00:00.000Z" };
  const answerWith = (...list: (object | number | Error)[]) => {
    const asked = vi.fn(async (_url?: unknown, _init?: { body?: unknown }) => {
      const a = list[asked.mock.calls.length - 1]!;
      if (a instanceof Error) throw a;
      return typeof a === "number" ? new Response("{}", { status: a }) : new Response(JSON.stringify(a), { status: 200 });
    });
    vi.stubGlobal("fetch", asked);
    return asked;
  };
  const create = async () => (await getBuffer(real, "k")).createPost(input);

  it.each([
    ["a dead network", new Error("offline")],
    ["a server error", 503],
    ["Buffer's own error", { errors: [{ message: "Something went wrong", extensions: { code: "UNEXPECTED" } }], data: null }],
    ["an unexpected-error result", { data: { createPost: { __typename: "UnexpectedError", message: "Oops" } } }],
  ])("%s is unanswered", async (_name, answer) => {
    answerWith(answer);
    expect(await create()).toMatchObject({ ok: false, unanswered: true });
  });

  it.each([
    ["a rate limit", 429],
    ["a bad key", 401],
    ["a refused request", 400],
    ["a refused post", { data: { createPost: { __typename: "InvalidInputError", message: "Too long." } } }],
    ["a refused query", { errors: [{ message: "no", extensions: { code: "UNAUTHORIZED" } }], data: null }],
  ])("%s is an answer", async (_name, answer) => {
    answerWith(answer);
    const r = await create();
    expect(r.ok).toBe(false);
    expect(r.unanswered).toBeUndefined();
  });

  const account = { data: { account: { id: "a", organizations: [{ id: "org", name: "o" }] } } };
  const node = (id: string, text: string, dueAt: string) => ({ node: { id, text, dueAt } });
  const page = (edges: object[], next?: string) => ({ data: { posts: { edges, pageInfo: { hasNextPage: !!next, endCursor: next ?? null } } } });
  const look = { channelId: "ch_1", text: "words", due: input.scheduledAt };

  it("finds the post with the same words at the same time, and says null when it cannot read", async () => {
    answerWith(account, page([node("other_words", "else", input.scheduledAt), node("other_time", "words", "2035-07-11T17:00:00.000Z"), node("it", "words\n", "2035-07-10T17:00:00Z")]), new Error("offline"));
    const client = await getBuffer(real, "k");
    expect(await client.findPosts(look)).toMatchObject([{ id: "other_words", same: false, text: "else" }, { id: "it", same: true }]);
    expect(await client.findPosts(look)).toBeNull();
  });

  it("asks for that minute only and reads every page of it", async () => {
    const asked = answerWith(account, page([node("other", "else", input.scheduledAt)], "c1"), page([node("it", "words", input.scheduledAt)]));
    expect(await (await getBuffer(real, "k")).findPosts(look)).toMatchObject([{ id: "other" }, { id: "it", same: true }]);
    const sent = asked.mock.calls.slice(1).map((c) => JSON.parse(String(c[1]!.body)) as { query: string; variables: { after: string | null } });
    expect(sent.map((s) => s.variables.after)).toEqual([null, "c1"]);
    expect(sent[0]!.query).toContain('dueAt: { start: "2035-07-10T16:59:00.000Z", end: "2035-07-10T17:01:00.000Z" }');
  });

  it.each([
    ["a second page that cannot be read", [page([], "c1"), 500]],
    ["a page that does not say whether there is more", [{ data: { posts: { edges: [] } } }]],
    ["more pages than it reads", Array.from({ length: 6 }, (_, i) => page([], `c${i}`))],
  ])("%s is unknown, never 'Buffer has none'", async (_name, answers) => {
    answerWith(account, ...answers);
    expect(await (await getBuffer(real, "k")).findPosts(look)).toBeNull();
  });
});
