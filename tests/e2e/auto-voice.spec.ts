// Automatic voice overs (owner, 26 Sep 2026), phone and desktop, fake services: with the switch on
// and her voice saved, a dump's clips with no talking come back voiced (one voice job run for the
// dump), a clip where she talks does not; Review says so and offers Remove and Redo, and Redo opens
// "Edit the script" to re-voice and re-mix just that clip. On with no voice saved: a studio voice
// (af_heart) speaks until she records (Follow-on V), the switch says so, nothing fails. The
// section 6 gate and the voice sample are set on the local D1 and put back afterwards.
import { expect, test, type APIRequestContext } from "@playwright/test";
import { sql as d1 } from "./helpers";

const SEED = "e2e-auto-voice-seed";

test.describe.configure({ mode: "serial" });

let previousVoiceMode: "auto" | "offer" | undefined;
test.beforeEach(async ({ request }) => {
  // Automatic voice-overs now require the studio owner's explicit opt-in.
  const response = await request.get("/api/settings");
  expect(response.ok()).toBe(true);
  previousVoiceMode = (await response.json()).voice_mode;
  expect((await request.patch("/api/settings", { data: { voice_mode: "auto" } })).ok()).toBe(true);
});
test.afterEach(async ({ request }) => {
  if (previousVoiceMode === undefined) return;
  expect((await request.patch("/api/settings", { data: { voice_mode: previousVoiceMode } })).ok()).toBe(true);
  previousVoiceMode = undefined;
});

test.beforeAll(() => {
  d1(
    `INSERT INTO brand_profile (sections, locked, locked_at, source) VALUES ('{"who":"${SEED}","themes":"Morning routines","ctas":"Follow for more"}', 1, '2026-09-26T00:00:00Z', 'edited');` +
      `INSERT INTO research_briefs (body, status, approved_at) VALUES ('{"seed":"${SEED}","hooks":[],"shot_list":[]}', 'approved', '2026-09-26T00:00:00Z');`,
  );
});
test.afterAll(() => {
  d1(
    `DELETE FROM brand_profile WHERE sections LIKE '%${SEED}%'; DELETE FROM research_briefs WHERE body LIKE '%${SEED}%';` +
      `DELETE FROM narrations WHERE batch IS NOT NULL; UPDATE voice SET sample_r2_key = NULL, consent_at = NULL WHERE id = 1;`,
  );
});

function video(): Buffer {
  const b = Buffer.alloc(90_000);
  for (let i = 0; i < b.length; i += 4) b.writeUInt32LE((Math.random() * 0xffffffff) >>> 0, i);
  return b;
}

async function runJob(request: APIRequestContext, ref: (r: string) => boolean) {
  let id = "";
  await expect
    .poll(async () => {
      const jobs = (await (await request.get("/api/jobs")).json()) as { id: string; ref_id: string; status: string }[];
      id = jobs.find((j) => ref(j.ref_id ?? "") && j.status === "dispatched")?.id ?? "";
      return id;
    })
    .not.toBe("");
  expect((await request.post(`/api/jobs/${id}/run-fake`, { data: {} })).ok()).toBe(true);
}

async function dumpOf(request: APIRequestContext): Promise<string> {
  const { id: dumpId } = await (await request.post("/api/dumps", { data: { door: "new", notes: "" } })).json();
  const s = await request.post("/api/uploads/start", { data: { kind: "video", parentId: dumpId, fileName: "av.mp4", size: 90_000, mimeType: "video/mp4", contentHash: `av-${Date.now()}-${Math.random()}` } });
  const u = await s.json();
  const p = await request.put(`/api/uploads/${u.id}/parts/1?key=${encodeURIComponent(u.key)}&uploadId=${encodeURIComponent(u.uploadId)}&ticket=${encodeURIComponent(u.ticket)}`, { data: video() });
  await request.post(`/api/uploads/${u.id}/complete`, { data: { key: u.key, uploadId: u.uploadId, ticket: u.ticket, parts: [await p.json()] } });
  await request.patch(`/api/dumps/${dumpId}`, { data: { steer: { count: 5 } } });
  expect((await request.post(`/api/dumps/${dumpId}/dump`)).ok()).toBe(true);
  await runJob(request, (r) => r === dumpId);
  return dumpId;
}

type Clip = { id: string; recipe: string; voice_over: string | null; voice_auto: boolean; voice_script: string | null };
async function clipsOf(request: APIRequestContext, dumpId: string): Promise<Clip[]> {
  const body = (await (await request.get("/api/clips?tab=new&hidden=1&limit=100")).json()) as { groups: { dump: { id: string }; clips: Clip[] }[] };
  return body.groups.find((g) => g.dump.id === dumpId)?.clips ?? [];
}

