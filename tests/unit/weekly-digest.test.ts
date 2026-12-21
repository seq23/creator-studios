// Weekly by default (owner, 21 Dec 2026: "these friends' studios should just email them a digest weekly
// unless something needs them for real"). The real ticks and email service, Resend faked, in-memory D1.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Env } from "@worker/env";
import { sqliteD1 } from "./helpers/sqlite-d1";
import { UPGRADE_KEYS } from "@shared/upgrades";
import { sendEmail, type OutgoingEmail } from "@worker/services/email";
import { digestTick, expireStale, mondayOf } from "@worker/lib/digest";

const HOUR = 3600_000;
const DAY = 24 * HOUR;
const MON = Date.parse("2026-12-14T15:00:00.000Z"); // Monday 9 am Central
let raw: ReturnType<typeof sqliteD1>["raw"];
let env: Env;
let ok = true;
let mails: { subject: string; text: string }[] = [];

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  const d = sqliteD1();
  raw = d.raw;
  ok = true;
  mails = [];
  env = { DB: d.DB, APP_NAME: "Demo Studio", OWNER_EMAIL: "owner@studio.example", STUDIO_SLUG: "demo", FAKE_SERVICES: "0", RESEND_API_KEY: "re_test", PUBLIC_BASE_URL: "https://e.test", AUDIENCE_TIMEZONE: "America/Chicago", UPGRADES: JSON.stringify(Object.fromEntries(UPGRADE_KEYS.map((k) => [k, k === "emailDigest"]))) } as unknown as Env;
  vi.stubGlobal("fetch", vi.fn(async (_u: string, init: { body: string }) => {
    if (!ok) return new Response("{}", { status: 500 });
    mails.push(JSON.parse(init.body));
    return new Response(JSON.stringify({ id: "em_1" }), { status: 200 });
  }));
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});
const at = (ms: number) => vi.setSystemTime(ms);
const notice = async (when: number, kind: OutgoingEmail["kind"], subject: string, more: Partial<OutgoingEmail> = {}) => {
  at(when);
  await sendEmail(env, { kind, to: ["owner@studio.example"], subject, html: "", text: `${subject}\nThe details.`, ...more });
  raw.prepare("UPDATE digest_items SET created_at = ? WHERE subject = ?").run(new Date(when).toISOString(), subject);
};
const run = async (from: number, to: number) => {
  for (let t = from; t <= to; t += HOUR) {
    at(t);
    await digestTick(env, t);
  }
};

describe("the weekly digest", () => {
  it("ordinary news all week is one email, on Monday", async () => {
    await notice(MON + DAY, "clips_ready", "3 clips ready");
    await notice(MON + 3 * DAY, "clips_ready", "5 clips ready");
    await notice(MON + 4 * DAY, "connection_needs_you", "Hunter needs you", { urgent: false });
    await run(MON + DAY, MON + 7 * DAY - 2 * HOUR);
    expect(mails).toEqual([]);
    await run(MON + 7 * DAY - HOUR, MON + 8 * DAY);
    expect(mails.length).toBe(1);
    expect(mails[0]!.subject).toMatch(/^Your week in the studio/);
    expect(mails[0]!.text).toMatch(/3 clips ready[\s\S]*5 clips ready/);
  });

  it("something that needs her goes that day, alone, and Monday does not repeat it", async () => {
    await notice(MON + DAY, "clips_ready", "3 clips ready");
    await notice(MON + 2 * DAY, "connection_needs_you", "Buffer needs you: reconnect it");
    await run(MON + 2 * DAY, MON + 3 * DAY);
    expect(mails.map((m) => m.subject)).toEqual(["Buffer needs you: reconnect it"]);
    expect(mails[0]!.text).not.toMatch(/3 clips ready/);
    await run(MON + 3 * DAY + HOUR, MON + 7 * DAY + HOUR);
    expect(mails.length).toBe(2);
    expect(mails[1]!.text).toMatch(/3 clips ready/);
    expect(mails[1]!.text).not.toMatch(/Buffer needs you/);
  });

  it("a post failing every day is not an email every day; a file warning is never held back by it", async () => {
    for (let d = 1; d <= 3; d++) {
      await notice(MON + d * DAY, "posting_problem", `Post ${d} did not go out`);
      await run(MON + d * DAY, MON + d * DAY + 5 * HOUR);
    }
    expect(mails.length).toBe(1);
    await notice(MON + 3 * DAY + 6 * HOUR, "heads_up", "Last reminder: files clear Sunday", { urgent: true });
    await run(MON + 3 * DAY + 6 * HOUR, MON + 3 * DAY + 7 * HOUR);
    expect(mails.length).toBe(2);
    expect(mails[1]!.text).toMatch(/Needs you: Last reminder/);
  });

  it("a Monday email that failed goes the next day, not the next week", async () => {
    await notice(MON - DAY, "clips_ready", "3 clips ready");
    ok = false;
    await run(MON, MON + 6 * HOUR);
    ok = true;
    await run(MON + DAY - 2 * HOUR, MON + 2 * DAY);
    expect(mails.length).toBe(1);
    expect(mails[0]!.subject).toMatch(/^Your week in the studio/);
  });

  it("an urgent file warning never expires unsent; an old clips notice does", async () => {
    await notice(MON - 12 * DAY, "heads_up", "Last reminder", { urgent: true });
    await notice(MON - 12 * DAY, "clips_ready", "Old clips");
    await expireStale(env, MON, "monday");
    expect(raw.prepare("SELECT subject FROM digest_items WHERE expired_at IS NOT NULL").all()).toEqual([{ subject: "Old clips" }]);
  });

  it("knows the week's Monday, Sundays included", () => {
    expect([mondayOf("2026-12-14"), mondayOf("2026-12-20"), mondayOf("2027-01-01")]).toEqual(["2026-12-14", "2026-12-14", "2026-12-28"]);
  });
});
