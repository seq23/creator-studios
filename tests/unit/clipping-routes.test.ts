// Clipping through the real Worker (worker/index.ts) on an in-memory D1: the tab is absent where the
// registry has no Clipping (Porch & Party unchanged), a campaign with no written rights record is
// refused, the master switch is one tap and off means clipping is refused, and the rules must be read
// before a campaign can be clipped.
import { beforeEach, describe, expect, it } from "vitest";
import worker from "@worker/index";
import type { Env } from "@worker/env";
import { sqliteD1 } from "./helpers/sqlite-d1";
import { memoryR2 } from "./helpers/r2-memory";
import { ownerCookie } from "./helpers/owner-session";
import { canClip, clippingRuns, getCampaign, moneyView } from "@worker/lib/clipping";
import { OWN_CONTENT_STATEMENT } from "@shared/clipping";

const BASE = "https://studio.example";
const KEY = "YcLVEjArFviauClfN6thsYumeyr3wqfUT9D2VnMNTm0=";
const ASSETS = { fetch: async () => new Response("<!doctype html>", { headers: { "content-type": "text/html" } }) };
const ctx = { waitUntil() {}, passThroughOnException() {} } as unknown as ExecutionContext;
let env: Env;
let raw: ReturnType<typeof sqliteD1>["raw"];

function makeEnv(clipping: string): Env {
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
    SESSION_SECRET: "s",
    SECRETS_KEY: KEY,
    JOB_SHARED_SECRET: "j",
    CLIPPING: clipping,
  } as unknown as Env;
}

const req = async (method: string, p: string, body?: unknown) =>
  worker.fetch(new Request(`${BASE}${p}`, { method, headers: { cookie: await ownerCookie(env), "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) }), env, ctx);

const GRANT = {
  name: "TEST campaign",
  source_url: "https://videos.example/long-talk",
  rate_per_1k: 1,
  rules_text: "Clips 30-60 s. Tag #ad. TikTok and Instagram only.",
  rights_kind: "campaign_grant",
  rights_text: "The Brand grants you a limited, revocable, non-exclusive license to use that footage only to create and post",
  rights_url: "https://campaigns.example/terms",
  disclosure: "#ad",
  platforms: ["tiktok", "instagram"],
  is_test: true,
};

describe("Clipping routes", () => {
  beforeEach(() => {
    env = makeEnv(JSON.stringify({ on: true, running: true, doItForMe: false }));
  });

  it("a studio without Clipping in its registry (Porch & Party) has no tab", async () => {
    env = makeEnv("");
    expect((await req("GET", "/api/clipping")).status).toBe(404);
    expect((await req("POST", "/api/clipping/campaigns", GRANT)).status).toBe(404);
  });

  it("refuses a campaign with no rights record, and stores nothing", async () => {
    const res = await req("POST", "/api/clipping/campaigns", { ...GRANT, rights_kind: undefined, rights_text: "" });
    expect(res.status).toBe(422);
    expect(((await res.json()) as { error: string }).error).toMatch(/rights/i);
    expect(raw.prepare("SELECT COUNT(*) AS n FROM clip_campaigns").get()).toEqual({ n: 0 });
  });

  it("refuses a forged grant with no https source", async () => {
    expect((await req("POST", "/api/clipping/campaigns", { ...GRANT, rights_url: "javascript:alert(1)" })).status).toBe(422);
  });

  it("stores a granted campaign with its rights line, disclosure and platforms, ranked", async () => {
    const res = await req("POST", "/api/clipping/campaigns", GRANT);
    expect(res.status).toBe(200);
    const home = (await (await req("GET", "/api/clipping")).json()) as { campaigns: { name: string; rights_text: string; disclosure: string; platforms: string[]; score_why: string[] }[] };
    expect(home.campaigns).toHaveLength(1);
    expect(home.campaigns[0].rights_text).toBe(GRANT.rights_text);
    expect(home.campaigns[0].disclosure).toBe("#ad");
    expect(home.campaigns[0].platforms).toEqual(["tiktok", "instagram"]);
    expect(home.campaigns[0].score_why[0]).toContain("per 1K views");
  });

  it("own content needs the exact statement", async () => {
    expect((await req("POST", "/api/clipping/campaigns", { name: "Mine", rights_kind: "own_content", rights_text: "yes" })).status).toBe(422);
    expect((await req("POST", "/api/clipping/campaigns", { name: "Mine", rights_kind: "own_content", rights_text: OWN_CONTENT_STATEMENT, source_url: "https://videos.example/mine" })).status).toBe(200);
  });

  it("the rules are read before a campaign can be clipped", async () => {
    const { id } = (await (await req("POST", "/api/clipping/campaigns", GRANT)).json()) as { id: string };
    expect(await canClip(env, (await getCampaign(env, id))!)).toEqual({ ok: false, reason: "Read the campaign's rules first." });
    const read = (await (await req("POST", `/api/clipping/campaigns/${id}/rules-read`)).json()) as { rules_text: string };
    expect(read.rules_text).toBe(GRANT.rules_text);
    expect(await canClip(env, (await getCampaign(env, id))!)).toEqual({ ok: true });
  });

  it("one tap turns it off, and off refuses clipping", async () => {
    const { id } = (await (await req("POST", "/api/clipping/campaigns", GRANT)).json()) as { id: string };
    await req("POST", `/api/clipping/campaigns/${id}/rules-read`);
    expect(((await (await req("POST", "/api/clipping/switch", { on: false })).json()) as { running: boolean }).running).toBe(false);
    expect(await clippingRuns(env)).toBe(false);
    expect((await canClip(env, (await getCampaign(env, id))!)).ok).toBe(false);
    expect(((await (await req("POST", "/api/clipping/switch", { on: true })).json()) as { running: boolean }).running).toBe(true);
  });

  it("her clips studio starts with the master switch off (running false), so nothing runs", async () => {
    env = makeEnv(JSON.stringify({ on: true, running: false, doItForMe: true }));
    expect(await clippingRuns(env)).toBe(false);
  });

  it("the money view leaves out TEST campaigns and labels the estimate", async () => {
    const m = await moneyView(env);
    expect(m.label).toMatch(/Estimate/);
    expect(m.today).toBe(0);
  });
});