test("on, no voice saved yet: a studio voice (af_heart) voices the clips with no talking until she records; the switch says so; nothing fails", async ({ page }) => {
  // Follow-on V (23 Oct 2026): voice overs never wait on a recording (shared/sound.ts voiceInUse).
  d1("UPDATE voice SET sample_r2_key = NULL, consent_at = NULL WHERE id = 1");
  const state = (await (await page.request.get("/api/voice")).json()) as { auto: string; hasSample: boolean; ready: boolean; stock_voice: string | null };
  expect(state).toMatchObject({ auto: "on", hasSample: false, ready: true, stock_voice: "af_heart" });
  await page.goto("/settings");
  const hint = page.locator('[data-auto-voice="studio_voice"]');
  await expect(hint).toContainText("Until you record your voice, a studio voice speaks the voice overs");
  await expect(hint.getByRole("link", { name: "Record your voice" })).toHaveAttribute("href", "/voice#voice-steps");
  await expect(page.locator('[data-auto-voice="needs_voice"]')).toHaveCount(0);
  await page.goto("/voice");
  const voiceHint = page.locator('[data-auto-voice="studio_voice"]');
  await expect(voiceHint).toContainText("your own voice takes over by itself");
  await expect(voiceHint).not.toContainText("nothing is made");

  const since = new Date().toISOString();
  const dumpId = await dumpOf(page.request);
  await runJob(page.request, (r) => r.startsWith("auto/")); // ONE run for the whole dump, in the studio voice
  const clips = await clipsOf(page.request, dumpId);
  const voiced = clips.filter((c) => c.voice_over === "ready");
  expect(voiced.length).toBeGreaterThan(0);
  expect(voiced.every((c) => c.recipe === "montage" && c.voice_auto)).toBe(true);
  expect(clips.filter((c) => c.recipe !== "montage").every((c) => c.voice_over === null)).toBe(true);
  const voiceJobs = ((await (await page.request.get("/api/jobs")).json()) as { type: string; ref_id: string; created_at: string; status: string }[]).filter((j) => j.type === "voice" && j.ref_id?.startsWith("auto/") && j.created_at >= since);
  expect(voiceJobs).toHaveLength(1);
  expect(voiceJobs[0].status).not.toBe("failed");
  const health = (await (await page.request.get("/api/settings/health")).json()) as { name: string; light: string }[];
  expect(health.find((h) => h.name === "Voice")?.light ?? "none").not.toBe("red");
});

test("on, voice saved: clips with no talking come back voiced; Review offers Remove and Redo with Edit the script", async ({ page }) => {
  d1("UPDATE voice SET sample_r2_key = 'voice/sample/e2e-auto', consent_at = '2026-09-26T00:00:00Z' WHERE id = 1");
  expect((await (await page.request.get("/api/voice")).json()).auto).toBe("on");
  const dumpId = await dumpOf(page.request);
  await runJob(page.request, (r) => r.startsWith("auto/")); // ONE run for the whole dump
  const clips = await clipsOf(page.request, dumpId);
  const voiced = clips.filter((c) => c.voice_over === "ready");
  const talking = clips.filter((c) => c.voice_over === null);
  expect(voiced.length).toBeGreaterThan(0);
  expect(talking.length).toBeGreaterThan(0);
  expect(voiced.every((c) => c.recipe === "montage" && c.voice_auto && (c.voice_script ?? "").length > 10)).toBe(true); // montage = the fake's clips with no talking
  expect(talking.every((c) => c.recipe !== "montage")).toBe(true);

  await page.goto("/review");
  const card = page.locator(`[data-clip-id="${voiced[0].id}"]`);
  await expect(card.locator('[data-voice-over="ready"]')).toHaveText("With a voice over · added automatically · Made with AI");
  await expect(page.locator(`[data-clip-id="${talking[0].id}"]`).locator("[data-voice-over]")).toHaveCount(0);
  await expect(page.locator(`[data-clip-id="${talking[0].id}"]`).getByRole("button", { name: "Remove voice over" })).toHaveCount(0);

  // Redo → Edit the script: her words, re-voiced and re-mixed
  await card.getByRole("button", { name: "Redo voice over" }).click();
  const dialog = page.getByRole("dialog", { name: "Edit the script" });
  const box = dialog.getByLabel("Voice over script");
  await expect(box).toHaveValue(voiced[0].voice_script!);
  await box.fill("word ".repeat(80).trim());
  await dialog.getByRole("button", { name: "Re-voice and re-mix" }).click();
  await expect(page.locator(".toast.bad").first()).toContainText("Shorten it a little");
  const mine = "Three lists and a timer. That is the whole trick.";
  await box.fill(mine);
  await expect(dialog.locator("[data-word-count]")).toContainText("10 of about");
  await dialog.getByRole("button", { name: "Re-voice and re-mix" }).click();
  await expect(page.locator(".toast").last()).toContainText("Making the voice over in your voice");
  await expect(card.locator('[data-voice-over="mixing"]')).toBeVisible();
  await runJob(page.request, (r) => r.startsWith("auto/"));
  const after = (await clipsOf(page.request, dumpId)).find((c) => c.id === voiced[0].id)!;
  expect(after).toMatchObject({ voice_over: "ready", voice_script: mine });

  // Remove: the clip plays with its own sound again
  await page.reload();
  await card.getByRole("button", { name: "Remove voice over" }).click();
  await expect(page.locator(".toast").last()).toContainText("Voice over removed");
  await expect(card.locator("[data-voice-over]")).toHaveCount(0);
  expect((await clipsOf(page.request, dumpId)).find((c) => c.id === voiced[0].id)!.voice_over).toBeNull();
});

