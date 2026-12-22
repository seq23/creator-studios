// Letter H (21 Dec 2026): the audience block of the media kit, and the TikTok follower files it can be read from.
// The block shows only what is filled in. Nothing is guessed, no number is made up, an empty block is never drawn.
import { describe, expect, it } from "vitest";
import worker from "@worker/index";
import type { Env } from "@worker/env";
import { cleanAudience, cleanKit, emptyKit, publicAudience, sameKit, type KitContent } from "@worker/domain/kit";
import { parseTikTokAudience } from "@worker/domain/tiktokAudience";
import { publicRoutes } from "@worker/routes/public";
import { sqliteD1 } from "./helpers/sqlite-d1";
import { memoryR2 } from "./helpers/r2-memory";
import { ownerCookie } from "./helpers/owner-session";

const OK = { ageBand: "25-34", femalePct: 62, malePct: 36, places: ["United States", "Canada", "Mexico"], asOf: "2026-12-01", source: "typed" };

describe("what she can type about her audience", () => {
  it("nothing filled in is no block at all (null), even when the other fields are present", () => {
    expect(cleanAudience(undefined)).toEqual({ audience: null });
    expect(cleanAudience({ ageBand: "", femalePct: null, malePct: "", places: ["", " "], asOf: "" })).toEqual({ audience: null });
  });
  it("accepts a full block and keeps only three places", () => {
    expect(cleanAudience({ ...OK, places: ["A", "B", "C", "D"] })).toEqual({ audience: { ...OK, places: ["A", "B", "C"] } });
  });
  it("a half-filled block is fine (only an age band) but must carry its 'as of' date", () => {
    expect(cleanAudience({ ageBand: "18-24", asOf: "2026-12-01" })).toEqual({ audience: { ageBand: "18-24", femalePct: null, malePct: null, places: [], source: "typed", asOf: "2026-12-01" } });
    expect(cleanAudience({ ageBand: "18-24" })).toMatchObject({ problem: expect.stringMatching(/as of/) });
    expect(cleanAudience({ femalePct: 50, asOf: "yesterday" })).toMatchObject({ problem: expect.stringMatching(/as of/) });
  });
  it("refuses an age group that is not in the list and shares outside 0 to 100 or adding past 100", () => {
    expect(cleanAudience({ ...OK, ageBand: "30-40" })).toMatchObject({ problem: expect.any(String) });
    expect(cleanAudience({ ...OK, femalePct: 101 })).toMatchObject({ problem: expect.any(String) });
    expect(cleanAudience({ ...OK, femalePct: -1 })).toMatchObject({ problem: expect.any(String) });
    expect(cleanAudience({ ...OK, femalePct: 1.5 })).toMatchObject({ problem: expect.any(String) });
    expect(cleanAudience({ ...OK, femalePct: 70, malePct: 40 })).toMatchObject({ problem: expect.stringMatching(/100/) });
    expect(cleanAudience({ ...OK, femalePct: 60, malePct: 40 })).toHaveProperty("audience");
    expect(cleanAudience("x")).toMatchObject({ problem: expect.any(String) });
  });
  it("goes through the kit saver; the old stored kits (no audience, no extras) still read and compare equal", () => {
    const withIt = cleanKit({ name: "Sam", audience: OK, extras: { podcast: "  The Sam Show  ", threads: "@sam", newsletter: "", pinterest: "x\ny" } }, "X");
    expect("kit" in withIt && withIt.kit.audience).toMatchObject({ ageBand: "25-34" });
    expect("kit" in withIt && withIt.kit.extras).toEqual({ podcast: "The Sam Show", newsletter: "", pinterest: "x y", threads: "@sam" });
    const bad = cleanKit({ audience: { ...OK, femalePct: 150 } }, "X");
    expect("problem" in bad).toBe(true);
    const old = { ...emptyKit("Sam") } as Partial<KitContent>;
    delete old.audience;
    delete old.extras;
    expect(sameKit(emptyKit("Sam"), old as KitContent)).toBe(true);
    const k = cleanKit(old, "Sam");
    expect("kit" in k && k.kit.audience).toBeNull();
  });
});

