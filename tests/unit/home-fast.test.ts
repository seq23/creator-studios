// The sample studio's Home was blank for about 6.5 s (ported from the studio copy, 22 Dec 2026): the route asked the database about thirty
// things one after another. Now they go out together, and while Home loads the page already shows its own words.
import { describe, expect, it, vi } from "vitest";
import { createElement } from "react";
import { renderToString } from "react-dom/server";
import { MemoryRouter } from "react-router-dom";
import { Hono } from "hono";
import type { Env, Vars } from "@worker/env";
import { fakeServices } from "@worker/env";
import { home, getSetUp } from "@worker/routes/home";
import { sqliteD1 } from "./helpers/sqlite-d1";
import { memoryR2 } from "./helpers/r2-memory";
import { ownerCookie } from "./helpers/owner-session";

vi.mock("../../app/state", () => ({ useApp: () => ({ me: { role: "owner", ownerName: "Nova", email: "o@example.com" } }) }));

const app = new Hono<{ Bindings: Env; Variables: Vars }>();
app.use("*", async (c, next) => {
  c.set("fake", fakeServices(c.env));
  c.set("user", { id: "usr_owner", email: "owner@example.com", role: "owner" } as Vars["user"]);
  await next();
});
app.route("/api/home", home);

/** A database where every question takes 25 ms, counting how many are being asked at the same moment. */
function slowDb() {
  const real = sqliteD1();
  let inFlight = 0;
  let peak = 0;
  let calls = 0;
  const slow = async <T>(run: () => Promise<T>) => {
    inFlight++;
    calls++;
    peak = Math.max(peak, inFlight);
    await new Promise((r) => setTimeout(r, 25));
    try {
      return await run();
    } finally {
      inFlight--;
    }
  };
  const wrap = (stmt: any): any =>
    new Proxy(stmt, {
      get(t, k) {
        if (k === "bind") return (...a: unknown[]) => wrap(t.bind(...a));
        if (k === "first" || k === "all" || k === "run" || k === "raw") return (...a: unknown[]) => slow(() => t[k](...a));
        return t[k];
      },
    });
  const DB = new Proxy(real.DB as any, { get: (t, k) => (k === "prepare" ? (sql: string) => wrap(t.prepare(sql)) : t[k]) });
  return { DB: DB as D1Database, peak: () => peak, calls: () => calls };
}

describe("Home is fast", () => {
  it("the real route asks the database its questions together, not one after another", async () => {
    const d = slowDb();
    const env = { DB: d.DB, FILES: memoryR2().FILES, OWNER_EMAIL: "owner@example.com", SESSION_SECRET: "s", SECRETS_KEY: "YcLVEjArFviauClfN6thsYumeyr3wqfUT9D2VnMNTm0=", APP_NAME: "Sample Studio", FAKE_SERVICES: "1" } as unknown as Env;
    const t0 = Date.now();
    const res = await app.request("http://w.example/api/home", { headers: { cookie: await ownerCookie(env) } }, env);
    const ms = Date.now() - t0;
    expect(res.status).toBe(200);
    const body = (await res.json()) as { thisWeek: unknown; voice: { line: string } };
    expect(body.thisWeek).toBeTruthy();
    expect(body.voice.line.length).toBeGreaterThan(0);
    // One after another it would take calls x 25 ms; together it is a few rounds (a wide margin, so a slow machine passes).
    expect(d.calls()).toBeGreaterThan(20);
    expect(d.peak()).toBeGreaterThan(20); // one after another the route peaked at 13 (its helpers ask a few together); asked together, 33
    expect(ms).toBeLessThan(d.calls() * 25 * 0.5);
  });

  it("the Get set up checks ask their three questions together and still answer from the rows", async () => {
    const d = slowDb();
    const env = { DB: d.DB } as unknown as Env;
    const steps = await getSetUp(env, false);
    expect(d.calls()).toBe(3);
    expect(d.peak()).toBe(3);
    expect(steps?.map((x) => x.done)).toEqual([false, false, false]);
  });

  it("a read that fails fails Home honestly: an error answer, never a 200 with a zero in its place", async () => {
    const real = sqliteD1();
    const boom = (stmt: any): any =>
      new Proxy(stmt, {
        get(t, k) {
          if (k === "bind") return (...a: unknown[]) => boom(t.bind(...a));
          if (k === "first" || k === "all") return () => Promise.reject(new Error("D1 unavailable"));
          return t[k];
        },
      });
    // Only the dumps count fails; every other question answers normally.
    const DB = new Proxy(real.DB as any, { get: (t, k) => (k === "prepare" ? (sql: string) => (/COUNT\(\*\) AS n FROM dumps WHERE status IN/.test(sql) ? boom(t.prepare(sql)) : t.prepare(sql)) : t[k]) });
    const env = { DB: DB as D1Database, FILES: memoryR2().FILES, OWNER_EMAIL: "owner@example.com", SESSION_SECRET: "s", SECRETS_KEY: "YcLVEjArFviauClfN6thsYumeyr3wqfUT9D2VnMNTm0=", APP_NAME: "Sample Studio", FAKE_SERVICES: "1" } as unknown as Env;
    const res = await app.request("http://w.example/api/home", { headers: { cookie: await ownerCookie(env) } }, env);
    expect(res.status).toBe(500);
    expect(await res.text()).not.toContain("dumpsCutting");
  });

  it("while Home loads (or its data is missing) the page shows its own words, never a blank", async () => {
    // @ts-expect-error the app's .tsx is typechecked by tsconfig.json (DOM + JSX), not this worker-typed test config
    const { Home } = await import("../../app/pages/Home");
    const html = renderToString(createElement(MemoryRouter, null, createElement(Home)));
    expect(html).toContain("Hi Nova");
    expect(html).toContain("Checking what needs you");
    expect(html).toContain("This week");
    expect(html).toContain("Your voice overs");
    expect(html).not.toMatch(/\d+ posted/); // no number we do not have yet
  });
});
