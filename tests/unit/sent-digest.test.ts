// The sent-out email (worker/lib/sentDigest.ts) and its links (worker/routes/sentLinks.ts), through the
// real Worker on an in-memory D1: a post day sends ONE email at 7 PM Central with signed Read / Pull back
// / Note links; a post day with no delivered email is a named failure; a forged, swapped or expired link
// is refused; opening a link never acts; a Pull back or Note link acts once; Pull back really takes the
// posts off the calendar and out of Buffer; a note reaches the next round's prompts.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import worker from "@worker/index";
import type { Env } from "@worker/env";
import { sqliteD1 } from "./helpers/sqlite-d1";
import { memoryR2 } from "./helpers/r2-memory";
import { clipCutJob } from "@worker/jobs/clip_cut";
import { autoPostCut } from "@worker/lib/clipping";
import { DIGEST_LIGHT, localClock, sentDigestTick } from "@worker/lib/sentDigest";
import { linkToken, readLinkToken } from "@worker/domain/sentLinks";
import { resetFakeBuffer } from "@worker/services/buffer";
import type { LlmClient } from "@worker/services/openrouter";
import { CONTENT_REWARDS } from "@shared/clipping";

const BASE = "https://studio.example";
const KEY = "YcLVEjArFviauClfN6thsYumeyr3wqfUT9D2VnMNTm0=";
const SECRET = "test-session-secret";
const ASSETS = { fetch: async () => new Response("<!doctype html>", { headers: { "content-type": "text/html" } }) };
const ctx = { waitUntil() {}, passThroughOnException() {} } as unknown as ExecutionContext;
// 7:30 PM Central on 11 Dec 2026 (CST, UTC-6) and 6:30 PM the same evening.
const EVENING = Date.parse("2026-12-12T01:30:00Z");
const BEFORE = Date.parse("2026-12-12T00:30:00Z");
let env: Env;
let raw: ReturnType<typeof sqliteD1>["raw"];

function makeEnv(over: Record<string, unknown> = {}): Env {
  const d = sqliteD1();
  raw = d.raw;
  return {
    DB: d.DB,
    FILES: memoryR2().FILES,
    ASSETS,
    APP_NAME: "Demo Studio",
    OWNER_NAME: "",
    OWNER_EMAIL: "owner@studio.example",
    STUDIO_SLUG: "sample3",
    FAKE_SERVICES: "1",
    PUBLIC_BASE_URL: BASE,
    GITHUB_REPO: "",
    AUDIENCE_TIMEZONE: "America/Chicago",
    ENV_NAME: "dev",
    AUTH_MODE: "code",
    SESSION_SECRET: SECRET,
    SECRETS_KEY: KEY,
    JOB_SHARED_SECRET: "j",
    CONTENT_RULES: "",
    CLIPPING: JSON.stringify({ on: true, running: true, doItForMe: true }),
    ...over,
  } as unknown as Env;
}

const one = <T>(sql: string, ...a: (string | number | null)[]) => raw.prepare(sql).get(...a) as T;
const all = <T>(sql: string, ...a: (string | number | null)[]) => raw.prepare(sql).all(...a) as T[];

function campaign() {
  raw.prepare(
    `INSERT INTO clip_campaigns (id, name, source_url, rules_text, rights_kind, rights_text, rights_url, disclosure, status, platforms, rate_per_1k, rules_seen_at, is_test)
     VALUES ('cmp_1', 'TEST Good Show', 'https://archive.org/details/test-video', 'TEST rules: clips 15-60 s, #ad first.', 'campaign_grant', ?, ?, '#ad', 'found', '["tiktok","instagram"]', 2, '2026-12-01T00:00:00Z', 1)`,
  ).run(CONTENT_REWARDS.grant, CONTENT_REWARDS.termsUrl);
}

/** Captures every prompt a model is shown, and answers yes. */
function yes() {
  const prompts: { system: string; user: string }[] = [];
  const llm: LlmClient = {
    async complete(req: { system: string; user: string }) {
      prompts.push({ system: req.system, user: req.user });
      return { ok: true, text: '{"fits": "yes", "reason": "Meets every TEST rule."}', error: null };
    },
    async checkKey() {
      return { ok: true, error: null };
    },
  } as unknown as LlmClient;
  return { llm, prompts };
}

/** One TEST campaign clip, cut the real way, auto-posted through every gate. Returns its id. */
/** A campaign post's time is when it was approved, so it is past by now: a real Buffer still holding
 * it answers "queued" (the fake answers "posted" for an id it never made). */