describe("what the public kit shows of it", () => {
  it("nothing when nothing is filled in", () => {
    expect(publicAudience({ audience: null, extras: { podcast: "", newsletter: "", pinterest: "", threads: "" } })).toBeNull();
  });
  it("only the filled parts, with where and when they came from, never a made-up number", () => {
    const p = publicAudience({ audience: { ageBand: "18-24", femalePct: null, malePct: null, places: [], source: "typed", asOf: "2026-12-01" }, extras: { podcast: "", newsletter: "", pinterest: "", threads: "" } });
    expect(p).toEqual({ ageBand: "18-24", femalePct: null, malePct: null, places: [], sourceLine: "Self-reported, as of 2026-12-01", elsewhere: [] });
    const t = publicAudience({ audience: { ...OK, source: "tiktok" } as never, extras: { podcast: "", newsletter: "", pinterest: "", threads: "" } });
    expect(t?.sourceLine).toBe("From TikTok Studio, as of 2026-12-01");
  });
  it("only handles filled: the elsewhere list shows without any audience numbers or source line", () => {
    const p = publicAudience({ audience: null, extras: { podcast: "The Sam Show", newsletter: "", pinterest: "", threads: "@sam" } });
    expect(p).toMatchObject({ ageBand: null, femalePct: null, places: [], sourceLine: null, elsewhere: [{ label: "Podcast", value: "The Sam Show" }, { label: "Threads", value: "@sam" }] });
  });
});

describe("TikTok follower files", () => {
  const files = (...f: [string, string][]) => f.map(([name, text]) => ({ name, text }));
  it("reads gender, top three places and the biggest age band, as of the day it was read", () => {
    const r = parseTikTokAudience(
      files(
        ["Gender.csv", "Gender,Distribution\nFemale,62%\nMale,36%\nOther,2%\n"],
        ["Top territories.csv", "Top territories,Distribution\nUnited States,70%\nCanada,10%\nMexico,6%\nPeru,2%\n"],
        ["Age.csv", "Age,Distribution\n18-24,20%\n25-34,50%\n35-44,20%\n55+,10%\n"],
      ),
      "2026-12-21",
    );
    expect(r).toEqual({ ageBand: "25-34", femalePct: 62, malePct: 36, places: ["United States", "Canada", "Mexico"], asOf: "2026-12-21" });
  });
  it("reads 0.52 and 52 as 52 percent", () => {
    expect(parseTikTokAudience(files(["g.csv", "Gender,Share\nFemale,0.52\nMale,48\n"]), "2026-12-21")).toMatchObject({ femalePct: 52, malePct: 48 });
  });
  it("a file it does not recognise, an empty one, or shares past 100 give nothing (never guessed)", () => {
    expect(parseTikTokAudience(files(["Content.csv", "Time,Video title,Total views\n2026-12-01,Hi,500\n"]), "2026-12-21")).toBeNull();
    expect(parseTikTokAudience([], "2026-12-21")).toBeNull();
    expect(parseTikTokAudience(files(["g.csv", ""]), "2026-12-21")).toBeNull();
    expect(parseTikTokAudience(files(["g.csv", "Gender,Distribution\nFemale,80%\nMale,60%\n"]), "2026-12-21")).toBeNull();
    expect(parseTikTokAudience(files(["g.csv", "Gender,Distribution\nFemale,lots\n"]), "2026-12-21")).toBeNull();
  });
  it("a half-readable set keeps what it could read and leaves the rest empty", () => {
    expect(parseTikTokAudience(files(["g.csv", "Gender,Distribution\nFemale,55%\n"]), "2026-12-21")).toEqual({ ageBand: null, femalePct: 55, malePct: null, places: [], asOf: "2026-12-21" });
  });
});

const BASE = "https://studio.example";
const ctx = { waitUntil() {}, passThroughOnException() {} } as unknown as ExecutionContext;
function makeEnv() {
  const d = sqliteD1();
  const env = { DB: d.DB, FILES: memoryR2().FILES, ASSETS: { fetch: async () => new Response("") }, APP_NAME: "Demo Studio", OWNER_EMAIL: "owner@studio.example", STUDIO_SLUG: "demo", FAKE_SERVICES: "1", PUBLIC_BASE_URL: BASE, AUDIENCE_TIMEZONE: "America/Chicago", SESSION_SECRET: "s", SECRETS_KEY: "YcLVEjArFviauClfN6thsYumeyr3wqfUT9D2VnMNTm0=", JOB_SHARED_SECRET: "j", ENV_NAME: "dev" } as unknown as Env;
  return { env, raw: d.raw };
}
const publish = (raw: ReturnType<typeof sqliteD1>["raw"], content: Partial<KitContent>) =>
  raw.prepare("INSERT INTO media_kit_versions (version, content, slug, published_at) VALUES (1, ?, 'studio', '2026-12-01T00:00:00Z')").run(JSON.stringify({ ...emptyKit("Sample Creator"), ...content }));

