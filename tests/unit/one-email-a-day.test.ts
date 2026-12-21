// One email a day, root fix (owner, 21 Dec 2026: "fix email for everyone and make sure the emails are
// not annoying we dont need multiple emails a day. we can do a digest"). The real digest ticks, the
// real email service with a faked Resend, on an in-memory D1.
import { readFileSync } from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Env } from "@worker/env";
import { sqliteD1 } from "./helpers/sqlite-d1";
import { UPGRADE_KEYS } from "@shared/upgrades";
import { resendRefusal, scrubRefusal, sendEmail } from "@worker/services/email";
import { digestTick, expireStale, MAX_ATTEMPTS } from "@worker/lib/digest";
import { supplyMonitor } from "@worker/crons/daily";
import { weekly } from "@worker/crons/weekly";

let raw: ReturnType<typeof sqliteD1>["raw"];
const DAY = 86400_000;
// Tuesday 15 Dec 2026, 9 am Central (after the default 8 am digest hour).
const NOW = Date.parse("2026-12-15T15:00:00.000Z");
const ago = (ms: number) => new Date(NOW - ms).toISOString();

/** These cases are the "Each day" choice; weekly (the default) is tests/unit/weekly-digest.test.ts. */
function makeEnv(extra: Partial<Record<string, string>> = {}, days = "daily"): Env {
  const d = sqliteD1();
  raw = d.raw;
  if (days) raw.prepare("INSERT INTO settings (key, value) VALUES ('digest_days', ?)").run(JSON.stringify(days));
  return {
    DB: d.DB,
    APP_NAME: "Demo Studio",
    OWNER_EMAIL: "owner@studio.example",
    STUDIO_SLUG: "demo",
    FAKE_SERVICES: "0",
    RESEND_API_KEY: "re_test",
    PUBLIC_BASE_URL: "https://e.test",
    AUDIENCE_TIMEZONE: "America/Chicago",
    UPGRADES: JSON.stringify(Object.fromEntries(UPGRADE_KEYS.map((k) => [k, k === "emailDigest"]))),
    ...extra,
  } as unknown as Env;
}
const item = (kind: string, subject: string, createdAt: string, urgent = 0) =>
  raw.prepare("INSERT INTO digest_items (id, kind, urgent, subject, body, created_at) VALUES (?, ?, ?, ?, 'The details.', ?)").run(`dgi_${kind}_${subject}`.slice(0, 60), kind, urgent, subject, createdAt);
const count = (sql: string) => (raw.prepare(sql).get() as { n: number }).n;
const resendOk = () => vi.fn(async () => new Response(JSON.stringify({ id: "em_1" }), { status: 200 }));
afterEach(() => vi.unstubAllGlobals());

describe("A1: a Resend refusal keeps its name and a scrubbed message", () => {
  const LEGACY_400 = JSON.stringify({ message: "The associated domain with your API key is not verified. Please, create a new API key with full access or with a verified domain.", statusCode: 400 });
  it("the legacy 400 (no name) says which key to replace, in plain words", () => {
    const m = resendRefusal(400, LEGACY_400);
    expect(m).toMatch(/not verified/);
    expect(m).toMatch(/RESEND_API_KEY/);
    expect(m).not.toBe("Resend answered 400");
  });
  it("a named error keeps its name; the message loses every address, key and long token", () => {
    const body = JSON.stringify({ name: "validation_error", statusCode: 422, message: "Invalid `to` field: someone@example.com re_AbC123_def456 abcdefghijklmnopqrstuvwxyz0123456789" });
    const m = resendRefusal(422, body);
    expect(m).toContain("validation_error");
    expect(m).toContain("Invalid `to` field");
    expect(m).not.toMatch(/@|re_|abcdefghijkl/);
    expect(scrubRefusal("x y ".repeat(200)).length).toBeLessThanOrEqual(160);
  });
  it("an unreadable body still says the status (never throws)", () => {
    expect(resendRefusal(500, "boom")).toBe("Resend answered 500");
    expect(resendRefusal(502, "<html>")).toBe("Resend answered 502");
  });
  it("the real send path carries the reason into the result and the health light", async () => {
    const env = makeEnv({ UPGRADES: "{}" });
    vi.stubGlobal("fetch", vi.fn(async () => new Response(LEGACY_400, { status: 400 })));
    const r = await sendEmail(env, { kind: "clips_ready", to: ["owner@studio.example"], subject: "s", html: "h", text: "t" });
    expect(r.ok).toBe(false);
    expect(r.error).toMatch(/not verified/);
    expect((raw.prepare("SELECT note FROM health WHERE name = 'Email (Resend)'").get() as { note: string }).note).toMatch(/not verified/);
  });
});

