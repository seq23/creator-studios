// The health list shows one row per thing, under the name the running code writes, and an old
// green from a pasted key is not re-stated as "Working" (1 Jan 2027: sample1 still listed two
// rows last written on 7 Nov).
import { beforeEach, describe, expect, it } from "vitest";
import { Hono } from "hono";
import type { Env, Vars } from "@worker/env";
import { listHealth, setHealth } from "@worker/lib/db";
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
