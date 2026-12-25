#!/usr/bin/env node
// Studio parity (owner, 23 Oct 2026: "make sure there is parity among the 4"). Every studio in the
// registry ships from this one codebase; this proves it live: each studio's /healthz must answer ok,
// name its own slug, use the code login, and report the same commit (BUILD_SHA, set by
// scripts/studio.mjs deploy) as the newest successful deploy.yml run on main. A studio left on old
// code, down, or answering as another studio fails the run loudly. Zero studios is a failure (Rule 0).
// The one thing waited for is a deploy still rolling out (25 Dec 2026: two red runs read the studio
// deployed last about 20 s after its deploy): a healthy studio on an older commit is read again after
// 15, 30, 60 and 90 s, then fails as PARITY_DEPLOY_LAG. Every other fault fails at once.
//   node scripts/parity-check.mjs [--expect=<sha>]
import { spawnSync } from "node:child_process";
import { loadRegistry, madeStudios, sayStops } from "./studio.mjs";

/** Problems for one run. Pure: studios [{slug,url}], health {slug: json|null}, expected sha. */
export function checkParity(studios, health, expected) {
  const problems = [];
  if (!studios.length) problems.push("no studios in the registry (Rule 0)");
  if (!expected) problems.push("no expected commit (no successful deploy on main to compare with)");
  for (const s of studios) {
    const h = health[s.slug];
    if (!h) {
      problems.push(`${s.slug}: ${s.url}/healthz did not answer`);
      continue;
    }
    if (h.ok !== true) problems.push(`${s.slug}: /healthz is not ok`);
    if (h.studio !== s.slug) problems.push(`${s.slug}: answers as studio "${h.studio}"`);
    if (h.login !== "code") problems.push(`${s.slug}: login is "${h.login}", not the code login`);
    if (expected && h.build !== expected) problems.push(`${s.slug}: runs ${String(h.build || "an unknown build").slice(0, 7)}, main deployed ${expected.slice(0, 7)}`);
  }
  return problems;
}

export const LAG_WAITS_MS = [15000, 30000, 60000, 90000]; // 5 reads, 195 s of waiting

/** Studios answering with another commit. settle() waits only when that is their one and only fault. */
export function lagging(studios, health, expected) {
  return studios.filter((s) => Boolean(expected) && /^[0-9a-f]{7,40}$/.test(health[s.slug]?.build) && health[s.slug].build !== expected);
}

/** Read every studio, again while the only problems are studios still on an older commit. */
export async function settle(studios, { expected, read, waits = LAG_WAITS_MS, sleep = (ms) => new Promise((r) => setTimeout(r, ms)), log = console.log }) {
  for (let i = 0; ; i++) {
    const sha = expected(); // read again each pass: a newer deploy may have finished meanwhile
    const health = {};
    for (const s of studios) health[s.slug] = await read(s);
    const problems = checkParity(studios, health, sha);
    const behind = lagging(studios, health, sha);
    // Each studio behind adds at least its commit line, so equal counts mean nothing else is wrong.
    const lagOnly = problems.length > 0 && behind.length === problems.length;
    if (!lagOnly || i >= waits.length) return { sha, health, problems, stop: !problems.length ? "" : lagOnly ? "PARITY_DEPLOY_LAG" : "PARITY FAILED" };
    log(`deploy not live yet on ${behind.map((s) => s.slug).join(", ")}: reading again in ${waits[i] / 1000} s (${i + 1} of ${waits.length})`);
    await sleep(waits[i]);
  }
}

function expectedSha() {
  const arg = process.argv.find((a) => a.startsWith("--expect="));
  if (arg) return arg.slice(9);
  const r = spawnSync("gh", ["run", "list", "--workflow", "deploy.yml", "--branch", "main", "--status", "success", "--limit", "1", "--json", "headSha", "-q", ".[0].headSha"], { encoding: "utf8" });
  return r.stdout.trim();
}

async function main() {
  // A studio not created yet (no D1 id, studio:create not run) has nothing to answer: named, left out.
  const { made: studios, stops } = madeStudios(loadRegistry().studios);
  sayStops(stops);
  const read = async (s) => {
    try {
      const res = await fetch(`${s.url}/healthz`, { signal: AbortSignal.timeout(20000) });
      return res.ok ? await res.json() : null;
    } catch {
      return null;
    }
  };
  const { sha, health, problems, stop } = await settle(studios, { expected: expectedSha, read });
  for (const s of studios) console.log(`${s.slug}: ${health[s.slug] ? String(health[s.slug].build || "?").slice(0, 7) : "no answer"}`);
  if (stop) {
    console.error(`${stop} (expected ${sha.slice(0, 7)}):\n  ${problems.join("\n  ")}`);
    process.exit(1);
  }
  console.log(`parity ok: ${studios.length} studios on ${sha.slice(0, 7)}`);
}

if (import.meta.url === `file://${process.argv[1]}`) await main();
