// Creator Studio rebuild, phase 4 (owner, 15 Dec 2026): long YouTube videos edited for her (dead air,
// retakes and filler out, chapters moved to match, an optional teaser up front, the best thumbnail
// frames), rendered in parts so a long upload never hits one job's time limit; voice-overs offered
// in Review instead of added on their own; fewer, better clips as the code's default. Each sits
// behind its own per-studio switch ("longEdit", "voiceWhenChosen", "fewerClips"), so a studio
// without the switch behaves exactly as before, and an owner's saved or registry choice always wins.
// Pure rules first, then the real routes on an in-memory D1 and R2 with the real job handlers'
// fake runs. Validator `full-video-uncut` reads the test named "the edited version keeps the video's size".
import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { harness } from "./helpers/studio-fix-env";
import { parseUpgrades } from "@shared/upgrades";
import { cleanLongEdit, LONG_EDIT_DEFAULT, parsePlan, playOrder, retime, splitParts, total, PART_MAX_S, type EditPlan } from "@shared/longEdit";
import { cleanVoiceMode } from "@shared/voiceMode";
import { RULES_DEFAULT, RULES_FEWER, studioRules } from "@shared/studioRules";
import { fullClipId, fullVideoJob, fullVideoKey } from "@worker/jobs/fullvideo";
import { editKey, longEditJob, parseRef, partKey, useVersion, type DetailsWithEdit } from "@worker/jobs/longedit";
import { jobStorageScope } from "@worker/lib/jobStorage";
import { extraVideoKeys, fullVideoRetention } from "@worker/lib/fullVideo";
import { readVoiceMode } from "@worker/lib/upgrades";
import { VOICE_MODE_DEFAULT } from "@shared/voiceMode";
import { voicePlans } from "@worker/lib/autoVoice";
import { readStudioRules } from "@worker/lib/studioRules";
import { setSetting } from "@worker/lib/db";
import { dispatchJob } from "@worker/services/github";
import type { Env } from "@worker/env";

const only = (...keys: string[]) => JSON.stringify(Object.fromEntries(keys.map((k) => [k, true])));
const ALL = only("longEdit", "voiceWhenChosen", "fewerClips");

// ---------------------------------------------------------------- pure rules