test("Dump: the Voice over chip (not all or none) and Review: Add voice over on any clip", async ({ page }) => {
  d1("UPDATE voice SET sample_r2_key = 'voice/sample/e2e-auto', consent_at = '2026-09-26T00:00:00Z' WHERE id = 1");
  await page.goto("/dump");
  await page.locator("[data-more-options] > summary").click(); // the cutting choices sit under More options
  const group = page.getByRole("group", { name: "Voice over" });
  await expect(group.getByRole("button", { name: "On quiet clips (your setting)" })).toHaveAttribute("aria-pressed", "true");
  await expect(group.getByRole("button", { name: "None this time" })).toHaveAttribute("aria-pressed", "false");
  await expect(page.locator("[data-voice-hint]")).toContainText("clips where you talk never do");
  await group.getByRole("button", { name: "Let me pick later" }).click();
  await expect(group.getByRole("button", { name: "Let me pick later" })).toHaveAttribute("aria-pressed", "true");
  await expect(group.getByRole("button", { name: /On quiet clips/ })).toHaveAttribute("aria-pressed", "false");
  await expect(page.locator("[data-voice-hint]")).toContainText("tap Add voice over on any clip in New posts to look at");
  // a tap alone is never called a clash
  await expect(page.locator("[data-clash]")).toHaveCount(0);
  // a note says it too, and is read back in the one line before Dump. "Let me pick later" and
  // "no voice over" make the same thing (none now), so she is NOT told she tapped one thing and wrote another.
  await page.getByLabel("Anything I should know? (optional)").fill("no voice over on this one");
  await expect(page.locator("[data-understood] [data-plan]")).toHaveText("I'll make a mix of posts: no voice over.");
  await expect(page.locator("[data-clash]")).toHaveCount(0);
  await expect(page.locator("[data-leftover]")).toHaveCount(0);
  // tapping a voice over on the quiet clips while the note says none IS a clash: said, and her note wins
  await group.getByRole("button", { name: /On quiet clips/ }).click();
  await expect(page.locator("[data-clash]")).toHaveText("You tapped one thing for the voice over and wrote another. I'll go with what you wrote.");
  await expect(page.locator("[data-understood] [data-plan]")).toHaveText("I'll make a mix of posts: no voice over.");

  // "Let me pick later": the dump makes none; Add voice over on one clip makes just that one
  const since = new Date().toISOString();
  const { id: dumpId } = await (await page.request.post("/api/dumps", { data: { door: "new", notes: "" } })).json();
  const s = await page.request.post("/api/uploads/start", { data: { kind: "video", parentId: dumpId, fileName: "pick.mp4", size: 90_000, mimeType: "video/mp4", contentHash: `pick-${Date.now()}-${Math.random()}` } });
  const u = await s.json();
  const p = await page.request.put(`/api/uploads/${u.id}/parts/1?key=${encodeURIComponent(u.key)}&uploadId=${encodeURIComponent(u.uploadId)}&ticket=${encodeURIComponent(u.ticket)}`, { data: video() });
  await page.request.post(`/api/uploads/${u.id}/complete`, { data: { key: u.key, uploadId: u.uploadId, ticket: u.ticket, parts: [await p.json()] } });
  await page.request.patch(`/api/dumps/${dumpId}`, { data: { steer: { count: 5, voice: "pick" } } });
  expect((await page.request.post(`/api/dumps/${dumpId}/dump`)).ok()).toBe(true);
  await runJob(page.request, (r) => r === dumpId);
  const clips = await clipsOf(page.request, dumpId);
  expect(clips.every((c) => c.voice_over === null)).toBe(true);
  const autoJobs = ((await (await page.request.get("/api/jobs")).json()) as { type: string; ref_id: string; created_at: string }[]).filter((j) => j.type === "voice" && j.created_at >= since);
  expect(autoJobs).toHaveLength(0);

  await page.goto("/review");
  const card = page.locator(`[data-clip-id="${clips[0].id}"]`);
  await card.getByRole("button", { name: "Add voice over" }).click();
  const dialog = page.getByRole("dialog", { name: "Edit the script" });
  await expect(dialog.getByLabel("Voice over script")).not.toHaveValue("");
  await dialog.getByRole("button", { name: "Voice it and mix it in" }).click();
  await expect(card.locator('[data-voice-over="mixing"]')).toBeVisible();
  await runJob(page.request, (r) => r.startsWith("auto/"));
  const after = (await clipsOf(page.request, dumpId)).find((c) => c.id === clips[0].id)!;
  expect(after).toMatchObject({ voice_over: "ready", voice_auto: false });
  await page.reload();
  await expect(card.locator('[data-voice-over="ready"]')).toHaveText("With a voice over · Made with AI");
});
