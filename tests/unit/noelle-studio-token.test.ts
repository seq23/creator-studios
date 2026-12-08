// Operator Bearer token auth (NOELLE_STUDIO_TOKEN) for studio API management (e.g. P&P Studio).
// Fail closed when unset/empty/<32 chars; never permitted on /api/auth/*.
import { beforeEach, describe, expect, it } from "vitest";
import { Hono } from "hono";
import { createHash } from "node:crypto";
import type { Env, Vars } from "@worker/env";
import { MIN_STUDIO_TOKEN_LEN, NOELLE_ACTOR, requireOwner, requireUser, studioTokenFromRequest } from "@worker/lib/auth";
import { auth } from "@worker/routes/auth";
import { home } from "@worker/routes/home";
import { me } from "@worker/routes/me";
import { photos } from "@worker/routes/photos";
import { settings } from "@worker/routes/settings";
import { sqliteD1 } from "./helpers/sqlite-d1";

const BASE = "http://studio.example";
const VALID_TOKEN = "noelle-pnp-studio-operator-token-0123456789abcdef";
const WRONG_TOKEN = "noelle-pnp-studio-operator-token-0123456789abcde0";
const SHORT_TOKEN = "a".repeat(MIN_STUDIO_TOKEN_LEN - 1);

const app = new Hono<{ Bindings: Env; Variables: Vars }>();
app.use("*", async (c, next) => {
  c.set("fake", true);
  await next();
});
app.get("/api/who", requireUser, (c) => c.json(c.get("user")));
app.post("/api/owner-only", requireUser, requireOwner, (c) => c.json({ ok: true, actor: c.get("user").email }));
app.route("/api/auth", auth);
app.route("/api/me", me);
app.route("/api/home", home);
app.route("/api/photos", photos);
app.route("/api/settings", settings);

let db: ReturnType<typeof sqliteD1>;

const envFor = (over: Partial<Env> = {}): Env =>
  ({
    DB: db.DB,
    OWNER_EMAIL: "owner@studio.example",
    SESSION_SECRET: "session-secret-for-tests-1234567890",
    APP_NAME: "Porch & Party Studio",
    FAKE_SERVICES: "1",
    PUBLIC_BASE_URL: BASE,
    AUDIENCE_TIMEZONE: "America/Chicago",
    PHOTO_POSTS: JSON.stringify({ on: true, cadence: "daily", headsUpHours: 12 }),
    ...over,
  }) as unknown as Env;

const bearer = (token: string) => ({ authorization: `Bearer ${token}` });

beforeEach(() => {
  db = sqliteD1();
});

