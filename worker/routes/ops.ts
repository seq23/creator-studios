// The host developer's signed operations (23 Oct 2026): what an agent working for the host needs to
// do on a live studio without a browser login. Each call is signed like a job call, with the
// studio's own JOB_SHARED_SECRET (a 0600 file on the host's Mac, a GitHub secret for the jobs),
// over "ops:<body>" so a job signature can never be replayed here, and is valid for 10 minutes.
// Two actions:
//   start-over  the studio's own Start over (optionally with a "Change" pick first): its New clips
//               go, approved/posted/rejected clips and her uploads stay, the same code path as the button.
//               `node scripts/studio.mjs start-over <slug> <dumpId> [--service=…] [--shape=…]`
//   finish-cut  a dump whose latest cut SAVED its clips but was then marked failed (a callback that
//               timed out after the save): back to ready with nothing deleted, and the cut's own
//               follow-on (light, "Clips ready" email, editors, voice overs) run (worker/jobs/cut.ts
//               cutFollowOn). Refuses a dump whose clips were not saved by its latest cut.
//               `node scripts/studio.mjs finish-cut <slug> <dumpId>`
//   niche       the niche research now when it is due (no playbook yet, or the Brand Profile changed):
//               the same rule as the daily lane (worker/lib/niche.ts monthlyNicheRefresh).
//               `node scripts/studio.mjs niche <slug>`
//   rewrite-words  a cut dump's New clips get their words written again, now, in her voice, with no new
//               cut (no second "Clips ready" email); a clip whose old hook was in its picture is
//               re-rendered in the same look (worker/lib/rewriteWords.ts). Optional clip numbers.
//               `node scripts/studio.mjs rewrite-words <slug> <dumpId> [--numbers=78,79] [--rerender] [--rerender-only]`
//   words       the hourly words pass now (clips waiting for their words; each tried once an hour).
//               `node scripts/studio.mjs words <slug>`
//   engine-file one finished file from the content engine (engine/) into storage under engine/<key>/,
//               signed over "ops:file:<path>:<sha-256 of the bytes>".
//   engine-src-file  (PUT/GET) one source picture or plan for a render on GitHub, under engine-src/<plan>/
//   engine-pack one reviewed engine piece queued as a ready photo pack with its own posts
//               (worker/lib/photoPosts.ts importEnginePack). Both: `node scripts/studio.mjs engine-queue <slug> <plan>`
//   engine-release her OK for named held pieces (releaseEnginePacks): `node scripts/studio.mjs engine-release <slug> <plan>`
import { Hono, type Context } from "hono";
import type { Env, Vars } from "../env";
import { verifyJobMessage } from "../lib/crypto";
import { fail } from "../lib/http";
import { parseJson, recordEvent } from "../lib/db";
import { cutFollowOn, FOLLOW_ON_BUILT_IN, savedByThisJob } from "../jobs/cut";
import { log } from "../lib/log";
import { cleanOverride, type PlanOverride } from "@shared/looksLike";
import { servicesOf } from "@shared/services";
import { startOver } from "./dumps";
import { PROFILE_IN_USE } from "../lib/profileInUse";
import { monthlyNicheRefresh } from "../lib/niche";
import { rewriteDumpWords } from "../lib/rewriteWords";
import { OPS_WORDS_BUDGET_MS, wordsPass } from "../lib/wordsPass";
import { ENGINE_PREFIX, importEnginePack, releaseEnginePacks, type EnginePackInput } from "../lib/photoPosts";

export const ops = new Hono<{ Bindings: Env; Variables: Vars }>();

export const OPS_ACTOR = "host developer (signed)";

type OpsContext = Context<{ Bindings: Env; Variables: Vars }>;

/** The signed body, or null after answering 401. */
async function signedBody(c: OpsContext): Promise<string | null> {
  const text = await c.req.text();
  const ok = c.env.JOB_SHARED_SECRET ? await verifyJobMessage(c.env.JOB_SHARED_SECRET, `ops:${text}`, c.req.header("x-ops-timestamp") ?? null, c.req.header("x-ops-signature") ?? null) : false;
  if (!ok) {
    log.warn("ops.refused", {});
    return null;
  }
  return text;
}