async function stillQueued() {
  const { FakeBuffer } = await import("@worker/services/buffer");
  return vi.spyOn(FakeBuffer.prototype, "getPost").mockImplementation(async (id) => ({ id, status: "queued", url: null, error: null }));
}

async function postedClip(n = 1): Promise<string> {
  if (!one("SELECT 1 AS x FROM clip_campaigns WHERE id = 'cmp_1'")) campaign();
  const id = `clp_${String(n).padStart(16, "0")}`;
  const k = `jobs/job_${n}/${id}`;
  await env.FILES.put(`${k}.mp4`, "mp4");
  await env.FILES.put(`${k}.jpg`, "jpg");
  await clipCutJob.applyResult(env, `job_${n}`, "cmp_1", {
    campaign_id: "cmp_1",
    clips: [{ id, start_s: 10 * n, end_s: 10 * n + 30, hook: `TEST hook ${n}`, caption: `TEST caption ${n}`, layout: "face", score: 0.8, r2_key: `${k}.mp4`, cover_r2_key: `${k}.jpg`, hidden: false, hidden_reason: null }],
    stops: [],
  });
  const clipId = one<{ id: string }>("SELECT id FROM clips WHERE campaign_id IS NOT NULL AND start_s = ?", 10 * n).id;
  raw.prepare("DELETE FROM clip_auto WHERE clip_id = ?").run(clipId);
  expect(await autoPostCut(env, [clipId], yes().llm)).toEqual({ posted: 1, held: 0 });
  return clipId;
}

const emails = () => all<{ kind: string; to_email: string; subject: string; ref_id: string }>("SELECT kind, to_email, subject, ref_id FROM emails_sent ORDER BY sent_at");
const light = () => one<{ light: string; note: string; fix_guide: string | null } | undefined>("SELECT light, note, fix_guide FROM health WHERE name = ?", DIGEST_LIGHT);
const posts = (clipId: string) => all<{ platform: string; status: string; buffer_post_id: string | null }>("SELECT platform, status, buffer_post_id FROM posts WHERE clip_id = ? ORDER BY platform", clipId);
const go = (method: "GET" | "POST", path: string, body?: URLSearchParams) =>
  worker.fetch(new Request(`${BASE}${path}`, { method, body, headers: body ? { "content-type": "application/x-www-form-urlencoded" } : {} }), env, ctx);
const link = async (action: "read" | "pull" | "note", clipId: string, exp = Math.floor(Date.now() / 1000) + 3600) => `/sent/${await linkToken(SECRET, action, clipId, exp)}`;

beforeEach(() => {
  env = makeEnv();
  resetFakeBuffer();
});
afterEach(() => vi.unstubAllGlobals());

describe("gates are recorded for the email", () => {
  it("an auto-post stores why each gate passed, in gate order", async () => {
    const id = await postedClip();
    const gates = JSON.parse(one<{ gates: string }>("SELECT gates FROM clip_auto WHERE clip_id = ?", id).gates) as { gate: string; why: string }[];
    expect(gates.map((g) => g.gate)).toEqual(["rights", "disclosure", "critic", "buyer", "legal"]);
    expect(gates.find((g) => g.gate === "buyer")!.why).toBe("Meets every TEST rule.");
    expect(gates.every((g) => g.why.length > 0)).toBe(true);
  });
});

