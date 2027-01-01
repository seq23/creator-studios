// A Buffer delete that Buffer does not confirm (refused, rate limited, outage) changes nothing about
// the post: it keeps its Buffer id and stays "in Buffer", is asked again, is reported, and the same
// clip is never sent a second time while the first copy may still be there.
import { afterEach, describe, expect, it, vi } from "vitest";
import worker from "@worker/index";
import type { Env } from "@worker/env";
import { bufferSync } from "@worker/crons/buffer-sync";
import { pullBack } from "@worker/lib/clipping";
import { saveConnection } from "@worker/lib/connections";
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
