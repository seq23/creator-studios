// Camera sound under a voice over she chose (owner, 15 Dec 2026: "i think camera sound should be
// default off for voiceovers for all of it"; "the user has to tell u they want to put one in").
// Nothing is detected: when she adds a voice over to a clip, or to every clip of an upload, the camera's
// sound under it starts off (music instead) and she can turn it back on per clip. Clips with no voice
// over keep their camera sound as before. Every studio (no upgrade flag); a saved Sound from before
// this change never chose it, so the default applies. jobs/tests/test_voice_under.py pins the mix.
import { readFileSync } from "node:fs";
import path from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import { Hono } from "hono";
import type { Env, Vars } from "@worker/env";
import { fakeServices } from "@worker/env";
import { sqliteD1 } from "./helpers/sqlite-d1";
import { memoryR2 } from "./helpers/r2-memory";
import { ownerCookie } from "./helpers/owner-session";
import { cutJob } from "@worker/jobs/cut";
import { voiceJob } from "@worker/jobs/voice";
import { jobStorageScope } from "@worker/lib/jobStorage";
import { clips as clipsRoute } from "@worker/routes/clips";
import { dumps as dumpsRoute } from "@worker/routes/dumps";
import { settings as settingsRoute } from "@worker/routes/settings";
import { setSetting } from "@worker/lib/db";
import { MUSIC_LIBRARY, SOUND_DEFAULT, cleanSound, soundSettings, underVoiceMix } from "@shared/sound";

const ROOT = path.resolve(__dirname, "..", "..");

describe("underVoiceMix: what plays under a voice over", () => {
  it("off: the camera's sound goes and her song plays instead", () => {
    expect(underVoiceMix("off", { id: "clp_1", muted: false, music: "music/upl_1.mp3" })).toEqual({ under: "music", music: "music/upl_1.mp3" });
  });
  it("off with no song: a built-in track, the same one for the same clip every time (never a silent bed)", () => {
    const a = underVoiceMix("off", { id: "clp_1", muted: false, music: null });
    expect(a.under).toBe("music");
    expect(MUSIC_LIBRARY.map((t) => `library/${t.id}`)).toContain(a.music);
    expect(underVoiceMix("off", { id: "clp_1", muted: false, music: null })).toEqual(a);
  });
  it("keep: the camera's sound stays quietly under it, as before", () => {
    expect(underVoiceMix("keep", { id: "clp_1", muted: false, music: "music/upl_1.mp3" })).toEqual({ under: "keep", music: null });
  });
  it("a clip cut with camera sound off already holds only music, so it keeps that", () => {
    expect(underVoiceMix("off", { id: "clp_1", muted: true, music: "library/x" })).toEqual({ under: "keep", music: null });
  });
});

describe("Settings → Sound: under_voice", () => {
  it("defaults to off in every studio, and a Sound saved before this change gets off too", () => {
    expect(SOUND_DEFAULT.under_voice).toBe("off");
    expect(soundSettings("", { camera: "keep", voice_source: "mine", stock_voice: "af_heart" }).under_voice).toBe("off");
    expect(soundSettings(JSON.stringify({ cameraSound: "off" }), null).under_voice).toBe("off");
  });
  it("a studio's registry can start it at keep; her saved choice wins; anything odd is dropped", () => {
    const reg = JSON.stringify({ cameraSound: "keep", underVoice: "keep" });
    expect(soundSettings(reg, null).under_voice).toBe("keep");
    expect(soundSettings(reg, { under_voice: "off" }).under_voice).toBe("off");
    expect(cleanSound({ under_voice: "loud" }, SOUND_DEFAULT).under_voice).toBe("off");
  });
  it("no studio's registry was changed by this: Porch & Party has no underVoice line", () => {
    const reg = JSON.parse(readFileSync(path.join(ROOT, "studios", "sample1.json"), "utf8")) as { sound: Record<string, unknown> };
    expect(reg.sound.underVoice).toBeUndefined();
  });
  it("the voice job may read her songs (the music played under a voice over)", () => {
    expect(jobStorageScope("voice", "job_1", "auto/vb_1").read).toContain("music/");
    expect(jobStorageScope("voice", "job_1", "nar_1").read).toContain("music/");
  });
});

// ---------------------------------------------------------------- through the real schema and routes

const BASE_URL = "http://w.example";
const app = new Hono<{ Bindings: Env; Variables: Vars }>();
app.use("*", async (c, next) => {
  c.set("fake", fakeServices(c.env));
  c.set("user", { id: "usr_owner", email: "owner@example.com", role: "owner" } as Vars["user"]);
  await next();
});
app.route("/api/clips", clipsRoute);
app.route("/api/dumps", dumpsRoute);
app.route("/api/settings", settingsRoute);

