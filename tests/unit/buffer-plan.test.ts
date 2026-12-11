// The cap follows the studio's Buffer plan (owner, 11 Dec 2026: "others should be able to do more than
// 10 if they pay for buffer so its silly to limit them"). Runs the real hourly lane against the real
// Buffer client over a stubbed network: what Buffer says the plan allows is what Settings, the
// Settings save and the planner use; a plan Buffer will not give is the free plan's limit, logged.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { bufferSync } from "@worker/crons/buffer-sync";
import { saveConnection } from "@worker/lib/connections";
import { readSettings, settings } from "@worker/routes/settings";
import { planCap } from "@shared/bufferPlan";
import type { Env } from "@worker/env";
import { sqliteD1 } from "./helpers/sqlite-d1";
import { ownerCookie } from "./helpers/owner-session";

let env: Env;
let limits: "paid" | "free" | "error" | "missing";

function graphql(q: string): { data?: unknown; errors?: unknown[] } {
  if (q.includes("limits")) {
    if (limits === "error") return { errors: [{ message: "Internal error" }] };
    const lim = limits === "missing" ? null : { scheduledPosts: limits === "paid" ? 2000 : 10 };
    return { data: { account: { organizations: [{ id: "org1", limits: lim }] }, channels: [{ service: "tiktok", weeklyPostingLimit: null }, { service: "instagram", weeklyPostingLimit: limits === "paid" ? { limit: 150 } : null }] } };
  }
  if (q.includes("account")) return { data: { account: { id: "acc", organizations: [{ id: "org1", name: "Mine" }] } } };
  if (q.includes("channels(")) {
    return {
      data: {
        channels: [
          { id: "ch_tt", name: "tt", service: "tiktok", displayName: "tt", isDisconnected: false, isQueuePaused: false },
          { id: "ch_ig", name: "ig", service: "instagram", displayName: "ig", isDisconnected: false, isQueuePaused: false },
        ],
      },
    };
  }
  if (q.includes("posts(")) return { data: { posts: { edges: [] } } };
  throw new Error(`unexpected query ${q.slice(0, 40)}`);
}

beforeEach(async () => {
  env = { DB: sqliteD1().DB, FAKE_SERVICES: "0", SECRETS_KEY: "YcLVEjArFviauClfN6thsYumeyr3wqfUT9D2VnMNTm0=", RESEND_API_KEY: "re_test", GITHUB_DISPATCH_TOKEN: "x", OWNER_EMAIL: "owner@example.com", PUBLIC_BASE_URL: "https://e.test", APP_NAME: "Sample Studio", SESSION_SECRET: "test-session-secret-0123456789abcdef", AUDIENCE_TIMEZONE: "America/Chicago" } as unknown as Env;
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init?: RequestInit) => {
      if (String(url).startsWith("https://api.buffer.com")) return new Response(JSON.stringify(graphql((JSON.parse(String(init?.body)) as { query: string }).query)), { status: 200 });
      return new Response(JSON.stringify({ id: "em" }), { status: 200 });
    }),
  );
  await saveConnection(env, "buffer", "a-real-looking-key-0000", "ok", {});
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const logged = () => {
  const lines: string[] = [];
  vi.spyOn(console, "log").mockImplementation((l: string) => void lines.push(String(l)));
  vi.spyOn(console, "warn").mockImplementation((l: string) => void lines.push(String(l)));
  return lines;
};

describe("the cap follows the studio's Buffer plan (real client, real lane)", () => {
  it("a paid plan read from Buffer is the ceiling Settings shows and the save allows, past the free plan's", async () => {
    limits = "paid";
    logged();
    await bufferSync(env, { force: true });
    const s = await readSettings(env);
    expect(s.buffer_plan.fromBuffer).toBe(true);
    expect(planCap(s.buffer_plan, "tiktok")).toBe(2000);
    expect(planCap(s.buffer_plan, "instagram")).toBe(150); // Buffer's own weekly limit on the channel, lower, wins
    // The real Settings route, as the owner: 40 TikTok posts a week is allowed on this plan; past the plan is refused.
    expect((await save({ tiktok: 40, instagram: 7, youtube: 5 })).status).toBe(200);
    expect((await readSettings(env)).weekly_caps.tiktok).toBe(40);
    expect((await save({ tiktok: 2001, instagram: 7, youtube: 5 })).status).toBe(422);
  });

  it("on the free plan (as Buffer reports it) the save refuses an 11th TikTok post a week", async () => {
    limits = "free";
    logged();
    await bufferSync(env, { force: true });
    expect((await save({ tiktok: 11, instagram: 7, youtube: 5 })).status).toBe(422);
    expect((await save({ tiktok: 10, instagram: 7, youtube: 5 })).status).toBe(200);
  });

  for (const how of ["error", "missing"] as const) {
    it(`a plan Buffer will not give (${how}) is Buffer's free-plan limit, logged, and posting still works`, async () => {
      limits = how;
      const lines = logged();
      await bufferSync(env, { force: true });
      const s = await readSettings(env);
      expect(s.buffer_plan.fromBuffer).toBe(false);
      expect(planCap(s.buffer_plan, "tiktok")).toBe(10);
      expect(lines.some((l) => l.includes("buffer_plan_fallback"))).toBe(true);
      const row = await env.DB.prepare("SELECT status FROM connections WHERE service = 'buffer'").first<{ status: string }>();
      expect(row?.status).toBe("ok"); // a plan read failing never fails the key
    });
  }

  it("a blip after a paid plan was read keeps the paid plan (never drops her to 10)", async () => {
    limits = "paid";
    logged();
    await bufferSync(env, { force: true });
    // a day later the plan read fails
    const meta = await env.DB.prepare("SELECT meta FROM connections WHERE service = 'buffer'").first<{ meta: string }>();
    const m = JSON.parse(meta!.meta) as { plan: { read_at: string } };
    m.plan.read_at = "2000-01-01T00:00:00.000Z";
    await env.DB.prepare("UPDATE connections SET meta = ? WHERE service = 'buffer'").bind(JSON.stringify(m)).run();
    limits = "error";
    await bufferSync(env, { force: true });
    expect(planCap((await readSettings(env)).buffer_plan, "tiktok")).toBe(2000);
  });
});

async function save(weekly_caps: Record<string, number>): Promise<Response> {
  return settings.request("/", { method: "PATCH", body: JSON.stringify({ weekly_caps }), headers: { "content-type": "application/json", cookie: await ownerCookie(env) } }, env);
}
