// The health list shows one row per thing, under the name the running code writes, and an old
// green from a pasted key is not re-stated as "Working" (1 Jan 2027: sample1 still listed two
// rows last written on 7 Nov).
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Hono } from "hono";
import type { Env, Vars } from "@worker/env";
import { saveConnection } from "@worker/lib/connections";
import { listHealth, setHealth } from "@worker/lib/db";
import { hydrate } from "@worker/lib/practice";
import { connections } from "@worker/routes/connections";
import { setup } from "@worker/routes/setup";
import { foldHealth, STALE_AFTER_MS } from "@shared/health";
import { sqliteD1 } from "./helpers/sqlite-d1";

const TOKEN = "noelle-pnp-studio-operator-token-0123456789abcdef";
const BARE = ["buffer", "resend", "github", "meta", "google", "tiktok", "elevenlabs"];

const app = new Hono<{ Bindings: Env; Variables: Vars }>();
app.use("*", async (c, next) => {
  c.set("fake", true);
  await next();
});
app.route("/api/connections", connections);
app.route("/api/setup", setup);

let db: ReturnType<typeof sqliteD1>;
const env = () =>
  ({
    DB: db.DB,
    OWNER_EMAIL: "owner@studio.example",
    SESSION_SECRET: "session-secret-for-tests-1234567890",
    APP_NAME: "Studio",
    FAKE_SERVICES: "1",
    PUBLIC_BASE_URL: "http://studio.example",
    NOELLE_STUDIO_TOKEN: TOKEN,
  }) as unknown as Env;

const post = (path: string) => app.request(`http://studio.example${path}`, { method: "POST", headers: { authorization: `Bearer ${TOKEN}` } }, env());
const stored = async () => (await db.DB.prepare("SELECT name, light, note FROM health").all<{ name: string; light: string; note: string }>()).results;

beforeEach(() => {
  db = sqliteD1();
});

describe("bare service rows", () => {
  it("are hidden once the fuller row exists, and stay in the table", async () => {
    await setHealth(db.DB, "buffer", "grey", "Practice mode");
    await setHealth(db.DB, "openrouter", "green", "Connected");
    expect((await listHealth(db.DB)).map((h) => h.name).sort()).toEqual(["buffer", "openrouter"]);
    await setHealth(db.DB, "Buffer", "green", "Posting");
    expect((await listHealth(db.DB)).map((h) => h.name).sort()).toEqual(["Buffer", "openrouter"]);
    expect((await stored()).map((h) => h.name).sort()).toEqual(["Buffer", "buffer", "openrouter"]);
  });

  it("are never written by Disconnect everything: the real row takes the news", async () => {
    expect((await post("/api/connections/disconnect-all")).status).toBe(200);
    const rows = await stored();
    expect(rows.filter((h) => BARE.includes(h.name))).toEqual([]);
    for (const name of ["Buffer", "Instagram stats", "YouTube stats", "TikTok stats"]) expect(rows.find((h) => h.name === name)?.note).toBe("Disconnected");
    expect(rows.find((h) => h.name === "openrouter")?.note).toBe("Disconnected");
    // Email and the job runner do not stop with the stored key: their timed check writes them.
    for (const name of ["Email (Resend)", "Job runner (GitHub)"]) expect(rows.find((h) => h.name === name)?.note).toMatch(/^Test mode/);
  });

  it("are never written by one Disconnect or by Setup's Remove", async () => {
    expect((await post("/api/connections/meta/disconnect")).status).toBe(200);
    expect((await post("/api/setup/elevenlabs/remove")).status).toBe(200);
    expect((await stored()).map((h) => h.name).sort()).toEqual(["Instagram stats", "Voice · ElevenLabs"]);
  });
});