describe("long edit plan (pure)", () => {
  const plan = (keeps: [number, number][], hook: [number, number] | null = null) => ({ keeps, hook, reasons: { silence: 3, retake: 1, filler: 2 } });

  it("takes an ordered plan inside the video that removes enough and not too much", () => {
    const p = parsePlan(plan([[0, 100], [120, 250], [260, 300]], [200, 208]), 320)!;
    expect(p.keeps).toEqual([[0, 100], [120, 250], [260, 300]]);
    expect(p.hook).toEqual([200, 208]);
    expect(p.removed_s).toBe(50);
    expect(p.reasons).toEqual({ silence: 3, retake: 1, filler: 2 });
  });

  it("refuses overlapping, backwards, out-of-video, too little or too much removed; stays whole", () => {
    expect(parsePlan(plan([[0, 100], [90, 200]]), 300)).toBeNull(); // overlap
    expect(parsePlan(plan([[50, 40]]), 300)).toBeNull(); // backwards
    expect(parsePlan(plan([[0, 400]]), 300)).toBeNull(); // past the end
    expect(parsePlan(plan([[0, 296]]), 300)).toBeNull(); // 4 s removed: not worth a second file
    expect(parsePlan(plan([[0, 100]]), 300)).toBeNull(); // two thirds removed
    expect(parsePlan(plan([]), 300)).toBeNull();
    expect(parsePlan("nope", 300)).toBeNull();
    expect(parsePlan(plan([[0, 280]]), 0)).toBeNull();
  });

  it("a hook longer than 15 seconds or outside the video is dropped, the plan kept", () => {
    expect(parsePlan(plan([[0, 280]], [10, 40]), 300)!.hook).toBeNull();
    expect(parsePlan(plan([[0, 280]], [295, 305]), 300)!.hook).toBeNull();
  });

  it("plays the hook first only when she wants it", () => {
    const p = parsePlan(plan([[0, 100], [120, 300]], [200, 208]), 320) as EditPlan;
    expect(playOrder(p, true)).toEqual([[200, 208], [0, 100], [120, 300]]);
    expect(playOrder(p, false)).toEqual([[0, 100], [120, 300]]);
  });

  it("splits a long edit into parts no job is asked to hold past its limit", () => {
    const ranges: [number, number][] = [[0, 2500], [2600, 4000]];
    const parts = splitParts(ranges);
    expect(parts.length).toBe(3);
    for (const p of parts) expect(total(p)).toBeLessThanOrEqual(PART_MAX_S + 0.001);
    expect(parts.flat().reduce((a, [s, e]) => a + (e - s), 0)).toBeCloseTo(total(ranges), 3);
    expect(parts[0]).toEqual([[0, 1800]]);
    expect(parts[1]).toEqual([[1800, 2500], [2600, 3700]]);
    expect(splitParts([[0, 600]])).toEqual([[[0, 600]]]);
  });

  it("moves what she said to the edited timeline; cut lines are gone; the hook's lines are not repeated", () => {
    const segs = [
      { start: 5, end: 9, text: "kept one" },
      { start: 105, end: 110, text: "in the cut gap" },
      { start: 130, end: 140, text: "kept two" },
      { start: 202, end: 206, text: "the hook line" },
    ];
    const ranges: [number, number][] = [[200, 208], [0, 100], [120, 250]];
    const out = retime(segs, ranges, [200, 208]);
    expect(out.map((s) => s.text)).toEqual(["kept one", "kept two", "the hook line"]);
    expect(out[0]).toMatchObject({ start: 13, end: 17 }); // 8 s of hook, then 5 s in
    expect(out[1]).toMatchObject({ start: 118 }); // 8 + 100 + (130 - 120)
  });

  it("her saved choice wins; the default is done for her (edited, with a hook)", () => {
    expect(cleanLongEdit(undefined)).toEqual(LONG_EDIT_DEFAULT);
    expect(LONG_EDIT_DEFAULT).toEqual({ mode: "edited", hook: true });
    expect(cleanLongEdit({ mode: "whole" })).toEqual({ mode: "whole", hook: true });
    expect(cleanLongEdit({ mode: "sideways", hook: "yes" }, { mode: "whole", hook: false })).toEqual({ mode: "whole", hook: false });
    expect(parseRef("dmp_abc/p3")).toEqual({ dumpId: "dmp_abc", part: 3 });
    expect(parseRef("dmp_abc/join")).toEqual({ dumpId: "dmp_abc", part: null });
    expect(parseRef("../x/p1")).toBeNull();
    expect(parseRef(null)).toBeNull();
  });
});

describe("voice-overs when chosen and fewer clips (pure)", () => {
  it("offer in Review is the default; auto only when she picks it (owner, 15 Dec 2026, every studio)", () => {
    expect(VOICE_MODE_DEFAULT).toBe("offer");
    expect(cleanVoiceMode(undefined)).toBe("offer");
    expect(cleanVoiceMode(null)).toBe("offer");
    expect(cleanVoiceMode("always")).toBe("offer");
    expect(cleanVoiceMode("auto")).toBe("auto");
    expect(cleanVoiceMode("loud", "auto")).toBe("auto");
  });

  it("fewer clips changes only the code's default; the registry and her saved rules still win", () => {
    expect(studioRules(undefined, null, true).clip_target).toEqual(RULES_FEWER.clip_target);
    expect(studioRules(undefined, null, true).bar).toBe(80);
    expect(studioRules(undefined, null, false).clip_target).toEqual(RULES_DEFAULT.clip_target);
    const registry = JSON.stringify({ clip_target: { min: 15, max: 30 }, bar: 70, ai_note: "all" });
    expect(studioRules(registry, null, true)).toMatchObject({ clip_target: { min: 15, max: 30 }, bar: 70, ai_note: "all" });
    expect(studioRules(undefined, { clip_target: { min: 3, max: 4 } }, true).clip_target).toEqual({ min: 3, max: 4 });
  });

  it("the switches are per studio and read true only", () => {
    expect(parseUpgrades(ALL)).toMatchObject({ longEdit: true, voiceWhenChosen: true, fewerClips: true, pausePosting: false });
    expect(parseUpgrades('{"longEdit":"yes"}').longEdit).toBe(false);
  });

  it("Porch & Party gets the switches; the new defaults for clips and the AI label (owner, 15 Dec 2026); its bar stays", () => {
    const s = JSON.parse(readFileSync("studios/sample1.json", "utf8"));
    expect(s.upgrades).toMatchObject({ longEdit: true, voiceWhenChosen: true, fewerClips: true });
    expect(s.studioRules).toMatchObject({ bar: 70 });
    expect(s.studioRules.ai_note).toBeUndefined();
    expect(s.studioRules.clip_target).toBeUndefined();
    expect(s.sound).toMatchObject({ cameraSound: "off" });
    expect(s.whatsNew.id).toBe("2026-12-rebuild-phase-4");
  });
});

