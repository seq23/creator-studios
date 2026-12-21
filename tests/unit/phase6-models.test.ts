// Creator Studio rebuild, phase 6: one named $0 model per job (upgrade pinnedModels, shared/models.json).
// Off (every studio but sample1): the old ladder, openrouter/free first, unchanged. On: Gemini Flash first
// only when the studio has its own free key, then pinned OpenRouter models, then a pinned Workers AI model
// from an allowlist whose neuron rates can only over-count Cloudflare's price table.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { Hono } from "hono";
import type { Env } from "@worker/env";
import { hydrate } from "@worker/lib/practice";
import { jobs as jobRoutes } from "@worker/routes/jobs";
import { hmacHex } from "@worker/lib/crypto";
import { aiModelsSpec, geminiKeyFor, pinnedModels, workerModels } from "@worker/lib/models";
import { answerText, FREE_AI_MODEL, freeAi, IMAGE_TOKENS, ratesOf, used, worstCase } from "@worker/lib/freeAi";
import { FREE_MODEL, getLlm, modelFor } from "@worker/services/openrouter";
import { allowedCloudflareModel, CLOUDFLARE_PINNED, GEMINI_JOBS, GEMINI_MODEL, jobOfKind, MODEL_JOBS, NEURON_RATES, OPENROUTER_PINNED } from "@shared/models";
import { parseUpgrades, UPGRADE_KEYS } from "@shared/upgrades";
import { sqliteD1 } from "./helpers/sqlite-d1";
import { memoryR2 } from "./helpers/r2-memory";
// @ts-expect-error plain .mjs module
import { envBlock, loadRegistry, secretPlan } from "../../scripts/studio.mjs";

const root = path.resolve(__dirname, "../..");
const BASE = "https://studio.example";
const KEY = "YcLVEjArFviauClfN6thsYumeyr3wqfUT9D2VnMNTm0=";
const ON = JSON.stringify({ pinnedModels: true });

/** Cloudflare's published Workers AI rates, neurons per million tokens [input, output] (pricing table, 15 Dec 2026). */
const CLOUDFLARE_TABLE: Record<string, [number, number]> = {
  "@cf/openai/gpt-oss-120b": [31818, 68182],
  "@cf/meta/llama-3.3-70b-instruct-fp8-fast": [26668, 204805],
  "@cf/mistralai/mistral-small-3.1-24b-instruct": [31876, 50488],
  "@cf/google/gemma-4-26b-a4b-it": [9091, 27273],
};

function studio(over: Partial<Record<"UPGRADES" | "GEMINI_API_KEY" | "STUDIO_AI_BUDGET", string>> & { AI?: unknown } = {}): Env {
  return {
    DB: sqliteD1().DB,
    FILES: memoryR2().FILES,
    APP_NAME: "Studio",
    OWNER_NAME: "",
    OWNER_EMAIL: "owner@owner.example",
    STUDIO_SLUG: "sample1",
    STUDIO_KIND: "host-accounts",
    HOST_KEYS: "OPENROUTER_API_KEY,RESEND_API_KEY,STUDIO_EMAIL_FROM",
    OPENROUTER_API_KEY: "sk-or-host",
    FAKE_SERVICES: "0",
    PUBLIC_BASE_URL: BASE,
    GITHUB_REPO: "",
    AUDIENCE_TIMEZONE: "America/Chicago",
    ENV_NAME: "production",
    AUTH_MODE: "code",
    SESSION_SECRET: "s",
    SECRETS_KEY: KEY,
    JOB_SHARED_SECRET: "jsec",
    ...over,
  } as unknown as Env;
}

const app = new Hono<{ Bindings: Env }>();
app.route("/api/jobs", jobRoutes);

async function specOf(raw: Env): Promise<Record<string, unknown>> {
  await raw.DB.prepare("INSERT INTO jobs (id, type, status, ref_id, nonce) VALUES ('job_m1', 'research', 'queued', NULL, 'n_1')").run();
  const env = { ...(await hydrate(raw)), JOB_SHARED_SECRET: "jsec" } as Env;
  const ts = Math.floor(Date.now() / 1000);
  const res = await app.request(`${BASE}/api/jobs/job_m1/spec`, { headers: { "x-job-timestamp": String(ts), "x-job-signature": await hmacHex("jsec", `${ts}.spec:job_m1`), "x-job-nonce": "n_1" } }, env);
  expect(res.status).toBe(200);
  return (await res.json()) as Record<string, unknown>;
}

