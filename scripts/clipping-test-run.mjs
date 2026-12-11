#!/usr/bin/env node
// A marked TEST run of Clipping, end to end through the real job path (owner, 11 Dec 2026: "do it for me
// for clipping"; workflow test-run-clipping.yml). Against the local Worker tests/e2e/serve.sh starts
// (a fresh local D1 and R2, fake Buffer, fake model, fake email: nothing can reach a real channel):
//
//   1. log in with the email code, switch Clipping on and Do it for me on (its default);
//   2. add a TEST campaign through the real route (TEST in its name and its rules, is_test, a public-domain
//      NASA video), open its rules, tap Clip it (the real route makes the job row and signs it);
//   3. run the job itself, jobs/clipping_test_run.py: jobs/clipping.py's cut with the self-test's stand-in
//      moment picker (no model key on a pull request), uploading through the Worker and posting its signed result;
//   4. the Worker applies it and puts every clip through Do it for me's gates in order;
//   5. read what happened from the Worker and the local D1 and write the receipts.
//
// Exit 1 unless: the job finished, at least one clip came back, every clip has a recorded outcome (posted or
// held, a held one with its stop and reason), every caption leads with the disclosure, and no post reached a
// channel (none posted, none in Buffer, none with a link). Never exit 0 having checked nothing (Rule 0).
// Writes clipping-test-run/receipts.json (a run artifact).
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";

const PORT = Number(process.env.E2E_PORT ?? 8787);
const BASE = `http://127.0.0.1:${PORT}`;
const DB = "creator-studios-dev-db";
const OUT = path.resolve(process.argv.find((a) => a.startsWith("--out="))?.slice(6) ?? "clipping-test-run");
const SOURCE = "https://archive.org/details/Sts-135FlightDay7In-flightMediaEvent01";

/** The TEST campaign: TEST in its name and its rules (jobs/clipping_test_run.py refuses anything else). */
export const TEST_CAMPAIGN = {
  name: "TEST campaign: NASA STS-135 in-flight media event (public domain)",
  campaign_url: SOURCE,
  source_url: SOURCE,
  rules_text: "TEST campaign for the clipping test run. Not a real brand; nothing is paid. Clips 15 to 60 seconds, vertical, captions on. The caption starts with #ad.",
  rights_kind: "campaign_grant",
  rights_text: "TEST: NASA footage of the STS-135 in-flight media event, a work of the US government in the public domain.",
  rights_url: SOURCE,
  disclosure: "#ad",
  platforms: ["tiktok", "youtube"],
  // A rate is set only so the ranking keeps it open (a campaign with no rate is dropped as dead,
  // shared/clipping.ts rankCampaign); is_test keeps it out of the money view.
  rate_per_1k: 1,
  is_test: true,
};
const TEST_WORD = /\bTEST\b/;
const REACHED = new Set(["posted", "in_buffer"]);

/** Problems with what the run produced. Pure: the receipts in, the failed checks out. */
export function checkRun(r) {
  const p = [];
  if (!TEST_WORD.test(r.campaign?.name ?? "") || !TEST_WORD.test(r.campaign?.rules_text ?? "")) p.push("the campaign is not marked TEST in its name and rules");
  if (r.env !== "dev") p.push(`the Worker is not the local dev Worker (env ${r.env})`);
  if (r.job?.status !== "done") p.push(`the job did not finish (status ${r.job?.status ?? "none"}${r.job?.safe_error ? `: ${r.job.safe_error}` : ""})`);
  if (!r.clips?.length) p.push("no clip came back from the cut");
  for (const c of r.clips ?? []) {
    if (!c.caption?.startsWith(r.campaign.disclosure)) p.push(`${c.id}: the caption does not lead with ${r.campaign.disclosure}`);
    if (!c.auto) p.push(`${c.id}: no Do it for me outcome recorded`);
    else if (c.auto.outcome === "held" ? !(c.auto.stop && c.auto.reason) : c.auto.outcome !== "posted") p.push(`${c.id}: outcome ${c.auto.outcome} without its stop and reason`);
  }
  for (const post of r.posts ?? []) if (REACHED.has(post.status) || post.url) p.push(`post ${post.id} reached a channel (${post.status})`);
  return p;
}

function d1(sql) {
  const out = execFileSync("npx", ["wrangler", "d1", "execute", DB, "--local", "--json", "--command", sql], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, CI: "1" } });
  return JSON.parse(out)[0]?.results ?? [];
}
const q = (v) => `'${String(v).replace(/'/g, "''")}'`;