// ---------------------------------------------------------------- the real routes

async function studio(extra: Partial<Env> = {}) {
  const h = await harness({ FILES_PLACE: "own", ...extra } as Partial<Env>);
  const jobsOf = (ref: string) => h.all<{ id: string; type: string; ref_id: string }>("SELECT id, type, ref_id FROM jobs WHERE ref_id = ? OR ref_id LIKE ? ORDER BY rowid", ref, `${ref}/%`);
  async function fullDump(): Promise<string> {
    const r = await h.call("POST", "/api/dumps", { door: "youtube", notes: "" });
    const id = r.json.id as string;
    h.db.raw.prepare("INSERT INTO assets (id, dump_id, file_name, mime_type, size_bytes, r2_key, upload_status) VALUES (?, ?, 'kitchen_tour.mov', 'video/quicktime', 5000, ?, 'uploaded')").run(`ast_${id}`, id, `raw/${id}/ast_0`);
    await h.r2.FILES.put(`raw/${id}/ast_0`, new Uint8Array(5000).fill(1), { httpMetadata: { contentType: "video/quicktime" } });
    expect((await h.call("POST", `/api/dumps/${id}/dump`)).status).toBe(200);
    const job = jobsOf(id).find((j) => j.type === "fullvideo")!;
    await fullVideoJob.applyResult(h.env, job.id, id, await fullVideoJob.fakeRun!(h.env, job.id, id, {}));
    return id;
  }
  async function runPart(ref: string) {
    const job = h.all<{ id: string }>("SELECT id FROM jobs WHERE type = 'longedit' AND ref_id = ?", ref)[0];
    await longEditJob.applyResult(h.env, job.id, ref, await longEditJob.fakeRun!(h.env, job.id, ref, {}));
  }
  const details = (id: string) => JSON.parse(h.one<{ youtube: string }>("SELECT youtube FROM clips WHERE id = ?", fullClipId(id)).youtube) as DetailsWithEdit;
  const clipRow = (id: string) => h.one<{ r2_key: string; end_s: number; caption: string }>("SELECT r2_key, end_s, caption FROM clips WHERE id = ?", fullClipId(id));
  async function review(id: string) {
    const list = await h.call("GET", "/api/clips?tab=new&hidden=1");
    return (list.json.groups as { dump: { id: string }; clips: { full_video: Record<string, any> }[] }[]).find((g) => g.dump.id === id)!.clips[0].full_video;
  }
  return { ...h, jobsOf, fullDump, runPart, details, clipRow, review };
}