ops.post("/start-over", async (c) => {
  const text = await signedBody(c);
  if (text === null) return fail(c, 401, "Bad signature.");
  const body = parseJson<{ dump_id?: string; service?: string; shape?: string }>(text, {});
  const id = String(body.dump_id ?? "");
  if (!id) return fail(c, 400, "Which dump?");
  if (body.service || body.shape) {
    const profile = await c.env.DB.prepare(`SELECT sections FROM brand_profile ${PROFILE_IN_USE}`).first<{ sections: string }>();
    const pick = cleanOverride({ service: body.service, shape: body.shape }, servicesOf(profile ? parseJson<Record<string, string>>(profile.sections, {}) : null));
    if ((body.service && !pick.service) || (body.shape && !pick.shape)) return fail(c, 400, "That service or shape is not one this studio knows.");
    const now = await c.env.DB.prepare("SELECT plan_override FROM dumps WHERE id = ?").bind(id).first<{ plan_override: string | null }>();
    await c.env.DB.prepare("UPDATE dumps SET plan_override = ? WHERE id = ?").bind(JSON.stringify({ ...parseJson<PlanOverride>(now?.plan_override ?? null, {}), ...pick }), id).run();
  }
  c.set("user", { id: "ops", email: OPS_ACTOR, role: "owner" } as Vars["user"]);
  return startOver(c, id, "", "dump.start_over");
});

ops.post("/niche", async (c) => {
  const text = await signedBody(c);
  if (text === null) return fail(c, 401, "Bad signature.");
  const r = await monthlyNicheRefresh(c.env);
  await recordEvent(c.env.DB, "niche.ops_refresh", null, { dispatched: r.dispatched }, OPS_ACTOR);
  return c.json({ ok: true, ...r });
});

ops.post("/rewrite-words", async (c) => {
  const text = await signedBody(c);
  if (text === null) return fail(c, 401, "Bad signature.");
  const body = parseJson<{ dump_id?: string; numbers?: unknown; rerender?: boolean; rerender_only?: boolean }>(text, {});
  const id = String(body.dump_id ?? "");
  if (!id) return fail(c, 400, "Which dump?");
  const numbers = Array.isArray(body.numbers) ? body.numbers.map(Number).filter((n) => Number.isInteger(n) && n > 0) : null;
  const r = await rewriteDumpWords(c.env, id, numbers && numbers.length ? numbers : null, body.rerender === true || body.rerender_only === true, body.rerender_only === true);
  if (!r) return fail(c, 409, "That dump is not cut yet (or is gone).");
  await recordEvent(c.env.DB, "dump.rewrite_words", id, { ...r }, OPS_ACTOR);
  log.info("ops.rewrite_words", { ...r });
  return c.json({ ok: true, ...r });
});

ops.post("/words", async (c) => {
  const text = await signedBody(c);
  if (text === null) return fail(c, 401, "Bad signature.");
  const r = await wordsPass(c.env, new Date(), { deadline: Date.now() + OPS_WORDS_BUDGET_MS });
  await recordEvent(c.env.DB, "words.ops_run", null, { ...r }, OPS_ACTOR);
  return c.json({ ok: true, ...r });
});