let cookie = "";
async function call(method, route, body) {
  const res = await fetch(`${BASE}${route}`, { method, headers: { "content-type": "application/json", ...(cookie ? { cookie } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) });
  const set = res.headers.getSetCookie?.() ?? [];
  if (set.length) cookie = set.map((c) => c.split(";")[0]).join("; ");
  const json = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(`${method} ${route}: ${res.status} ${json.error ?? json.reason ?? ""}`.trim());
  return json;
}

async function main() {
  mkdirSync(OUT, { recursive: true });
  const env = (await call("GET", "/healthz")).env;
  if (env !== "dev") throw new Error(`refused: ${BASE} is not the local dev Worker (env ${env})`);
  const email = "owner@studio.example";
  const { dev_code } = await call("POST", "/api/auth/request", { email });
  if (!dev_code) throw new Error("the local Worker gave no login code (fake services off?)");
  await call("POST", "/api/auth/verify", { email, code: dev_code });
  const running = (await call("POST", "/api/clipping/switch", { on: true })).running;
  const doItForMe = (await call("POST", "/api/clipping/do-it-for-me", { on: true })).doItForMe;
  if (running !== true || doItForMe !== true) throw new Error(`Clipping running ${running}, Do it for me ${doItForMe}: both must be on for the TEST run`);
  const { id: campaignId } = await call("POST", "/api/clipping/campaigns", TEST_CAMPAIGN);
  await call("POST", `/api/clipping/campaigns/${campaignId}/rules-read`);
  const { job_id: jobId } = await call("POST", `/api/clipping/campaigns/${campaignId}/cut`);
  const [{ nonce }] = d1(`SELECT nonce FROM jobs WHERE id = ${q(jobId)}`);
  console.log(`TEST campaign ${campaignId}, job ${jobId}: cutting (jobs/clipping_test_run.py)`);
  const started = Date.now();
  const py = spawnSync("python3", ["jobs/clipping_test_run.py"], {
    stdio: "inherit",
    env: { ...process.env, JOB_ID: jobId, JOB_NONCE: nonce, WORKER_URL: BASE, JOB_SHARED_SECRET: process.env.JOB_SHARED_SECRET ?? "dev-job-shared-secret", RUN_ID: process.env.GITHUB_RUN_ID ?? "local" },
    timeout: 45 * 60_000,
  });
  // The Worker applies the result and runs the gates as it answers; give a slow local D1 a moment.
  let clips = [];
  for (let i = 0; i < 30; i++) {
    clips = d1(`SELECT c.id, c.hidden, c.hidden_reason, c.hook_text, c.caption, c.start_s, c.end_s, c.status, a.outcome, a.stop, a.reason
                  FROM clips c LEFT JOIN clip_auto a ON a.clip_id = c.id WHERE c.campaign_id = ${q(campaignId)} ORDER BY c.start_s`);
    if (clips.length && clips.every((c) => c.outcome)) break;
    if (py.status !== 0 && !clips.length) break;
    await new Promise((r) => setTimeout(r, 2000));
  }
  const [job] = d1(`SELECT id, status, safe_error FROM jobs WHERE id = ${q(jobId)}`);
  const ids = clips.map((c) => q(c.id)).join(", ") || "''";
  const posts = d1(`SELECT id, clip_id, platform, status, buffer_post_id, url FROM posts WHERE clip_id IN (${ids})`);
  const [light] = d1("SELECT light, note FROM health WHERE name = 'Clipping cuts'");
  const receipts = {
    test_run: true,
    ran_at: new Date().toISOString(),
    github_run_id: process.env.GITHUB_RUN_ID ?? null,
    env,
    campaign: { id: campaignId, ...TEST_CAMPAIGN },
    job: { ...job, runner_exit: py.status, minutes: Math.round((Date.now() - started) / 600) / 100 },
    clips: clips.map((c) => ({
      id: c.id,
      seconds: Math.round((c.end_s - c.start_s) * 10) / 10,
      status: c.status,
      critic_held: c.hidden === 1 ? c.hidden_reason : null,
      hook: c.hook_text,
      caption: c.caption,
      auto: c.outcome ? { outcome: c.outcome, stop: c.stop, reason: c.reason } : null,
    })),
    posts,
    cut_light: light ?? null,
  };
  const problems = checkRun(receipts);
  receipts.problems = problems;
  writeFileSync(path.join(OUT, "receipts.json"), JSON.stringify(receipts, null, 1));
  const held = receipts.clips.filter((c) => c.auto?.outcome === "held");
  const stops = [...new Set(held.map((c) => c.auto.stop))].join(", ");
  console.log(
    `TEST RUN ${problems.length ? "FAILED" : "OK"}: job ${jobId} ${job?.status}; ${receipts.clips.length} clips; posted ${receipts.clips.length - held.length}, held ${held.length}${stops ? ` (${stops})` : ""}; posts that reached a channel: ${posts.filter((p) => REACHED.has(p.status) || p.url).length}; receipts ${path.join(OUT, "receipts.json")}`,
  );
  for (const p of problems) console.log(`  - ${p}`);
  return problems.length ? 1 : 0;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().then(
    (code) => process.exit(code),
    (e) => {
      console.error(`TEST RUN FAILED: ${e.message}`);
      process.exit(1);
    },
  );
}