describe("the daily email", () => {
  it("7 PM in Chicago on both sides of the clock change; 6 PM is not time", () => {
    expect(localClock(EVENING, "America/Chicago")).toEqual({ date: "2026-12-11", hour: 19 });
    expect(localClock(Date.parse("2026-07-02T00:30:00Z"), "America/Chicago")).toEqual({ date: "2026-07-01", hour: 19 });
    expect(localClock(BEFORE, "America/Chicago").hour).toBe(18);
  });

  it("a post day: one email to the owner at 7 PM with signed links that work, once a day", async () => {
    const id = await postedClip();
    expect(await sentDigestTick(env, BEFORE)).toBe("not_time");
    expect(emails()).toEqual([]);
    expect(await sentDigestTick(env, EVENING)).toBe("sent");
    expect(emails()).toEqual([expect.objectContaining({ to_email: "owner@studio.example" })]);
    expect(emails()[0].subject).toMatch(/^Do it for me today: 1 clip · Demo Studio$/);
    expect(one<{ digest_id: string | null }>("SELECT digest_id FROM clip_auto WHERE clip_id = ?", id).digest_id).toBeTruthy();
    expect(light()).toMatchObject({ light: "green" });
    // an hour later: nothing new is sent the same day
    expect(await sentDigestTick(env, EVENING + 3_600_000)).toBe("already");
    expect(emails()).toHaveLength(1);
  });

  it("the email names the clip, where it goes, why each gate passed, and three links for this clip", async () => {
    const id = await postedClip();
    const { digestEmail, digestItems } = await import("@worker/lib/sentDigest");
    const mail = await digestEmail(env, await digestItems(env, "due"), EVENING);
    expect(mail.text).toContain("TEST hook 1");
    expect(mail.text).toContain("Meets every TEST rule.");
    expect(mail.text).toMatch(/TikTok: goes out /);
    const urls = [...mail.text.matchAll(/https:\/\/studio\.example\/sent\/(\S+)/g)].map((m) => m[1]);
    expect(urls).toHaveLength(3);
    const read = await Promise.all(urls.map((t) => readLinkToken(SECRET, t, EVENING)));
    expect(read.map((r) => r.ok && r.action)).toEqual(["read", "pull", "note"]);
    expect(read.every((r) => r.ok && r.clipId === id)).toBe(true);
    expect(mail.html).toContain(`href="https://studio.example/sent/${urls[1]}"`);
  });

  it("no posts: no email, no light", async () => {
    expect(await sentDigestTick(env, EVENING)).toBe("nothing");
    expect(emails()).toEqual([]);
    expect(light()).toBeUndefined();
  });

  it("a post day whose email is refused is a named failure; the clips stay unlisted and the next hour sends", async () => {
    const id = await postedClip();
    (env as unknown as Record<string, unknown>).FAKE_SERVICES = "0";
    (env as unknown as Record<string, unknown>).RESEND_API_KEY = "re_test_key";
    vi.stubGlobal("fetch", vi.fn(async () => new Response("down", { status: 500 })));
    expect(await sentDigestTick(env, EVENING)).toEqual({ failed: "DIGEST_SEND_FAILED" });
    expect(light()).toMatchObject({ light: "red", fix_guide: "clipping" });
    expect(light()!.note).toContain("DIGEST_SEND_FAILED");
    expect(one<{ status: string; stop: string }>("SELECT status, stop FROM sent_digests")).toEqual({ status: "failed", stop: "DIGEST_SEND_FAILED" });
    expect(one<{ digest_id: string | null }>("SELECT digest_id FROM clip_auto WHERE clip_id = ?", id).digest_id).toBeNull();
    vi.stubGlobal("fetch", vi.fn(async () => Response.json({ id: "re_123" })));
    expect(await sentDigestTick(env, EVENING + 3_600_000)).toBe("sent");
    expect(light()).toMatchObject({ light: "green" });
  });

  it("a send that throws is a named failure too, never 'sent'", async () => {
    await postedClip();
    (env as unknown as Record<string, unknown>).FAKE_SERVICES = "0";
    (env as unknown as Record<string, unknown>).RESEND_API_KEY = "re_test_key";
    vi.stubGlobal("fetch", vi.fn(async () => Promise.reject(new Error("network down"))));
    expect(await sentDigestTick(env, EVENING)).toEqual({ failed: "DIGEST_SEND_FAILED" });
    expect(light()).toMatchObject({ light: "red" });
  });

  it("no one to send it to (no owner email, or the address is filtered off studio notices): a named failure, not a silent skip", async () => {
    env = makeEnv({ OWNER_EMAIL: "" });
    await postedClip();
    expect(await sentDigestTick(env, EVENING)).toEqual({ failed: "DIGEST_NO_RECIPIENT" });
    expect(light()).toMatchObject({ light: "red" });
    env = makeEnv({ OWNER_EMAIL: "host@example.com", DEVELOPER_EMAIL: "host@example.com" });
    await postedClip();
    expect(await sentDigestTick(env, EVENING)).toEqual({ failed: "DIGEST_NO_RECIPIENT" });
    expect(emails()).toEqual([]);
  });

  it("a records read that fails is a named failure", async () => {
    await postedClip();
    raw.exec("ALTER TABLE clip_auto RENAME TO clip_auto_gone");
    expect(await sentDigestTick(env, EVENING)).toEqual({ failed: "DIGEST_READ_FAILED" });
    expect(light()).toMatchObject({ light: "red" });
  });

  it("practice mode (no email set up): listed, not sent, and said so in grey", async () => {
    await postedClip();
    (env as unknown as Record<string, unknown>).FAKE_SERVICES = "0";
    (env as unknown as Record<string, unknown>).PRACTICE = ["resend"];
    expect(await sentDigestTick(env, EVENING)).toBe("practice");
    expect(light()).toMatchObject({ light: "grey", fix_guide: "setup-email" });
  });
});