describe("her own Resend or GitHub key is removed", () => {
  const live = (host: Record<string, string>) =>
    ({ ...env(), FAKE_SERVICES: undefined, SECRETS_KEY: "YcLVEjArFviauClfN6thsYumeyr3wqfUT9D2VnMNTm0=", ...host }) as unknown as Env;
  // as worker/index.ts does it: the stored keys are laid over the env when the request starts
  const call = async (path: string, raw: Env) =>
    app.request(`http://studio.example${path}`, { method: "POST", headers: { authorization: `Bearer ${TOKEN}` } }, await hydrate(raw));
  const light = async (name: string) => (await stored()).find((h) => h.name === name);
  const keys = async (raw: Env) => {
    await saveConnection(raw, "resend", JSON.stringify({ key: "re_test_key" }), "ok", {});
    await saveConnection(raw, "github", JSON.stringify({ token: "test-token", repo: "owner/jobs" }), "ok", {});
  };
  beforeEach(() => vi.stubGlobal("fetch", async () => { throw new Error("no network in this test"); }));
  afterEach(() => vi.unstubAllGlobals());

  for (const [how, paths] of [
    ["Disconnect everything", ["/api/connections/disconnect-all"]],
    ["one Disconnect each", ["/api/connections/resend/disconnect", "/api/connections/github/disconnect"]],
    ["Setup's Remove", ["/api/setup/resend/remove", "/api/setup/github/remove"]],
  ] as [string, string[]][]) {
    it(`${how}: nothing stays Ready on a key that is gone`, async () => {
      const raw = live({});
      await keys(raw);
      for (const path of paths) expect((await call(path, raw)).status).toBe(200);
      for (const name of ["Email (Resend)", "Job runner (GitHub)"]) expect(await light(name)).toMatchObject({ light: "grey" });
    });
  }

  it("a studio on the host's email key still reads Ready to send", async () => {
    const raw = live({ STUDIO_KIND: "host-accounts", HOST_KEYS: "RESEND_API_KEY", RESEND_API_KEY: "re_host_key" });
    await keys(raw);
    expect((await call("/api/setup/resend/remove", raw)).status).toBe(200);
    expect(await light("Email (Resend)")).toMatchObject({ light: "green", note: "Ready to send" });
  });
});

describe("Check everything now, on a pasted-key green whose key is gone", () => {
  it("turns it grey Not connected, and adds no row for a service she never had", async () => {
    await setHealth(db.DB, "openrouter", "green", "Connected");
    await setHealth(db.DB, "vizard", "green", "Vizard connected");
    const { recheckEverything } = await import("@worker/crons/buffer-sync");
    await recheckEverything(env());
    const rows = await stored();
    for (const name of ["openrouter", "vizard"]) expect(rows.find((h) => h.name === name)).toMatchObject({ light: "grey", note: "Not connected" });
    expect(rows.filter((h) => ["firecrawl", "hunter", "klap"].includes(h.name))).toEqual([]);
  });
});

describe("an old green from a pasted key", () => {
  const checked = "2026-11-07T18:00:00.000Z";
  const at = Date.parse(checked);
  const row = (name: string, light: "green" | "red" | "yellow" = "green") => ({ name, light, note: "Connected", fix_guide: null, checked_at: checked });

  it("turns grey and stale after 7 days, not at 7 days", () => {
    for (const name of ["openrouter", "firecrawl", "hunter", "opusclip", "vizard", "klap", "submagic", "descript"]) {
      expect(foldHealth([row(name)], at + STALE_AFTER_MS)[0]).toMatchObject({ light: "green", stale: false });
      expect(foldHealth([row(name)], at + STALE_AFTER_MS + 1)[0]).toMatchObject({ light: "grey", stale: true });
    }
    expect(STALE_AFTER_MS).toBe(7 * 86_400_000);
  });

  it("leaves a fault as it is, and leaves timed lights alone", () => {
    const later = at + 60 * 86_400_000;
    expect(foldHealth([row("openrouter", "red")], later)[0]).toMatchObject({ light: "red", stale: false });
    expect(foldHealth([row("hunter", "yellow")], later)[0]).toMatchObject({ light: "yellow", stale: false });
    for (const name of ["Buffer", "Email (Resend)", "Voice · ElevenLabs", "Instagram stats"]) expect(foldHealth([row(name)], later)[0]).toMatchObject({ light: "green", stale: false });
  });
});