let env: Env;
let db: ReturnType<typeof sqliteD1>;
let r2: ReturnType<typeof memoryR2>;
const one = <T>(sql: string, ...args: (string | number | null)[]) => db.raw.prepare(sql).get(...args) as T;
const all = <T>(sql: string, ...args: (string | number | null)[]) => db.raw.prepare(sql).all(...args) as T[];
const call = async (method: string, p: string, body?: unknown) => {
  const res = await app.request(`${BASE_URL}${p}`, { method, headers: { "content-type": "application/json", cookie: await ownerCookie(env) }, body: body === undefined ? undefined : JSON.stringify(body) }, env);
  return { status: res.status, json: (await res.json().catch(() => ({}))) as Record<string, unknown> };
};
const lastJob = (type: string) => one<{ id: string; ref_id: string }>("SELECT id, ref_id FROM jobs WHERE type = ? ORDER BY created_at DESC, rowid DESC LIMIT 1", type);
type BatchSpec = { items: { narration_id: string; under: string; music_key: string | null }[] };
type MixSpec = { mode: string; under: string; music_key: string | null };

beforeEach(async () => {
  db = sqliteD1();
  r2 = memoryR2();
  env = {
    DB: db.DB,
    FILES: r2.FILES,
    OWNER_EMAIL: "owner@example.com",
    SESSION_SECRET: "session-secret-for-tests",
    SECRETS_KEY: "YcLVEjArFviauClfN6thsYumeyr3wqfUT9D2VnMNTm0=",
    APP_NAME: "Sample Studio",
    FAKE_SERVICES: "1",
    AUTH_MODE: "code",
    PUBLIC_BASE_URL: BASE_URL,
    GITHUB_REPO: "example/studio-jobs",
    // camera sound kept on clips with no voice over, a stock voice so no recording is needed
    STUDIO_SOUND: JSON.stringify({ cameraSound: "keep", voice: { source: "stock", stock: "af_heart" } }),
  } as unknown as Env;
  // automatic voice overs off: every voice over here is one she chose
  await setSetting(env.DB, "features", { voice: false, deeper_research: false, weekly_recap: true, help_ask: false });
  db.raw.exec(`INSERT INTO brand_profile (sections, locked) VALUES ('{"voice":"warm","ctas":"Message us."}', 1);
    INSERT INTO research_briefs (body, status) VALUES ('{}', 'approved');
    INSERT INTO dumps (id, door, notes, status) VALUES ('dmp_cv', 'new', '', 'cutting');
    INSERT INTO assets (id, dump_id, file_name, mime_type, r2_key, upload_status) VALUES ('ast_cv', 'dmp_cv', 'a.mp4', 'video/mp4', 'raw/dmp_cv/ast', 'uploaded');`);
  await r2.FILES.put("raw/dmp_cv/ast", new Uint8Array(100).fill(1), { httpMetadata: { contentType: "video/mp4" } });
  const { dispatchJob } = await import("@worker/services/github");
  const job = await dispatchJob(env, "cut", "dmp_cv");
  await cutJob.applyResult(env, job.jobId, "dmp_cv", await cutJob.fakeRun!(env, job.jobId, "dmp_cv", { clips: 3 }));
  // quiet clips with their camera sound kept (so "Add voice over to all" finds them)
  db.raw.exec(`UPDATE clips SET speech = 0, muted = 0, music = NULL WHERE dump_id = 'dmp_cv'`);
});

const clipIds = () => all<{ id: string }>("SELECT id FROM clips WHERE dump_id = 'dmp_cv' AND status = 'draft' ORDER BY id").map((c) => c.id);