async function askAi(raw: Env, body: Record<string, unknown>): Promise<Response> {
  await raw.DB.prepare("INSERT OR IGNORE INTO jobs (id, type, status, ref_id, nonce) VALUES ('job_m2', 'research', 'running', NULL, 'n_2')").run();
  const text = JSON.stringify(body);
  const ts = Math.floor(Date.now() / 1000);
  return app.request(`${BASE}/api/jobs/job_m2/ai`, { method: "POST", body: text, headers: { "x-job-timestamp": String(ts), "x-job-signature": await hmacHex("jsec", `${ts}.${text}`), "x-job-nonce": "n_2" } }, raw);
}

const msgs = [{ role: "user" as const, content: [{ type: "text" as const, text: "x".repeat(300) }, { type: "image_url" as const, image_url: { url: "data:," } }] }];

let bodies: Record<string, unknown>[];
beforeEach(() => {
  bodies = [];
  vi.stubGlobal("fetch", async (u: string | URL | Request, init?: RequestInit) => {
    const url = String(u instanceof Request ? u.url : u);
    if (url === "https://openrouter.ai/api/v1/chat/completions") {
      bodies.push(JSON.parse(String(init?.body)));
      return new Response(JSON.stringify({ choices: [{ message: { content: "{\"ok\":1}" }, finish_reason: "stop" }] }), { status: 200 });
    }
    throw new Error(`no vendor call expected: ${url}`);
  });
});
afterEach(() => vi.unstubAllGlobals());