ops.post("/finish-cut", async (c) => {
  const text = await signedBody(c);
  if (text === null) return fail(c, 401, "Bad signature.");
  const id = String(parseJson<{ dump_id?: string }>(text, {}).dump_id ?? "");
  if (!id) return fail(c, 400, "Which dump?");
  const job = await c.env.DB.prepare("SELECT id FROM jobs WHERE type = 'cut' AND ref_id = ? ORDER BY created_at DESC LIMIT 1").bind(id).first<{ id: string }>();
  const dump = await c.env.DB.prepare("SELECT status, follow_on_pending FROM dumps WHERE id = ?").bind(id).first<{ status: string; follow_on_pending: number }>();
  if (!dump || !job) return fail(c, 404, "No such dump, or it was never cut.");
  if (dump.status !== "failed" && dump.status !== "ready") return fail(c, 409, "This dump is not finished cutting.");
  if (dump.status === "failed") {
    // Exactly the state a saved cut leaves (the dump's own columns were written in the same batch as
    // its clips); checked through the same test onFailure uses, with the status set back first.
    await c.env.DB.prepare("UPDATE dumps SET status = 'ready' WHERE id = ? AND status = 'failed'").bind(id).run();
    if (!(await savedByThisJob(c.env, job.id, id))) {
      await c.env.DB.prepare("UPDATE dumps SET status = 'failed' WHERE id = ? AND status = 'ready'").bind(id).run();
      return fail(c, 409, "Its latest cut did not save its clips: use start-over.");
    }
    await c.env.DB.prepare("UPDATE dumps SET error_summary = NULL, follow_on_pending = CASE WHEN follow_on_pending = 0 THEN ? ELSE follow_on_pending END WHERE id = ?").bind(FOLLOW_ON_BUILT_IN, id).run();
  }
  await recordEvent(c.env.DB, "dump.finish_cut", id, { was: dump.status }, OPS_ACTOR);
  const n = await c.env.DB.prepare("SELECT COUNT(*) AS n, SUM(CASE WHEN hidden = 0 AND style_of IS NULL THEN 1 ELSE 0 END) AS visible FROM clips WHERE dump_id = ? AND status = 'draft'").bind(id).first<{ n: number; visible: number | null }>();
  log.info("ops.finish_cut", { was: dump.status, clips: Number(n?.n ?? 0) });
  const work = () => cutFollowOn(c.env, id, { reclaim: true }).then(() => undefined);
  try {
    c.executionCtx.waitUntil(work().catch(() => log.warn("ops.finish_cut.follow_on_failed", {})));
  } catch {
    await work(); // no execution context (unit tests)
  }
  return c.json({ ok: true, was: dump.status, clips: Number(n?.n ?? 0), visible: Number(n?.visible ?? 0) });
});

/** The engine's finished files: video (MP4), cover and slides (JPEG), 60 MB at most each. */
const ENGINE_FILE = /^engine\/[a-z0-9][a-z0-9-]{2,63}\/[a-z0-9][a-z0-9.-]{0,60}\.(mp4|jpg)$/;
const ENGINE_MAX_BYTES = 60 * 1024 * 1024;