describe("a voice over she adds: camera sound off by default, hers to turn back on", () => {
  it("no voice over chosen: nothing is voiced and the clips keep their camera sound", () => {
    expect(one<{ n: number }>("SELECT COUNT(*) AS n FROM narrations").n).toBe(0);
    expect(all<{ muted: number }>("SELECT muted FROM clips WHERE dump_id = 'dmp_cv'").every((c) => c.muted === 0)).toBe(true);
  });

  it("Add voice over on one clip: saved as off, and the job plays music under the voice", async () => {
    const [id] = clipIds();
    const r = await call("POST", `/api/clips/${id}/voice-over`, { script: "Fresh balloons, set up and ready for the party tonight." });
    expect(r.status).toBe(200);
    expect(one<{ camera_under: string }>("SELECT camera_under FROM narrations WHERE clip_id = ?", id).camera_under).toBe("off");
    expect((r.json.clip as { voice_camera: string }).voice_camera).toBe("off");
    const vj = lastJob("voice");
    const spec = (await voiceJob.buildSpec(env, vj.id, vj.ref_id)) as BatchSpec;
    expect(spec.items[0]).toMatchObject({ under: "music" });
    expect(spec.items[0].music_key).toMatch(/^library\//);
  });

  it("she can pick Keep in the Add voice over box; a bad pick is refused with nothing started", async () => {
    const [id] = clipIds();
    expect((await call("POST", `/api/clips/${id}/voice-over`, { script: "Fresh balloons, set up and ready for the party tonight.", camera: "loud" })).status).toBe(422);
    expect(one<{ n: number }>("SELECT COUNT(*) AS n FROM narrations").n).toBe(0);
    expect((await call("POST", `/api/clips/${id}/voice-over`, { script: "Fresh balloons, set up and ready for the party tonight.", camera: "keep" })).status).toBe(200);
    const vj = lastJob("voice");
    expect(((await voiceJob.buildSpec(env, vj.id, vj.ref_id)) as BatchSpec).items[0]).toMatchObject({ under: "keep", music_key: null });
  });

  it("Redo keeps her last pick unless she picks again", async () => {
    const [id] = clipIds();
    await call("POST", `/api/clips/${id}/voice-over`, { script: "Fresh balloons, set up and ready for the party tonight.", camera: "keep" });
    await call("POST", `/api/clips/${id}/voice-over`, { script: "Balloons up, ready for your party tonight, come see." });
    expect(one<{ camera_under: string }>("SELECT camera_under FROM narrations WHERE clip_id = ?", id).camera_under).toBe("keep");
  });

  it("Add voice over to all clips: off by default, Keep when she picks it in Review", async () => {
    expect((await call("POST", "/api/dumps/dmp_cv/voice-all")).json.clips).toBe(3);
    expect(all<{ camera_under: string }>("SELECT camera_under FROM narrations").map((n) => n.camera_under)).toEqual(["off", "off", "off"]);
    const vj = lastJob("voice");
    expect(((await voiceJob.buildSpec(env, vj.id, vj.ref_id)) as BatchSpec).items.every((i) => i.under === "music")).toBe(true);
    db.raw.exec("DELETE FROM narrations");
    expect((await call("POST", "/api/dumps/dmp_cv/voice-all", { camera: "keep" })).json.clips).toBe(3);
    expect(all<{ camera_under: string }>("SELECT camera_under FROM narrations").every((n) => n.camera_under === "keep")).toBe(true);
  });

  it("Settings → Sound sets where a new voice over starts; Review shows it", async () => {
    expect((await call("PATCH", "/api/settings", { sound: { under_voice: "keep" } })).status).toBe(200);
    const list = await call("GET", "/api/clips?tab=new");
    expect(list.json.under_voice).toBe("keep");
    await call("POST", "/api/dumps/dmp_cv/voice-all");
    expect(all<{ camera_under: string }>("SELECT camera_under FROM narrations").every((n) => n.camera_under === "keep")).toBe(true);
  });

  it("Turn camera sound back on: only the mix is redone, with the camera's sound under the voice", async () => {
    const [id] = clipIds();
    await call("POST", `/api/clips/${id}/voice-over`, { script: "Fresh balloons, set up and ready for the party tonight." });
    // While it is still being added, the switch waits.
    expect((await call("POST", `/api/clips/${id}/voice-over/camera`, { camera: "keep" })).status).toBe(409);
    const nar = one<{ id: string }>("SELECT id FROM narrations WHERE clip_id = ?", id);
    db.raw.prepare("UPDATE narrations SET status = 'ready', r2_key = ?, mix_status = 'ready', mixed_r2_key = ? WHERE id = ?").run(`voice/narrations/${nar.id}.mp3`, `voice/mixed/${nar.id}.mp4`, nar.id);
    const scriptBefore = one<{ script: string }>("SELECT script FROM narrations WHERE id = ?", nar.id).script;
    const r = await call("POST", `/api/clips/${id}/voice-over/camera`, { camera: "keep" });
    expect(r.status).toBe(200);
    expect(r.json.remixing).toBe(true);
    const after = one<{ id: string; camera_under: string; mix_status: string; script: string }>("SELECT id, camera_under, mix_status, script FROM narrations WHERE clip_id = ?", id);
    expect(after).toMatchObject({ id: nar.id, camera_under: "keep", mix_status: "mixing", script: scriptBefore });
    const vj = lastJob("voice");
    expect(vj.ref_id).toBe(nar.id);
    expect((await voiceJob.buildSpec(env, vj.id, vj.ref_id)) as MixSpec).toMatchObject({ mode: "mix", under: "keep", music_key: null });
    // and off again: music under it
    db.raw.prepare("UPDATE narrations SET mix_status = 'ready' WHERE id = ?").run(nar.id);
    expect((await call("POST", `/api/clips/${id}/voice-over/camera`, { camera: "off" })).status).toBe(200);
    const vj2 = lastJob("voice");
    expect((await voiceJob.buildSpec(env, vj2.id, vj2.ref_id)) as MixSpec).toMatchObject({ mode: "mix", under: "music" });
  });

  it("the switch needs a voice over and a real choice", async () => {
    const [id] = clipIds();
    expect((await call("POST", `/api/clips/${id}/voice-over/camera`, { camera: "keep" })).status).toBe(404);
    expect((await call("POST", `/api/clips/${id}/voice-over/camera`, { camera: "maybe" })).status).toBe(422);
  });

  it("an older voice over with no pick follows Settings → Sound", async () => {
    const [id] = clipIds();
    await call("POST", `/api/clips/${id}/voice-over`, { script: "Fresh balloons, set up and ready for the party tonight." });
    db.raw.exec("UPDATE narrations SET camera_under = NULL");
    await call("PATCH", "/api/settings", { sound: { under_voice: "keep" } });
    const vj = lastJob("voice");
    expect(((await voiceJob.buildSpec(env, vj.id, vj.ref_id)) as BatchSpec).items[0]).toMatchObject({ under: "keep" });
  });
});