describe("NOELLE_STUDIO_TOKEN Bearer auth", () => {
  it("authenticates /api/home, /api/photos read+write, /api/settings/health, and requireOwner routes", async () => {
    const env = envFor({ NOELLE_STUDIO_TOKEN: VALID_TOKEN });

    const who = await app.request(`${BASE}/api/who`, { headers: bearer(VALID_TOKEN) }, env);
    expect(who.status).toBe(200);
    expect(await who.json()).toEqual({ id: "noelle", email: NOELLE_ACTOR, role: "owner" });

    const ownerOnly = await app.request(`${BASE}/api/owner-only`, { method: "POST", headers: bearer(VALID_TOKEN) }, env);
    expect(ownerOnly.status).toBe(200);
    expect(await ownerOnly.json()).toEqual({ ok: true, actor: NOELLE_ACTOR });

    const homeRes = await app.request(`${BASE}/api/home`, { headers: bearer(VALID_TOKEN) }, env);
    expect(homeRes.status).toBe(200);

    const photosGet = await app.request(`${BASE}/api/photos`, { headers: bearer(VALID_TOKEN) }, env);
    expect(photosGet.status).toBe(200);

    const packCreate = await app.request(
      `${BASE}/api/photos/packs`,
      {
        method: "POST",
        headers: { ...bearer(VALID_TOKEN), "content-type": "application/json" },
        body: JSON.stringify({ note: "Fall porch setup with pumpkins" }),
      },
      env,
    );
    expect(packCreate.status).toBe(200);
    const created = (await packCreate.json()) as { id: string };
    expect(created.id).toBeTruthy();

    const packPatch = await app.request(
      `${BASE}/api/photos/packs/${created.id}`,
      {
        method: "PATCH",
        headers: { ...bearer(VALID_TOKEN), "content-type": "application/json" },
        body: JSON.stringify({ note: "Updated porch note" }),
      },
      env,
    );
    expect(packPatch.status).toBe(200);
    expect(await packPatch.json()).toMatchObject({ ok: true });

    const healthRes = await app.request(`${BASE}/api/settings/health`, { headers: bearer(VALID_TOKEN) }, env);
    expect(healthRes.status).toBe(200);

    // Token is never leaked in /api/me or /api/settings responses
    const meText = await (await app.request(`${BASE}/api/me`, { headers: bearer(VALID_TOKEN) }, env)).text();
    const settingsText = await (await app.request(`${BASE}/api/settings`, { headers: bearer(VALID_TOKEN) }, env)).text();
    expect(meText).not.toContain(VALID_TOKEN);
    expect(settingsText).not.toContain(VALID_TOKEN);
  });

  it("fails closed (401) when NOELLE_STUDIO_TOKEN is unset, empty, whitespace, or < 32 chars", async () => {
    for (const tokenEnv of [undefined, "", "   ".repeat(15), SHORT_TOKEN]) {
      const env = envFor({ NOELLE_STUDIO_TOKEN: tokenEnv });
      const sent = tokenEnv && tokenEnv.trim().length > 0 ? tokenEnv.trim() : VALID_TOKEN;
      expect((await app.request(`${BASE}/api/home`, { headers: bearer(sent) }, env)).status).toBe(401);
      expect((await app.request(`${BASE}/api/photos`, { headers: bearer(sent) }, env)).status).toBe(401);
      expect(
        (
          await app.request(
            `${BASE}/api/photos/packs`,
            {
              method: "POST",
              headers: { ...bearer(sent), "content-type": "application/json" },
              body: JSON.stringify({ note: "blocked" }),
            },
            env,
          )
        ).status,
      ).toBe(401);
    }
  });

  it("returns 401 for missing, malformed, or wrong Bearer tokens", async () => {
    const env = envFor({ NOELLE_STUDIO_TOKEN: VALID_TOKEN });

    expect((await app.request(`${BASE}/api/home`, {}, env)).status).toBe(401);
    expect((await app.request(`${BASE}/api/home`, { headers: bearer(WRONG_TOKEN) }, env)).status).toBe(401);
    expect((await app.request(`${BASE}/api/home`, { headers: bearer(`${VALID_TOKEN}x`) }, env)).status).toBe(401);
    expect((await app.request(`${BASE}/api/home`, { headers: { authorization: `Basic ${VALID_TOKEN}` } }, env)).status).toBe(401);
    expect((await app.request(`${BASE}/api/home`, { headers: { authorization: "Bearer " } }, env)).status).toBe(401);
    expect((await app.request(`${BASE}/api/home`, { headers: { authorization: `Bearer ${VALID_TOKEN} extra` } }, env)).status).toBe(401);
  });

  it("blocks /api/auth/* routes from being called or mutated with NOELLE_STUDIO_TOKEN", async () => {
    const env = envFor({ OWNER_EMAIL: "", NOELLE_STUDIO_TOKEN: VALID_TOKEN });
    const inviteTok = "tok-bbbbbbbbbbbbbbbbbbbbbbbb";
    db.raw
      .prepare("INSERT INTO invites (token_hash, expires_at) VALUES (?, ?)")
      .run(createHash("sha256").update(`invite:${inviteTok}`).digest("hex"), new Date(Date.now() + 86_400_000).toISOString());

    const meRes = await app.request(`${BASE}/api/auth/me`, { headers: bearer(VALID_TOKEN) }, env);
    expect(meRes.status).toBe(403);

    const inviteRes = await app.request(
      `${BASE}/api/auth/invite`,
      {
        method: "POST",
        headers: { ...bearer(VALID_TOKEN), "content-type": "application/json" },
        body: JSON.stringify({ token: inviteTok, email: "attacker@example.com" }),
      },
      env,
    );
    expect(inviteRes.status).toBe(403);

    const reqRes = await app.request(
      `${BASE}/api/auth/request`,
      {
        method: "POST",
        headers: { ...bearer(VALID_TOKEN), "content-type": "application/json" },
        body: JSON.stringify({ email: "owner@studio.example" }),
      },
      env,
    );
    expect(reqRes.status).toBe(403);

    const verifyRes = await app.request(
      `${BASE}/api/auth/verify`,
      {
        method: "POST",
        headers: { ...bearer(VALID_TOKEN), "content-type": "application/json" },
        body: JSON.stringify({ email: "owner@studio.example", code: "123456" }),
      },
      env,
    );
    expect(verifyRes.status).toBe(403);

    const logoutRes = await app.request(`${BASE}/api/auth/logout`, { method: "POST", headers: bearer(VALID_TOKEN) }, env);
    expect(logoutRes.status).toBe(403);

    // No owner was claimed and no login codes were minted
    expect(db.raw.prepare("SELECT COUNT(*) AS n FROM login_codes").get()).toEqual({ n: 0 });
    const statusRes = await app.request(`${BASE}/api/auth/status`, {}, env);
    expect(statusRes.status).toBe(200);
    expect(await statusRes.json()).toMatchObject({ hasOwner: false });

    // Defense in depth: studioTokenFromRequest itself refuses /api/auth/* paths
    const probe = new Hono<{ Bindings: Env; Variables: Vars }>();
    probe.get("/api/auth/probe", (c) => c.json({ user: studioTokenFromRequest(c) }));
    const probeRes = await probe.request(`${BASE}/api/auth/probe`, { headers: bearer(VALID_TOKEN) }, env);
    expect(await probeRes.json()).toEqual({ user: null });
  });
});