describe("the links", () => {
  it("a tampered, swapped or other-clip signature is refused; an expired one says so", async () => {
    const id = await postedClip();
    const good = (await link("pull", id)).slice("/sent/".length);
    const [, cid, exp, sig] = good.split(".");
    const flip = sig.slice(0, -1) + (sig.endsWith("0") ? "1" : "0");
    expect((await readLinkToken(SECRET, good)).ok).toBe(true);
    expect(await readLinkToken(SECRET, `pull.${cid}.${exp}.${flip}`)).toEqual({ ok: false, why: "bad" });
    expect(await readLinkToken(SECRET, `read.${cid}.${exp}.${sig}`.replace("read", "note"))).toEqual({ ok: false, why: "bad" });
    expect(await readLinkToken(SECRET, `pull.clp_0000000000000009.${exp}.${sig}`)).toEqual({ ok: false, why: "bad" });
    expect(await readLinkToken(SECRET, `pull.${cid}.${Number(exp) + 1}.${sig}`)).toEqual({ ok: false, why: "bad" });
    expect(await readLinkToken("another-secret", good)).toEqual({ ok: false, why: "bad" });
    expect(await readLinkToken("", good)).toEqual({ ok: false, why: "bad" });
    // a read link can never pull back: its signature is for "read"
    const readTok = (await link("read", id)).slice("/sent/".length).split(".");
    expect((await go("POST", `/sent/pull.${readTok[1]}.${readTok[2]}.${readTok[3]}`)).status).toBe(404);
    expect((await go("POST", `/sent/${readTok.join(".")}`)).status).toBe(404);
    // expired: only a correctly signed token is told it expired
    const old = await link("pull", id, Math.floor(Date.now() / 1000) - 60);
    expect((await go("POST", old)).status).toBe(410);
    expect((await go("GET", old)).status).toBe(410);
    expect(posts(id).every((p) => p.status !== "unscheduled")).toBe(true);
    expect((await go("GET", "/sent/garbage")).status).toBe(404);
  });

  it("opening a Pull back link changes nothing; only the button does", async () => {
    const id = await postedClip();
    const before = posts(id);
    const res = await go("GET", await link("pull", id));
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain('<form method="post">');
    expect(html).toContain("TEST hook 1");
    expect(posts(id)).toEqual(before);
    expect(one<{ status: string }>("SELECT status FROM clips WHERE id = ?", id).status).toBe("approved");
    expect(res.headers.get("cache-control")).toBe("no-store");
    // the token in the address never travels to a site the page links to
    expect(html).toContain('<meta name="referrer" content="no-referrer">');
  });

  it("Pull back takes every post not yet out off the calendar and out of Buffer, once; a replay does nothing", async () => {
    const id = await postedClip();
    const queued = await stillQueued();
    raw.exec(`UPDATE posts SET status = 'in_buffer', buffer_post_id = 'bp_ig' WHERE clip_id = '${id}' AND platform = 'instagram'`);
    raw.exec(`UPDATE posts SET status = 'posted', url = 'https://www.tiktok.com/@t/video/1' WHERE clip_id = '${id}' AND platform = 'tiktok'`);
    const url = await link("pull", id);
    const res = await go("POST", url);
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain("1 post pulled back");
    expect(html).toContain("Already out on TikTok");
    expect(posts(id)).toEqual([
      { platform: "instagram", status: "unscheduled", buffer_post_id: null },
      { platform: "tiktok", status: "posted", buffer_post_id: null },
    ]);
    expect(one<{ status: string }>("SELECT status FROM clips WHERE id = ?", id).status).toBe("draft");
    expect(one<{ pulled_back_at: string | null }>("SELECT pulled_back_at FROM clip_auto WHERE clip_id = ?", id).pulled_back_at).toBeTruthy();
    // the same link again: refused, nothing changes
    raw.exec(`UPDATE posts SET status = 'planned' WHERE clip_id = '${id}' AND platform = 'instagram'`);
    const again = await go("POST", url);
    queued.mockRestore();
    expect(again.status).toBe(409);
    expect(posts(id).find((p) => p.platform === "instagram")!.status).toBe("planned");
  });

  it("Buffer refusing: not pulled back, said so, and the link still works for a retry", async () => {
    const id = await postedClip();
    const queued = await stillQueued();
    raw.exec(`UPDATE posts SET status = 'in_buffer', buffer_post_id = 'bp_x' WHERE clip_id = '${id}'`);
    const buffer = await import("@worker/services/buffer");
    const spy = vi.spyOn(buffer.FakeBuffer.prototype, "deletePost").mockResolvedValue(false);
    const url = await link("pull", id);
    const res = await go("POST", url);
    expect(res.status).toBe(502);
    expect(posts(id).every((p) => p.status === "in_buffer")).toBe(true);
    spy.mockRestore();
    expect((await go("POST", url)).status).toBe(200);
    queued.mockRestore();
    expect(posts(id).every((p) => p.status === "unscheduled")).toBe(true);
  });

  it("the Read page shows the clip, its video, where it went and why it passed, with Pull back and Note links", async () => {
    const id = await postedClip();
    const html = await (await go("GET", await link("read", id))).text();
    expect(html).toContain("TEST hook 1");
    expect(html).toContain("Meets every TEST rule.");
    expect(html).toMatch(/<video [^>]*src="https:\/\/studio\.example\/media\/[a-z0-9]+"/);
    const hrefs = [...html.matchAll(/href="https:\/\/studio\.example\/sent\/([^"]+)"/g)].map((m) => m[1]);
    const acts = await Promise.all(hrefs.map((t) => readLinkToken(SECRET, t)));
    expect(acts.map((a) => a.ok && a.action)).toEqual(["pull", "note"]);
  });
});