describe("Settings: the new choices only where the studio has them", () => {
  it("without the switches long editing refuses, and voice-overs are offered, not added, in every studio", async () => {
    const s = await studio();
    expect((await s.call("PATCH", "/api/settings", { long_edit: { mode: "whole" } })).status).toBe(422);
    expect(await readVoiceMode(s.env)).toBe("offer");
    expect((await s.call("GET", "/api/settings")).json.voice_mode).toBe("offer");
    expect((await s.call("PATCH", "/api/settings", { voice_mode: "auto" })).status).toBe(200);
    expect(await readVoiceMode(s.env)).toBe("auto");
    expect((await s.call("PATCH", "/api/settings", { voice_mode: "loud" })).status).toBe(422);
  });

  it("with them she can pick and her pick is kept; a bad pick is refused in plain words", async () => {
    const s = await studio({ UPGRADES: ALL });
    const got = await s.call("GET", "/api/settings");
    expect(got.json.long_edit).toEqual({ mode: "edited", hook: true });
    expect(got.json.voice_mode).toBe("offer");
    expect((await s.call("PATCH", "/api/settings", { long_edit: { mode: "whole", hook: false } })).status).toBe(200);
    expect((await s.call("PATCH", "/api/settings", { voice_mode: "auto" })).status).toBe(200);
    const bad = await s.call("PATCH", "/api/settings", { voice_mode: "always" });
    expect(bad.status).toBe(422);
    expect(bad.json.error).toBe("Pick Add them for me or Offer them in Review.");
    const after = await s.call("GET", "/api/settings");
    expect(after.json.long_edit).toEqual({ mode: "whole", hook: false });
    expect(after.json.voice_mode).toBe("auto");
  });

  it("camera sound off in the registry no longer adds voice-overs on its own; her own pick still does", async () => {
    const s = await studio({ UPGRADES: ALL, STUDIO_SOUND: '{"cameraSound":"off"}' } as Partial<Env>);
    expect(await readVoiceMode(s.env)).toBe("offer");
    await setSetting(s.env.DB, "voice_mode", "auto");
    expect(await readVoiceMode(s.env)).toBe("auto");
  });

  it("offered in Review: with nothing chosen for an upload, its plan is pick, not added", async () => {
    const s = await studio({ UPGRADES: ALL });
    await setSetting(s.env.DB, "features", { voice: true, deeper_research: false, weekly_recap: true, help_ask: false });
    await s.dumpWith("dmp_voice1", [{ id: "ast_v1", name: "a.mp4", mime: "video/mp4" }]);
    expect((await voicePlans(s.env, "dmp_voice1")).dump).toBe("pick");
    await setSetting(s.env.DB, "voice_mode", "auto");
    expect((await voicePlans(s.env, "dmp_voice1")).dump).not.toBe("pick");
    // every studio now, upgrade or not
    const off = await studio();
    await setSetting(off.env.DB, "features", { voice: true, deeper_research: false, weekly_recap: true, help_ask: false });
    await off.dumpWith("dmp_voice2", [{ id: "ast_v2", name: "a.mp4", mime: "video/mp4" }]);
    expect((await voicePlans(off.env, "dmp_voice2")).dump).toBe("pick");
    // the Voice switch off still means none at all
    await setSetting(off.env.DB, "features", { voice: false, deeper_research: false, weekly_recap: true, help_ask: false });
    expect((await voicePlans(off.env, "dmp_voice2")).dump).toBe("none");
  });

  it("fewer clips is the studio default; the rules screen shows it; her saved rules still win", async () => {
    const s = await studio({ UPGRADES: ALL });
    expect((await readStudioRules(s.env)).clip_target).toEqual({ min: 5, max: 8 });
    const rules = await s.call("GET", "/api/settings/rules");
    expect(rules.json.defaults.clip_target).toEqual({ min: 5, max: 8 });
    expect(rules.json.defaults.bar).toBe(80);
    await setSetting(s.env.DB, "studio_rules", { clip_target: { min: 10, max: 12 } });
    expect((await readStudioRules(s.env)).clip_target).toEqual({ min: 10, max: 12 });
    const before = await studio();
    expect((await readStudioRules(before.env)).clip_target).toEqual(RULES_DEFAULT.clip_target);
  });
});