ops.put("/engine-file/*", async (c) => {
  const key = decodeURIComponent(new URL(c.req.url).pathname.replace(/^.*\/engine-file\//, ""));
  if (!ENGINE_FILE.test(key) || !key.startsWith(ENGINE_PREFIX)) return fail(c, 400, "Not an engine file path.");
  const bytes = new Uint8Array(await c.req.arrayBuffer());
  if (!bytes.byteLength || bytes.byteLength > ENGINE_MAX_BYTES) return fail(c, 400, "Empty or too big.");
  const sha = [...new Uint8Array(await crypto.subtle.digest("SHA-256", bytes))].map((x) => x.toString(16).padStart(2, "0")).join("");
  const ok = c.env.JOB_SHARED_SECRET ? await verifyJobMessage(c.env.JOB_SHARED_SECRET, `ops:file:${key}:${sha}`, c.req.header("x-ops-timestamp") ?? null, c.req.header("x-ops-signature") ?? null) : false;
  if (!ok) {
    log.warn("ops.refused", {});
    return fail(c, 401, "Bad signature.");
  }
  await c.env.FILES.put(key, bytes, { httpMetadata: { contentType: key.endsWith(".mp4") ? "video/mp4" : "image/jpeg" } });
  return c.json({ ok: true, bytes: bytes.byteLength });
});

/**
 * The engine's SOURCES for a render on GitHub (Noelle, 23 Nov 2026: renders run on GitHub, never on the
 * Mac): the plan file and each picture it names, put by the host's Mac and read back by the
 * engine-render workflow. Private storage (never a public URL), signed both ways: a put signs its path
 * and bytes (`ops:file:<key>:<sha>`), a read signs its path (`ops:get:<key>`), each inside the same
 * ten-minute window as every ops call.
 */
export const ENGINE_SRC = /^engine-src\/[a-z0-9][a-z0-9-]{2,63}\/[A-Za-z0-9][A-Za-z0-9._-]{0,120}\.(jpe?g|png|webp|json)$/;
const SRC_TYPES: Record<string, string> = { jpg: "image/jpeg", jpeg: "image/jpeg", png: "image/png", webp: "image/webp", json: "application/json" };
const ENGINE_SRC_MAX_BYTES = 25 * 1024 * 1024;
const srcKey = (url: string) => decodeURIComponent(new URL(url).pathname.replace(/^.*\/engine-src-file\//, ""));

ops.put("/engine-src-file/*", async (c) => {
  const key = srcKey(c.req.url);
  if (!ENGINE_SRC.test(key) || key.includes("..")) return fail(c, 400, "Not an engine source path.");
  const bytes = new Uint8Array(await c.req.arrayBuffer());
  if (!bytes.byteLength || bytes.byteLength > ENGINE_SRC_MAX_BYTES) return fail(c, 400, "Empty or too big.");
  const sha = [...new Uint8Array(await crypto.subtle.digest("SHA-256", bytes))].map((x) => x.toString(16).padStart(2, "0")).join("");
  const ok = c.env.JOB_SHARED_SECRET ? await verifyJobMessage(c.env.JOB_SHARED_SECRET, `ops:file:${key}:${sha}`, c.req.header("x-ops-timestamp") ?? null, c.req.header("x-ops-signature") ?? null) : false;
  if (!ok) {
    log.warn("ops.refused", {});
    return fail(c, 401, "Bad signature.");
  }
  await c.env.FILES.put(key, bytes, { httpMetadata: { contentType: SRC_TYPES[key.split(".").pop()!.toLowerCase()] } });
  return c.json({ ok: true, bytes: bytes.byteLength, sha });
});

ops.get("/engine-src-file/*", async (c) => {
  const key = srcKey(c.req.url);
  if (!ENGINE_SRC.test(key) || key.includes("..")) return fail(c, 400, "Not an engine source path.");
  const ok = c.env.JOB_SHARED_SECRET ? await verifyJobMessage(c.env.JOB_SHARED_SECRET, `ops:get:${key}`, c.req.header("x-ops-timestamp") ?? null, c.req.header("x-ops-signature") ?? null) : false;
  if (!ok) {
    log.warn("ops.refused", {});
    return fail(c, 401, "Bad signature.");
  }
  const obj = await c.env.FILES.get(key);
  if (!obj) return fail(c, 404, "No such engine source.");
  return new Response(obj.body, { headers: { "content-type": SRC_TYPES[key.split(".").pop()!.toLowerCase()], "cache-control": "no-store" } });
});

ops.post("/engine-pack", async (c) => {
  const text = await signedBody(c);
  if (text === null) return fail(c, 401, "Bad signature.");
  const r = await importEnginePack(c.env, parseJson<EnginePackInput>(text, {} as EnginePackInput));
  if (!r.ok) return fail(c, r.status, r.error);
  await recordEvent(c.env.DB, "photos.engine_queued", r.pack_id, { posts: r.posts, held: r.held }, OPS_ACTOR);
  return c.json(r);
});

ops.post("/engine-release", async (c) => {
  const text = await signedBody(c);
  if (text === null) return fail(c, 401, "Bad signature.");
  const r = await releaseEnginePacks(c.env, parseJson<{ keys?: unknown }>(text, {}).keys, OPS_ACTOR);
  if (!r) return fail(c, 400, "Name the pieces to release: keys, at most 50.");
  return c.json(r);
});