describe("notes feed the next round", () => {
  it("a saved note reaches the next buyer read and the next cut's moment picker; the link saves once", async () => {
    const id = await postedClip();
    const url = await link("note", id);
    const form = new URLSearchParams({ kind: "never", note: "TEST-NOTE no clips that open on a laugh" });
    expect((await go("POST", url, form)).status).toBe(200);
    expect(all("SELECT kind, note, campaign_id FROM clip_notes")).toEqual([{ kind: "never", note: "TEST-NOTE no clips that open on a laugh", campaign_id: "cmp_1" }]);
    expect((await go("POST", url, form)).status).toBe(409);
    expect(all("SELECT id FROM clip_notes")).toHaveLength(1);
    // the next clip's buyer read is shown her note as a rule
    const { llm, prompts } = yes();
    const next = await postedClip(2).then(async (cid) => {
      raw.prepare("DELETE FROM clip_auto WHERE clip_id = ?").run(cid);
      raw.prepare("UPDATE clips SET status = 'draft' WHERE id = ?").run(cid);
      raw.prepare("DELETE FROM posts WHERE clip_id = ?").run(cid);
      return cid;
    });
    await autoPostCut(env, [next], llm);
    expect(prompts).toHaveLength(1);
    expect(prompts[0].user).toContain("NEVER do these again");
    expect(prompts[0].user).toContain("TEST-NOTE no clips that open on a laugh");
    // and the next cut job's spec carries it to the moment picker (jobs/clipping.py ask_moments)
    const spec = (await clipCutJob.buildSpec(env, "job_next", "cmp_1")) as { owner_notes: string };
    expect(spec.owner_notes).toContain("TEST-NOTE no clips that open on a laugh");
  });

  it("with no notes the prompts carry no notes block", async () => {
    const { llm, prompts } = yes();
    campaign();
    const id = await postedClip();
    raw.prepare("DELETE FROM clip_auto WHERE clip_id = ?").run(id);
    raw.prepare("UPDATE clips SET status = 'draft' WHERE id = ?").run(id);
    raw.prepare("DELETE FROM posts WHERE clip_id = ?").run(id);
    await autoPostCut(env, [id], llm);
    expect(prompts[0].user).not.toContain("NEVER do these again");
  });

  it("an empty note or a made-up kind is refused, saves nothing, and leaves the link usable", async () => {
    const id = await postedClip();
    const url = await link("note", id);
    expect((await go("POST", url, new URLSearchParams({ kind: "never", note: "   " }))).status).toBe(400);
    expect((await go("POST", url, new URLSearchParams({ kind: "delete_all", note: "x" }))).status).toBe(400);
    expect(all("SELECT id FROM clip_notes")).toEqual([]);
    expect((await go("POST", url, new URLSearchParams({ kind: "change", note: "shorter hooks" }))).status).toBe(200);
  });
});
