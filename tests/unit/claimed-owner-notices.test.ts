// A claimed studio (owner_email in settings, no OWNER_EMAIL secret) still gets its notices: the digest
// goes to the claimed owner and Settings shows that address, never [undefined] (back-ported from the
// the sibling studio repo, 22 Dec 2026). The real digestTick and settings route, Resend faked, in-memory D1.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Env } from "@worker/env";
import { sqliteD1 } from "./helpers/sqlite-d1";
import { UPGRADE_KEYS } from "@shared/upgrades";
import { digestTick } from "@worker/lib/digest";
import { readSettings } from "@worker/routes/settings";

const NOW = Date.parse("2026-12-15T15:00:00.000Z"); // Tuesday 9 am Central
let raw: ReturnType<typeof sqliteD1>["raw"];
let env: Env;
let sent: { to: string[]; subject: string }[] = [];

beforeEach(() => {
  const d = sqliteD1();
  raw = d.raw;
  raw.prepare("INSERT INTO settings (key, value) VALUES ('digest_days', '\"daily\"')").run();
  sent = [];
  env = {
    DB: d.DB, APP_NAME: "Demo Studio", STUDIO_SLUG: "demo", FAKE_SERVICES: "0", RESEND_API_KEY: "re_test",
    PUBLIC_BASE_URL: "https://e.test", AUDIENCE_TIMEZONE: "America/Chicago",
    UPGRADES: JSON.stringify(Object.fromEntries(UPGRADE_KEYS.map((k) => [k, k === "emailDigest"]))),
  } as unknown as Env; // no OWNER_EMAIL: a claimed studio has none
  vi.stubGlobal("fetch", vi.fn(async (_u: string, init: { body: string }) => {
    sent.push(JSON.parse(init.body));
    return new Response(JSON.stringify({ id: "em_1" }), { status: 200 });
  }));
  raw.prepare("INSERT INTO digest_items (id, kind, urgent, subject, body, created_at) VALUES ('dgi_1', 'clips_ready', 0, '3 clips are ready', 'The details.', ?)").run(new Date(NOW - 1000).toISOString());
});
afterEach(() => vi.unstubAllGlobals());

const claim = (email: string) => raw.prepare("INSERT INTO settings (key, value) VALUES ('owner_email', ?)").run(JSON.stringify(email));
const getSettings = () => readSettings(env);

describe("a claimed studio with no OWNER_EMAIL secret", () => {
  it("the digest goes to the claimed owner", async () => {
    claim("Claimed@Studio.example");
    expect(await digestTick(env, NOW)).toBe("sent");
    expect(sent.length).toBe(1);
    expect(sent[0]!.to).toEqual(["claimed@studio.example"]);
  });

  it("Settings shows the claimed owner as the notice address, never [undefined]", async () => {
    claim("claimed@studio.example");
    expect((await getSettings()).notify_emails).toEqual(["claimed@studio.example"]);
  });

  it("no owner at all (nothing claimed, no secret) is no recipient and an empty list, not a crash or [undefined]", async () => {
    expect(await digestTick(env, NOW)).toBe("no_recipient");
    expect(sent.length).toBe(0);
    expect((await getSettings()).notify_emails).toEqual([]);
  });
});