describe("the public kit page (real route, real schema)", () => {
  const get = (env: Env) => publicRoutes.request("/kit/studio", { headers: { "user-agent": "Mozilla/5.0 (iPhone)" } }, env);
  it("no audience in the published kit: the audience field is null, no block", async () => {
    const { env, raw } = makeEnv();
    publish(raw, {});
    expect(((await (await get(env)).json()) as { audience: unknown }).audience).toBeNull();
  });
  it("a kit published before this existed (no audience, no extras keys) still opens", async () => {
    const { env, raw } = makeEnv();
    const old = { ...emptyKit("Sample Creator") } as Partial<KitContent>;
    delete old.audience;
    delete old.extras;
    raw.prepare("INSERT INTO media_kit_versions (version, content, slug, published_at) VALUES (1, ?, 'studio', '2026-12-01T00:00:00Z')").run(JSON.stringify(old));
    const r = await get(env);
    expect(r.status).toBe(200);
    expect(((await r.json()) as { audience: unknown }).audience).toBeNull();
  });
  it("a filled audience is published as filled, and a half-filled one shows only what is there", async () => {
    const { env, raw } = makeEnv();
    publish(raw, { audience: { ageBand: "25-34", femalePct: null, malePct: null, places: [], source: "typed", asOf: "2026-12-01" } });
    const a = ((await (await get(env)).json()) as { audience: { ageBand: string; femalePct: number | null; places: string[]; sourceLine: string } }).audience;
    expect(a).toMatchObject({ ageBand: "25-34", femalePct: null, places: [], sourceLine: "Self-reported, as of 2026-12-01" });
  });
});

describe("saving the kit and importing the TikTok file (real routes)", () => {
  async function call(env: Env, method: string, p: string, body?: unknown) {
    const r = await worker.fetch(new Request(`${BASE}${p}`, { method, headers: { cookie: await ownerCookie(env), "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) }), env, ctx);
    return { status: r.status, json: (await r.json().catch(() => ({}))) as Record<string, any> };
  }
  it("a file with only audience numbers is kept as audience (no videos), and what she typed beats nothing", async () => {
    const { env } = makeEnv();
    const r = await call(env, "POST", "/api/stats/tiktok-import", { csv: "Gender,Distribution\nFemale,62%\nMale,36%\n" });
    expect(r.status).toBe(200);
    expect(r.json).toMatchObject({ ok: true, kind: "audience", videos: 0, audience: true });
    const v = await call(env, "GET", "/api/mediakit");
    expect(v.json.tiktokAudience).toMatchObject({ femalePct: 62, malePct: 36 });
  });
  it("a file that is neither a content export nor audience is still refused", async () => {
    const { env } = makeEnv();
    const r = await call(env, "POST", "/api/stats/tiktok-import", { csv: "Some,Other\n1,2\n" });
    expect(r.status).toBe(422);
  });
  it("'From TikTok' is only kept when her numbers still match the file; edited numbers become her own words", async () => {
    const { env } = makeEnv();
    await call(env, "POST", "/api/stats/tiktok-import", { csv: "Gender,Distribution\nFemale,62%\nMale,36%\n" });
    const same = await call(env, "PATCH", "/api/mediakit", { draft: { audience: { ageBand: null, femalePct: 62, malePct: 36, places: [], source: "tiktok", asOf: "2026-12-21" } } });
    expect(same.status).toBe(200);
    expect(same.json.view.draft.audience.source).toBe("tiktok");
    const edited = await call(env, "PATCH", "/api/mediakit", { draft: { audience: { ageBand: null, femalePct: 70, malePct: 30, places: [], source: "tiktok", asOf: "2026-12-21" } } });
    expect(edited.json.view.draft.audience.source).toBe("typed");
    const forged = await call(env, "PATCH", "/api/mediakit", { draft: { audience: { ageBand: "18-24", femalePct: null, malePct: null, places: [], source: "tiktok", asOf: "2026-12-21" } } });
    expect(forged.json.view.draft.audience.source).toBe("typed");
  });
  it("an audience with no date is refused with a plain sentence and the saved kit is unchanged", async () => {
    const { env } = makeEnv();
    const r = await call(env, "PATCH", "/api/mediakit", { draft: { audience: { ageBand: "18-24" } } });
    expect(r.status).toBe(422);
    expect(JSON.stringify(r.json)).toMatch(/as of/);
  });
});