describe("A2: at most one email a day", () => {
  it("a failed digest is tried at most twice that day (hourly ticks), then the next day carries the notices", async () => {
    const env = makeEnv();
    item("clips_ready", "3 clips are ready", ago(1000));
    const f = vi.fn(async () => new Response(JSON.stringify({ message: "The associated domain with your API key is not verified.", statusCode: 400 }), { status: 400 }));
    vi.stubGlobal("fetch", f);
    for (let h = 0; h < 12; h++) await digestTick(env, NOW + h * 3600_000);
    expect(f).toHaveBeenCalledTimes(MAX_ATTEMPTS);
    expect(count("SELECT attempts AS n FROM email_digests")).toBe(MAX_ATTEMPTS);
    // Next day, key fixed: one digest carries the waiting notice.
    vi.stubGlobal("fetch", resendOk());
    expect(await digestTick(env, NOW + DAY)).toBe("sent");
    expect(count("SELECT COUNT(*) AS n FROM digest_items WHERE digest_id IS NOT NULL")).toBe(1);
  });

  it("no address to send to is not a failed send: no slot, no failed row, nothing hourly", async () => {
    const env = makeEnv({ OWNER_EMAIL: "" });
    item("clips_ready", "3 clips are ready", ago(1000));
    const f = vi.fn();
    vi.stubGlobal("fetch", f);
    for (let h = 0; h < 6; h++) expect(await digestTick(env, NOW + h * 3600_000)).toBe("no_recipient");
    expect(count("SELECT COUNT(*) AS n FROM email_digests")).toBe(0);
    expect(f).not.toHaveBeenCalled();
  });

  it("a nudge alone is not news; with real news it rides along", async () => {
    const env = makeEnv();
    vi.stubGlobal("fetch", resendOk());
    item("time_to_dump", "Time to dump", ago(3600_000));
    expect(await digestTick(env, NOW)).toBe("nothing");
    item("clips_ready", "3 clips are ready", ago(1000));
    expect(await digestTick(env, NOW)).toBe("sent");
    expect(count("SELECT COUNT(*) AS n FROM digest_items WHERE digest_id IS NOT NULL")).toBe(2);
  });

  it("stale notices are marked expired, never sent and never deleted", async () => {
    const env = makeEnv();
    vi.stubGlobal("fetch", resendOk());
    item("time_to_dump", "Old nudge", ago(2 * DAY));
    item("weekly_recap", "Old recap", ago(5 * DAY));
    expect(await digestTick(env, NOW)).toBe("nothing");
    expect(count("SELECT COUNT(*) AS n FROM digest_items WHERE expired_at IS NOT NULL")).toBe(2);
    expect(count("SELECT COUNT(*) AS n FROM digest_items")).toBe(2);
    expect(count("SELECT COUNT(*) AS n FROM email_digests")).toBe(0);
  });

  it("a Mondays-only digest still carries a week's notices, but not a nudge older than a day", async () => {
    const env = makeEnv();
    item("clips_ready", "Old but this week", ago(6 * DAY));
    item("time_to_dump", "Nudge", ago(2 * DAY));
    await expireStale(env, NOW, "monday");
    expect(raw.prepare("SELECT kind FROM digest_items WHERE expired_at IS NOT NULL").all()).toEqual([{ kind: "time_to_dump" }]);
  });

  it("posting stopped joins the day's one digest instead of an email of its own", async () => {
    const env = makeEnv();
    const f = resendOk();
    vi.stubGlobal("fetch", f);
    await sendEmail(env, { kind: "posting_problem", to: ["owner@studio.example"], subject: "TikTok refused a post", html: "", text: "TikTok refused a post\nIt said no." });
    await sendEmail(env, { kind: "connection_needs_you", to: ["owner@studio.example"], subject: "Buffer needs you", html: "", text: "Buffer needs you\nReconnect." });
    expect(f).not.toHaveBeenCalled(); // queued, not sent
    expect(await digestTick(env, NOW)).toBe("sent");
    expect(f).toHaveBeenCalledTimes(1);
    const sent = JSON.parse((f.mock.calls[0] as unknown as [string, { body: string }])[1].body) as { subject: string; text: string };
    expect(sent.text).toMatch(/Posting stopped: TikTok refused a post/);
    expect(sent.text).toMatch(/Posting stopped: Buffer needs you/);
    expect(sent.subject).toMatch(/2 stopped/);
    expect(raw.prepare("SELECT kind FROM emails_sent WHERE kind = 'posting_stopped'").all()).toEqual([]);
  });

  it("the hourly lane no longer schedules the separate Posting stopped email", () => {
    const src = readFileSync(path.resolve(__dirname, "../../worker/crons/index.ts"), "utf8");
    expect(src).not.toMatch(/stoppedTick\(/);
    expect(src).toMatch(/digestTick\(/);
  });
});

describe("A3: nudges never repeat for an idle studio, an empty week is not mailed", () => {
  it("Time to dump goes once; again only after a dump since, never for an idle studio", async () => {
    const env = makeEnv({ UPGRADES: "{}", FAKE_SERVICES: "1" });
    await supplyMonitor(env);
    expect(count("SELECT COUNT(*) AS n FROM emails_sent WHERE kind = 'time_to_dump'")).toBe(1);
    // 10 days later, still idle: not again (it used to repeat every 3 days).
    raw.exec("UPDATE emails_sent SET sent_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '-10 days')");
    await supplyMonitor(env);
    expect(count("SELECT COUNT(*) AS n FROM emails_sent WHERE kind = 'time_to_dump'")).toBe(1);
    // She dumped since, and it is still low after cutting: one more.
    raw.exec("INSERT INTO dumps (id, door, notes, status) VALUES ('dmp_x', 'new', '', 'reviewed')");
    await supplyMonitor(env);
    expect(count("SELECT COUNT(*) AS n FROM emails_sent WHERE kind = 'time_to_dump'")).toBe(2);
  });

  it("an all-zero weekly recap is not sent; a week with an approved clip is", async () => {
    const env = makeEnv({ UPGRADES: "{}", FAKE_SERVICES: "1" });
    await weekly(env);
    expect(count("SELECT COUNT(*) AS n FROM emails_sent WHERE kind = 'weekly_recap'")).toBe(0);
    raw.exec("INSERT INTO dumps (id, door, notes, status) VALUES ('dmp_r', 'new', '', 'reviewed')");
    raw.exec("INSERT INTO assets (id, dump_id, file_name, mime_type, r2_key, upload_status) VALUES ('a1', 'dmp_r', 'a.mp4', 'video/mp4', 'k', 'uploaded')");
    raw.exec("INSERT INTO clips (id, asset_id, dump_id, start_s, end_s, recipe, hook_text, caption, hashtags, score, r2_key, cover_r2_key, media_token, status) VALUES ('c1', 'a1', 'dmp_r', 0, 20, 'hook_first', 'h', 'c', '#x', 90, 'k', 'k', 'tok', 'approved')");
    await weekly(env);
    expect(count("SELECT COUNT(*) AS n FROM emails_sent WHERE kind = 'weekly_recap'")).toBe(1);
  });
});

describe("A4: every studio digests its emails", () => {
  it("each registry entry has emailDigest on", () => {
    const dir = path.resolve(__dirname, "../../studios");
    for (const s of ["ashly", "clips", "hadiyah", "mercedes", "sample1", "sample3", "sheila"]) {
      expect(JSON.parse(readFileSync(path.join(dir, `${s}.json`), "utf8")).upgrades?.emailDigest, s).toBe(true);
    }
  });
});