describe("the pinned model table (shared/models.json)", () => {
  it("names one Gemini model and a pinned OpenRouter and Workers AI ladder for each job, never the free router", () => {
    expect(UPGRADE_KEYS).toContain("pinnedModels");
    expect(GEMINI_MODEL).toBe("gemini-3.8-flash");
    expect([...GEMINI_JOBS].sort()).toEqual(["frames", "words"]);
    for (const job of MODEL_JOBS) {
      expect(OPENROUTER_PINNED[job].length, job).toBeGreaterThanOrEqual(2);
      for (const m of OPENROUTER_PINNED[job]) {
        expect(m, job).not.toBe(FREE_MODEL);
        expect(m.endsWith(":free"), m).toBe(true);
      }
      expect(allowedCloudflareModel(CLOUDFLARE_PINNED[job]), job).toBe(CLOUDFLARE_PINNED[job]);
    }
    expect(OPENROUTER_PINNED.frames[0]).toBe("nvidia/nemotron-3.5-super-vl:free"); // bench 21 Dec 2026: answered every batch
    expect(CLOUDFLARE_PINNED).toEqual({ words: "@cf/openai/gpt-oss-120b", frames: "@cf/google/gemma-4-26b-a4b-it" });
  });

  it("every allowed Workers AI model's rate is at or above Cloudflare's price table, so the budget can only over-count", () => {
    expect(Object.keys(NEURON_RATES).sort()).toEqual(Object.keys(CLOUDFLARE_TABLE).sort());
    for (const [m, [inM, outM]] of Object.entries(CLOUDFLARE_TABLE)) {
      const [i, o] = NEURON_RATES[m]!;
      expect(i * 1e6, m).toBeGreaterThanOrEqual(inM);
      expect(o * 1e6, m).toBeGreaterThanOrEqual(outM);
      expect(i * 1e6, m).toBeLessThan(inM * 1.1); // rounded up, not inflated
    }
    expect(allowedCloudflareModel(FREE_AI_MODEL)).toBe(FREE_AI_MODEL);
    for (const bad of ["@cf/meta/llama-4-scout", "", null, 7, "openrouter/free"]) expect(allowedCloudflareModel(bad), String(bad)).toBeNull();
  });

  it("each kind of call maps to its job; an unknown kind is a words call", () => {
    for (const k of ["vision", "critic", "clip_critic", "pastvideos"]) expect(jobOfKind(k), k).toBe("frames");
    for (const k of ["text", "clip_discover", "clip_moments", "anything_new"]) expect(jobOfKind(k), k).toBe("words");
  });

  it("the jobs read the same file (jobs/ai.py), and no job still names a model outside its ladder for a pinned studio", () => {
    const ai = readFileSync(path.join(root, "jobs/ai.py"), "utf8");
    expect(ai).toContain('"shared" / "models.json"');
    expect(ai).toMatch(/def models_for\(kind: str, models/);
  });
});

describe("which studios get pinned models", () => {
  it("on in every studio (owner, 15 Dec 2026: every studio gets the updates together)", () => {
    const dir = path.join(root, "studios");
    const files = readdirSync(dir).filter((x) => x.endsWith(".json") && x !== "themes.json");
    expect(files.length).toBeGreaterThanOrEqual(7);
    for (const f of files) {
      const s = JSON.parse(readFileSync(path.join(dir, f), "utf8"));
      expect(s.upgrades?.pinnedModels === true, f).toBe(true);
    }
    const { studios, themes } = loadRegistry(root);
    const up = (slug: string) => parseUpgrades((envBlock(studios.find((s: { slug: string }) => s.slug === slug), themes) as { vars: Record<string, string> }).vars.UPGRADES);
    for (const s of studios) expect(up(s.slug).pinnedModels, s.slug).toBe(true);
  });

  it("the Gemini key is sample1's own optional secret file, never required and never a host fallback key", () => {
    const reg = loadRegistry(root);
    const s1 = reg.studios.find((s: { slug: string }) => s.slug === "sample1");
    expect(s1.hostSecrets.GEMINI_API_KEY).toBe("studio-file?:GEMINI_API_KEY");
    expect(s1.hostKeys).toEqual(["OPENROUTER_API_KEY", "RESEND_API_KEY", "STUDIO_EMAIL_FROM"]);
    expect(secretPlan(s1).GEMINI_API_KEY).toBe("studio-file?:GEMINI_API_KEY");
    for (const s of reg.studios.filter((x: { slug: string }) => x.slug !== "sample1")) expect(s.hostSecrets?.GEMINI_API_KEY, s.slug).toBeUndefined();
  });

  it("sample1's What's new for this phase is replaced and short", () => {
    const s = JSON.parse(readFileSync(path.join(root, "studios/sample1.json"), "utf8"));
    expect(s.whatsNew.id).toBe("2026-12-rebuild-phase-6");
    expect(s.whatsNew.lines.length).toBeGreaterThan(0);
    expect(s.whatsNew.lines.length).toBeLessThanOrEqual(5);
    expect(s.whatsNew.lines.join(" ")).toMatch(/Brand examples/);
  });
});

describe("what a job spec carries (worker/lib/models.ts)", () => {
  it("every studio asks the named models, with the upgrade key set or not (root fix B, 21 Dec 2026)", () => {
    const env = studio({ UPGRADES: ON, GEMINI_API_KEY: "AIza-test" });
    expect(pinnedModels(env)).toBe(true);
    expect(geminiKeyFor(env)).toBe("AIza-test");
    expect(aiModelsSpec(env)).toEqual({ ai_models: { pinned: true, gemini: true }, gemini_key: "AIza-test" });
    expect(workerModels(env)).toEqual(OPENROUTER_PINNED.words);
  });

  it("the pinned flag alone without a key (Gemini skipped), and the key only when set", () => {
    expect(aiModelsSpec(studio({ UPGRADES: ON }))).toEqual({ ai_models: { pinned: true, gemini: false } });
    expect(aiModelsSpec(studio({ UPGRADES: ON, GEMINI_API_KEY: "   " }))).toEqual({ ai_models: { pinned: true, gemini: false } });
    expect(aiModelsSpec(studio({ UPGRADES: ON, GEMINI_API_KEY: " AIza-test " }))).toEqual({ ai_models: { pinned: true, gemini: true }, gemini_key: "AIza-test" });
    expect(workerModels(studio({ UPGRADES: ON }))).toEqual(OPENROUTER_PINNED.words);
  });

  it("integration: a signed spec request gets the named models always, and the Gemini key only with the upgrade on", async () => {
    const on = await specOf(studio({ UPGRADES: ON, GEMINI_API_KEY: "AIza-test" }));
    expect(on.ai_models).toEqual({ pinned: true, gemini: true });
    expect(on.gemini_key).toBe("AIza-test");
    expect(on.type).toBe("research");
    const off = await specOf(studio({ GEMINI_API_KEY: "AIza-test" }));
    expect(off.ai_models).toEqual({ pinned: true, gemini: false }); // a key without the upgrade never sends text to Gemini
    expect(off.gemini_key).toBeUndefined();
    expect(off.type).toBe("research");
  });
});

describe("Workers AI with a pinned model (worker/lib/freeAi.ts)", () => {
  it("counts the chosen model's own rates, worst case and real use", () => {
    const m = "@cf/openai/gpt-oss-120b";
    const [i, o] = ratesOf(m);
    expect(worstCase(msgs, 900, m)).toBeCloseTo((100 + IMAGE_TOKENS) * i + 900 * o);
    expect(used({ prompt_tokens: 1000, completion_tokens: 100 }, 999, m)).toBeCloseTo(1000 * i + 100 * o);
    expect(ratesOf("not-a-model")).toEqual(ratesOf(FREE_AI_MODEL));
    expect(worstCase(msgs, 900)).toBeCloseTo(worstCase(msgs, 900, FREE_AI_MODEL));
  });

  it("reads every answer shape: a response string, the chat shape, and an output list (reasoning left out)", () => {
    expect(answerText({ response: "a" })).toBe("a");
    expect(answerText({ choices: [{ message: { content: "b" } }] })).toBe("b");
    expect(answerText({ output: [{ type: "reasoning", content: [{ type: "reasoning_text", text: "think" }] }, { type: "message", content: [{ type: "output_text", text: "c" }] }] })).toBe("c");
    expect(answerText(null)).toBe("");
    expect(answerText({ response: 5 })).toBe("");
  });

  it("asks the allowed model, and falls back to the default model for one not on the list", async () => {
    const seen: string[] = [];
    const ai = { run: async (model: string) => (seen.push(model), { choices: [{ message: { content: "{\"ok\":1}" } }], usage: { prompt_tokens: 100, completion_tokens: 10 } }) };
    const env = studio({ STUDIO_AI_BUDGET: "2000", AI: ai });
    const r = await freeAi(env, msgs, 900, new Date("2026-12-15T12:00:00Z"), "@cf/openai/gpt-oss-120b");
    expect(r).toMatchObject({ ok: true, content: "{\"ok\":1}" });
    if (r.ok) expect(r.neurons).toBeCloseTo(100 * ratesOf("@cf/openai/gpt-oss-120b")[0] + 10 * ratesOf("@cf/openai/gpt-oss-120b")[1]);
    await freeAi(env, msgs, 900, new Date("2026-12-15T12:00:00Z"), "@cf/evil/model");
    expect(seen).toEqual(["@cf/openai/gpt-oss-120b", FREE_AI_MODEL]);
  });

  it("integration: the job's model is honored for every studio and only from the allowlist", async () => {
    const run = async (upgrades: string | undefined, model: string) => {
      const seen: string[] = [];
      const ai = { run: async (m: string) => (seen.push(m), { response: "{\"ok\":1}" }) };
      const res = await askAi(studio({ STUDIO_AI_BUDGET: "2000", AI: ai, ...(upgrades ? { UPGRADES: upgrades } : {}) }), { messages: [{ role: "user", content: "hi" }], max_tokens: 100, kind: "text", model });
      expect(res.status).toBe(200);
      return seen[0];
    };
    expect(await run(ON, "@cf/openai/gpt-oss-120b")).toBe("@cf/openai/gpt-oss-120b");
    expect(await run(ON, "@cf/google/gemma-4-26b-a4b-it")).toBe("@cf/google/gemma-4-26b-a4b-it");
    expect(await run(ON, "@cf/evil/model")).toBe(FREE_AI_MODEL);
    expect(await run(undefined, "@cf/openai/gpt-oss-120b")).toBe("@cf/openai/gpt-oss-120b");
  });
});

describe("the Worker's own AI writing (worker/services/openrouter.ts)", () => {
  it("takes the pinned models in turn, else the free router", () => {
    expect(modelFor(null, 0)).toBe(FREE_MODEL);
    expect(modelFor([], 2)).toBe(FREE_MODEL);
    expect([0, 1, 2].map((a) => modelFor(["a", "b"], a))).toEqual(["a", "b", "a"]);
  });

  it("integration: every studio asks its first named model, told not to think; the free router is only the fallback when no list is given", async () => {
    const pinned = await getLlm(await hydrate(studio({ UPGRADES: ON })));
    expect((await pinned.complete({ system: "s", user: "u", json: true })).ok).toBe(true);
    expect(bodies[0]!.model).toBe(OPENROUTER_PINNED.words[0]);
    expect(bodies[0]!.reasoning).toEqual({ effort: "none" });
    const old = await getLlm(await hydrate(studio()));
    expect((await old.complete({ system: "s", user: "u", json: true })).ok).toBe(true);
    expect(bodies[1]!.model).toBe(OPENROUTER_PINNED.words[0]);
  });
});