describe("long YouTube editing on the real routes", () => {
  it("without the switch a full video is posted whole, exactly as before", async () => {
    const s = await studio();
    const id = await s.fullDump();
    expect(s.jobsOf(id).map((j) => j.type)).toEqual(["fullvideo"]);
    expect(s.details(id).edit).toBeUndefined();
    expect((await s.review(id)).versions).toBeNull();
    expect(s.clipRow(id).r2_key).toBe(fullVideoKey(id, fullClipId(id)));
  });

  it("with it: the whole copy stays in Review while the edit renders, then the edited version is the one posted", async () => {
    const s = await studio({ UPGRADES: ALL });
    const id = await s.fullDump();
    const cid = fullClipId(id);
    expect(s.jobsOf(id).map((j) => [j.type, j.ref_id])).toEqual([["fullvideo", id], ["longedit", `${id}/p0`]]);
    let d = s.details(id);
    expect(d.edit).toMatchObject({ status: "rendering", pick: "edited", hook: true, removed_s: 100 });
    expect(d.edit!.ranges[0]).toEqual([300, 308]); // the teaser first
    expect(d.edit!.parts).toHaveLength(1);
    expect(d.edit!.parts[0].key).toBe(editKey(id, cid));
    expect(d.whole).toMatchObject({ key: fullVideoKey(id, cid), duration_s: 600 });
    expect(s.clipRow(id).r2_key).toBe(fullVideoKey(id, cid));
    let v = await s.review(id);
    expect(v.versions).toMatchObject({ status: "rendering", pick: "edited", whole_s: 600 });
    expect(v.edit).toBeUndefined(); // the plan never goes to the app
    // switching to the edit before it exists refuses in plain words
    const early = await s.call("PATCH", `/api/clips/${cid}/youtube`, { version: "edited" });
    expect(early.status).toBe(409);
    expect(early.json.error).toBe("The edited version is still being made. Try again in a few minutes.");

    await s.runPart(`${id}/p0`);
    d = s.details(id);
    expect(d.edit).toMatchObject({ status: "ready", pick: "edited", duration_s: 508 });
    expect(d.duration_s).toBe(508);
    const row = s.clipRow(id);
    expect(row.r2_key).toBe(editKey(id, cid));
    expect(row.end_s).toBe(508);
    expect(row.caption).toMatch(/\n\nChapters\n0:00 /);
    expect(await s.r2.FILES.head(fullVideoKey(id, cid))).not.toBeNull(); // the whole copy stays
    expect(s.jobsOf(id).filter((j) => j.type === "longedit")).toHaveLength(1); // one part: no join
    v = await s.review(id);
    expect(v.versions).toMatchObject({ status: "ready", pick: "edited", edited_s: 508, whole_s: 600, removed_s: 100, hook: true });

    // she switches to the whole video and back; the file, length and chapters follow
    const whole = await s.call("PATCH", `/api/clips/${cid}/youtube`, { version: "whole" });
    expect(whole.status).toBe(200);
    expect(s.clipRow(id)).toMatchObject({ r2_key: fullVideoKey(id, cid), end_s: 600 });
    expect(s.details(id).edit!.pick).toBe("whole");
    const back = await s.call("PATCH", `/api/clips/${cid}/youtube`, { version: "edited" });
    expect(back.status).toBe(200);
    expect(s.clipRow(id)).toMatchObject({ r2_key: editKey(id, cid), end_s: 508 });
    expect((await s.call("PATCH", `/api/clips/${cid}/youtube`, { version: "best" })).status).toBe(422);
  });

  it("her Settings choice: whole means no edit; no teaser means no hook", async () => {
    const s = await studio({ UPGRADES: ALL });
    await setSetting(s.env.DB, "long_edit", { mode: "whole", hook: true });
    const w = await s.fullDump();
    expect(s.jobsOf(w).map((j) => j.type)).toEqual(["fullvideo"]);
    expect(s.details(w).edit).toBeUndefined();
    await setSetting(s.env.DB, "long_edit", { mode: "edited", hook: false });
    const n = await s.fullDump();
    expect(s.details(n).edit).toMatchObject({ hook: false });
    expect(s.details(n).edit!.ranges[0]).toEqual([0, 25]);
  });

  it("a video with only one version refuses the switch", async () => {
    const s = await studio();
    const id = await s.fullDump();
    const r = await s.call("PATCH", `/api/clips/${fullClipId(id)}/youtube`, { version: "whole" });
    expect(r.status).toBe(409);
    expect(r.json.error).toBe("This video has only one version.");
  });

  it("the edited version keeps the video's size", async () => {
    const s = await studio({ UPGRADES: ALL });
    const id = await s.fullDump();
    const job = s.all<{ id: string }>("SELECT id FROM jobs WHERE type = 'longedit'")[0];
    const result = (await longEditJob.fakeRun!(s.env, job.id, `${id}/p0`, {})) as { edited: Record<string, number | string> };
    // a render that came back another shape (a crop, a 9:16) is refused, and the whole video stays
    await expect(longEditJob.applyResult(s.env, job.id, `${id}/p0`, { edited: { ...result.edited, width: 1080, height: 1920 } })).rejects.toThrow("the edit changed the video's size");
    expect(s.clipRow(id).r2_key).toBe(fullVideoKey(id, fullClipId(id)));
    expect(s.details(id).edit!.status).toBe("rendering");
    // a result for another file, or with no size, is refused too
    await expect(longEditJob.applyResult(s.env, job.id, `${id}/p0`, { edited: { ...result.edited, key: "full/other.mp4" } })).rejects.toThrow("not for this part");
    await expect(longEditJob.applyResult(s.env, job.id, `${id}/p0`, { edited: { ...result.edited, size_bytes: 0 } })).rejects.toThrow("no size");
  });

  it("an edit that fails leaves the whole video in Review, with a plain note", async () => {
    const s = await studio({ UPGRADES: ALL });
    const id = await s.fullDump();
    const job = s.all<{ id: string }>("SELECT id FROM jobs WHERE type = 'longedit'")[0];
    await longEditJob.onFailure!(s.env, job.id, `${id}/p0`, "boom");
    const v = await s.review(id);
    expect(v.versions).toMatchObject({ status: "failed", pick: "whole", note: "The edited version didn't finish, so your whole video is the one in Review." });
    expect(s.clipRow(id).r2_key).toBe(fullVideoKey(id, fullClipId(id)));
    const r = await s.call("PATCH", `/api/clips/${fullClipId(id)}/youtube`, { version: "edited" });
    expect(r.status).toBe(409);
    expect(r.json.error).toBe("The edited version didn't finish, so the whole video is the one to post.");
  });

  it("a video already loaded into Buffer stays whole when the edit lands late", async () => {
    const s = await studio({ UPGRADES: ALL });
    const id = await s.fullDump();
    const cid = fullClipId(id);
    s.db.raw.prepare("INSERT INTO posts (id, clip_id, platform, scheduled_at, status) VALUES ('pst_x', ?, 'youtube', '2026-12-20T17:00:00.000Z', 'in_buffer')").run(cid);
    await s.runPart(`${id}/p0`);
    expect(s.clipRow(id).r2_key).toBe(fullVideoKey(id, cid));
    expect(s.details(id).edit).toMatchObject({ status: "ready", pick: "whole", note: "Your video was already on its way with the whole version, so it stays whole." });
  });

  it("a long edit renders in parts and joins them once, then the part files go", async () => {
    const s = await studio({ UPGRADES: ALL });
    const id = await s.fullDump();
    const cid = fullClipId(id);
    // Make this a long video: a 4,000-second plan (three parts), as the full-video job would plan it.
    const d = s.details(id);
    const ranges: [number, number][] = [[0, 2500], [2600, 4000]];
    const parts = splitParts(ranges).map((p, i) => ({ ranges: p, key: partKey(id, cid, i), done: 0 as const }));
    const long: DetailsWithEdit = { ...d, edit: { ...d.edit!, ranges, parts, duration_s: total(ranges), status: "rendering" } };
    s.db.raw.prepare("UPDATE clips SET youtube = ? WHERE id = ?").run(JSON.stringify(long), cid);
    s.db.raw.prepare("DELETE FROM jobs WHERE type = 'longedit'").run();
    for (let i = 0; i < 3; i++) await dispatchJob(s.env, "longedit", `${id}/p${i}`);

    // each part reads the whole copy and writes only its own file
    const spec = (await longEditJob.buildSpec(s.env, "job_x1", `${id}/p1`)) as Record<string, any>;
    expect(spec).toMatchObject({ mode: "part", source_key: fullVideoKey(id, cid), output_key: partKey(id, cid, 1), ranges: parts[1].ranges });

    await s.runPart(`${id}/p2`);
    await s.runPart(`${id}/p0`);
    expect(s.jobsOf(id).filter((j) => j.ref_id === `${id}/join`)).toHaveLength(0);
    expect(s.details(id).edit!.status).toBe("rendering");
    await s.runPart(`${id}/p1`);
    expect(s.jobsOf(id).filter((j) => j.ref_id === `${id}/join`)).toHaveLength(1);
    expect(s.details(id).edit!.status).toBe("joining");
    // the same part reported twice never starts a second join
    await s.runPart(`${id}/p1`);
    expect(s.jobsOf(id).filter((j) => j.ref_id === `${id}/join`)).toHaveLength(1);

    const join = (await longEditJob.buildSpec(s.env, "job_j", `${id}/join`)) as Record<string, any>;
    expect(join).toMatchObject({ mode: "join", part_keys: parts.map((p) => p.key), output_key: editKey(id, cid) });
    await s.runPart(`${id}/join`);
    expect(s.details(id).edit).toMatchObject({ status: "ready", pick: "edited", duration_s: 3900 });
    expect(s.clipRow(id).r2_key).toBe(editKey(id, cid));
    for (const p of parts) expect(await s.r2.FILES.head(p.key)).toBeNull();
    expect(await s.r2.FILES.head(fullVideoKey(id, cid))).not.toBeNull();
  });

  it("the render job reads and writes only this dump's full/ folder", () => {
    const scope = jobStorageScope("longedit", "job_1", "dmp_abc/p2");
    expect(scope.read).toEqual(["jobs/job_1/", "full/dmp_abc/"]);
    expect(scope.write).toEqual(["jobs/job_1/", "full/dmp_abc/"]);
    // any other ref gets nothing beyond the job's own folder
    expect(jobStorageScope("longedit", "job_1", "../raw/p1")).toEqual({ read: ["jobs/job_1/"], write: ["jobs/job_1/"] });
    expect(jobStorageScope("longedit", "job_1", "dmp_abc").write).toEqual(["jobs/job_1/"]);
  });

  it("when the video's time is up, both versions and any parts are removed", async () => {
    const s = await studio({ UPGRADES: ALL });
    const id = await s.fullDump();
    const cid = fullClipId(id);
    await s.runPart(`${id}/p0`);
    expect(extraVideoKeys(s.one<{ youtube: string }>("SELECT youtube FROM clips WHERE id = ?", cid).youtube, editKey(id, cid))).toEqual([fullVideoKey(id, cid)]);
    // never approved: removed 14 days on
    s.db.raw.prepare("UPDATE clips SET created_at = '2026-11-01T00:00:00.000Z' WHERE id = ?").run(cid);
    expect((await fullVideoRetention(s.env, new Date("2026-12-15T12:00:00Z"))).deleted).toBe(1);
    expect(await s.r2.FILES.head(editKey(id, cid))).toBeNull();
    expect(await s.r2.FILES.head(fullVideoKey(id, cid))).toBeNull();
  });

  it("useVersion is pure and refuses an edit that isn't ready", () => {
    const base = { width: 1920, height: 1080, duration_s: 600, size_bytes: 10, chapters: [], handoff: true } as unknown as DetailsWithEdit;
    expect(useVersion(base, "whole")).toBeNull();
    const withEdit = { ...base, whole: { key: "full/a/b.mp4", duration_s: 600, size_bytes: 10, chapters: [] }, edit: { status: "rendering", pick: "edited", key: "full/a/b-edit.mp4", duration_s: 500, size_bytes: 0, chapters: [] } } as unknown as DetailsWithEdit;
    expect(useVersion(withEdit, "edited")).toBeNull();
    expect(useVersion(withEdit, "whole")!.key).toBe("full/a/b.mp4");
  });
});
