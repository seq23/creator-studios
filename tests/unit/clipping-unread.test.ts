// Free AI root fix (21 Dec 2026): campaigns no free model could read are kept as "not read yet" and tried
// again later the same day (at most 3 times, 2 hours apart), never dropped, and the Clipping tab says so.
import { beforeEach, describe, expect, it } from "vitest";
import type { Env } from "@worker/env";
import { sqliteD1 } from "./helpers/sqlite-d1";
import { memoryR2 } from "./helpers/r2-memory";
import { clipDiscoverJob } from "@worker/jobs/clip_discover";
import { clippingHome, retryUnreadDiscovery } from "@worker/lib/clipping";
import { UNREAD_RETRIES_PER_DAY, DISCOVERY_STOPS } from "@shared/clipping";

const ON = JSON.stringify({ on: true, running: true, doItForMe: false, postsPerAccountPerDay: 3 });
let env: Env;
let raw: ReturnType<typeof sqliteD1>["raw"];

function makeEnv(clipping: string): Env {
  const d = sqliteD1();
  raw = d.raw;
  return {
    DB: d.DB, FILES: memoryR2().FILES, ASSETS: { fetch: async () => new Response("x") },
    APP_NAME: "Demo", OWNER_NAME: "", OWNER_EMAIL: "o@studio.example", STUDIO_SLUG: "sample3", FAKE_SERVICES: "1",
    PUBLIC_BASE_URL: "https://studio.example", GITHUB_REPO: "seq23/example", AUDIENCE_TIMEZONE: "America/Chicago",
    ENV_NAME: "dev", AUTH_MODE: "code", SESSION_SECRET: "s", SECRETS_KEY: "YcLVEjArFviauClfN6thsYumeyr3wqfUT9D2VnMNTm0=",
    JOB_SHARED_SECRET: "j", CLIPPING: clipping,
  } as unknown as Env;
}

// Noon in Chicago on 22 Dec 2026 (UTC-6): 18:00Z. Earlier runs the same local day are 06:00Z-17:00Z.
const NOW = Date.parse("2026-12-22T18:00:00Z");
const run = (iso: string, unread: number) => raw.prepare("INSERT INTO clip_discovery_runs (id, ran_at, read_count, kept, dropped_no_rights, stops, unread) VALUES (?, ?, 5, 0, 0, '[]', ?)").run(`r${iso}`, iso, unread);
const jobs = () => (raw.prepare("SELECT COUNT(*) AS n FROM jobs WHERE type = 'clip_discover'").get() as { n: number }).n;

beforeEach(() => {
  env = makeEnv(ON);
});

describe("unread campaigns are stored, shown and retried", () => {
  it("SOME_UNREAD is a stop the Worker keeps, and the run's unread count is stored and shown", async () => {
    expect(DISCOVERY_STOPS).toContain("SOME_UNREAD");
    await clipDiscoverJob.applyResult(env, "j1", null, {
      read_count: 3, campaigns: [], seen_ids: [], unread: 2,
      stops: [{ source: "content_rewards", stop: "SOME_UNREAD", note: "2 campaign(s) could not be read yet." }],
    });
    const home = await clippingHome(env);
    expect(home.discovery?.unread).toBe(2);
    expect(home.discovery?.stops.map((s) => s.stop)).toContain("SOME_UNREAD");
  });

  it("a forged unread count is never trusted: negative is 0, a huge one is capped at 500, a word is 0", async () => {
    const stored = async (unread: unknown) => {
      raw.prepare("DELETE FROM clip_discovery_runs").run();
      await clipDiscoverJob.applyResult(env, "j1", null, { read_count: 1, campaigns: [], seen_ids: [], unread, stops: [] });
      return (raw.prepare("SELECT unread FROM clip_discovery_runs").get() as { unread: number }).unread;
    };
    expect(await stored(-5)).toBe(0);
    expect(await stored(99999)).toBe(500);
    expect(await stored("7")).toBe(0);
  });

  it("retries a run that left campaigns unread once 2 hours have passed, and starts one job", async () => {
    run("2026-12-22T12:00:00Z", 3); // 06:00 Chicago, 12 h ago
    expect(await retryUnreadDiscovery(env, NOW)).toBe(true);
    expect(jobs()).toBe(1);
  });

  it("does not retry inside the 2-hour gap", async () => {
    run("2026-12-22T17:00:00Z", 3);
    expect(await retryUnreadDiscovery(env, NOW)).toBe(false);
    expect(jobs()).toBe(0);
  });

  it("does not retry when the last run read everything", async () => {
    run("2026-12-22T12:00:00Z", 0);
    expect(await retryUnreadDiscovery(env, NOW)).toBe(false);
    expect(jobs()).toBe(0);
  });

  it("stops after 3 retries on the same day", async () => {
    run("2026-12-22T07:00:00Z", 3);
    for (let i = 0; i < UNREAD_RETRIES_PER_DAY; i++) run(`2026-12-22T${String(9 + i * 2).padStart(2, "0")}:00:00Z`, 3);
    expect(await retryUnreadDiscovery(env, NOW)).toBe(false);
    expect(jobs()).toBe(0);
  });

  it("does not retry yesterday's unread run (the daily lane starts today's)", async () => {
    run("2026-12-21T12:00:00Z", 3);
    expect(await retryUnreadDiscovery(env, NOW)).toBe(false);
  });

  it("does nothing while Clipping is switched off, and with no run at all", async () => {
    expect(await retryUnreadDiscovery(env, NOW)).toBe(false);
    env = makeEnv(JSON.stringify({ on: false, running: false }));
    run("2026-12-22T12:00:00Z", 3);
    expect(await retryUnreadDiscovery(env, NOW)).toBe(false);
    expect(jobs()).toBe(0);
  });
});
