// Move my files (owner, 21 Dec 2026: "all studios should have to connect their own storage"). Copies
// what the studio still keeps on the host's storage into the studio's OWN storage, one file at a time,
// and counts a file as moved only after it was read back from the new place and matched.
//   - the list of files and every size come from the host's own listing, never from the browser
//   - a file is "verified" only when its size is equal AND each part's SHA-256 read back from the new
//     storage equals the one computed while reading the old copy; anything else is "failed", never done
//   - a file that is gone from the old storage (the normal clear-out) is "gone", never counted as moved
//   - nothing in this file deletes or changes anything on the old storage
//   - the work is resumable: a step copies a small budget of bytes, so any number of taps or the daily
//     lane finishes it, and one lease per file keeps two callers from copying the same file at once
import type { Env } from "../env";
import type { MoveView } from "@shared/types";
import { filesPlace } from "../domain/tidy";
import { UPLOAD_PART_SIZE } from "@shared/constants";
import { getSetting, setSetting } from "./db";
import { log } from "./log";
import { nowIso } from "./ids";
import { savedOwnStorage } from "./practice";
import { probeWords, S3Error, StudioFiles } from "../services/s3files";

const PART = UPLOAD_PART_SIZE;
/** Bytes copied or read back in one step (a Worker call has a memory and time limit). */
export const STEP_BYTES = 40 * 1024 ** 2;
const STEP_MS = 20_000;
const LEASE_MS = 90_000;
const MAX_LIST_PAGES = 200;

export type { MoveView };

type Row = { key: string; size_bytes: number; state: string; content_type: string | null; upload_id: string | null; host_etag: string | null; parts: string; verify_n: number };
type PartRec = { n: number; etag: string; sha: string };

function buckets(env: Env): { host: R2Bucket; own: R2Bucket } | null {
  const f = env.FILES as unknown;
  if (!(f instanceof StudioFiles) || !f.o.own || !f.o.write) return null;
  return { host: f.o.host, own: f.o.write };
}

async function sha256(buf: ArrayBuffer): Promise<string> {
  return [...new Uint8Array(await crypto.subtle.digest("SHA-256", buf))].map((x) => x.toString(16).padStart(2, "0")).join("");
}

/** Plain words for what went wrong while copying. Never a key, address or file name. */
function moveWords(e: unknown): string {
  if (e instanceof S3Error) return e.status === 0 || e.status >= 500 ? "Your storage did not answer. Tap Try again in a minute." : probeWords("write", e);
  return "A file could not be copied. Nothing was removed. Tap Try again.";
}

const targetOf = (s: { endpoint: string; bucket: string }) => `${s.endpoint}/${s.bucket}`;

/** The saved storage's identity, or null when none is saved or it cannot be read. */
export async function currentTarget(env: Env): Promise<string | null> {
  try {
    const s = await savedOwnStorage(env);
    return s.current ? targetOf(s.current) : null;
  } catch {
    return null;
  }
}

async function counts(env: Env): Promise<Record<string, { n: number; b: number }>> {
  const { results } = await env.DB.prepare("SELECT state, COUNT(*) AS n, COALESCE(SUM(size_bytes),0) AS b FROM file_moves GROUP BY state").all<{ state: string; n: number; b: number }>();
  return Object.fromEntries(results.map((r) => [r.state, { n: Number(r.n), b: Number(r.b) }]));
}

export async function moveView(env: Env, error: string | null = null): Promise<MoveView> {
  const c = await counts(env);
  const n = (s: string) => c[s]?.n ?? 0;
  const total = Object.values(c).reduce((a, x) => a + x.n, 0);
  const failed = n("failed");
  const left = n("pending") + n("copying") + n("verifying");
  const state: MoveView["state"] = total === 0 ? "not_started" : failed > 0 ? "stuck" : left > 0 ? "working" : "done";
  const firstFail = failed > 0 ? ((await env.DB.prepare("SELECT error FROM file_moves WHERE state = 'failed' LIMIT 1").first<{ error: string | null }>())?.error ?? null) : null;
  return {
    state,
    total,
    verified: n("verified"),
    left,
    failed,
    gone: n("gone"),
    bytes_total: Object.values(c).reduce((a, x) => a + x.b, 0),
    bytes_verified: c.verified?.b ?? 0,
    error: error ?? firstFail,
    old_copies_untouched: true,
  };
}

/**
 * List the host's files (the truth) and queue each one. Asks nothing of the browser. A listing that
 * fails or cannot be finished is refused as "could not check", never treated as an empty or full list.
 */
export async function startMove(env: Env, target: string): Promise<MoveView> {
  const b = buckets(env);
  if (!b || filesPlace(env) !== "own" || env.FILES_UNSURE === "1") return moveView(env, "Connect your storage first (Settings → Storage), then move your files.");
  const found = new Map<string, number>();
  let cursor: string | undefined;
  let complete = false;
  try {
    for (let i = 0; i < MAX_LIST_PAGES; i++) {
      const page = await b.host.list({ cursor, limit: 1000 });
      for (const o of page.objects) if (!o.key.startsWith("studio-check/")) found.set(o.key, o.size);
      if (!page.truncated) {
        complete = true;
        break;
      }
      cursor = page.cursor;
    }
  } catch {
    complete = false;
  }
  if (!complete) {
    log.warn("move.list_failed", {});
    return moveView(env, "We could not read the list of your files on the old storage just now. Nothing was changed. Try again in a minute.");
  }
  // A different storage than the move began with: the old checks say nothing about it, start over.
  const prior = await getSetting<string | null>(env.DB, "file_move_target", null);
  if (prior && prior !== target) await env.DB.prepare("DELETE FROM file_moves").run();
  await setSetting(env.DB, "file_move_target", target);
  const at = nowIso();
  const stmts = [...found].map(([key, size]) => env.DB.prepare("INSERT OR IGNORE INTO file_moves (key, size_bytes, updated_at) VALUES (?, ?, ?)").bind(key, size, at));
  for (let i = 0; i < stmts.length; i += 50) await env.DB.batch(stmts.slice(i, i + 50));
  // Anything queued that the old storage no longer holds was cleared by the normal clear-out: not moved, not failed.
  const rows = await env.DB.prepare("SELECT key FROM file_moves WHERE state IN ('pending','copying','verifying','failed')").all<{ key: string }>();
  for (const r of rows.results) if (!found.has(r.key)) await env.DB.prepare("UPDATE file_moves SET state = 'gone', error = NULL, updated_at = ? WHERE key = ?").bind(at, r.key).run();
  await env.DB.prepare("UPDATE file_moves SET state = 'pending', error = NULL, upload_id = NULL, host_etag = NULL, parts = '[]', verify_n = 0, lease_until = NULL, updated_at = ? WHERE state = 'failed'").bind(at).run();
  log.info("move.started", { files: found.size });
  return moveView(env);
}

async function claim(env: Env): Promise<Row | null> {
  const now = nowIso();
  const row = await env.DB.prepare("SELECT key, size_bytes, state, content_type, upload_id, host_etag, parts, verify_n FROM file_moves WHERE state IN ('pending','copying','verifying') AND (lease_until IS NULL OR lease_until < ?) ORDER BY updated_at LIMIT 1")
    .bind(now)
    .first<Row>();
  if (!row) return null;
  const r = await env.DB.prepare("UPDATE file_moves SET lease_until = ? WHERE key = ? AND (lease_until IS NULL OR lease_until < ?)").bind(new Date(Date.now() + LEASE_MS).toISOString(), row.key, now).run();
  return r.meta?.changes ? row : null;
}

async function fail(env: Env, key: string, words: string): Promise<void> {
  await env.DB.prepare("UPDATE file_moves SET state = 'failed', error = ?, lease_until = NULL, updated_at = ? WHERE key = ?").bind(words, nowIso(), key).run();
}

// A save inside a step keeps (and renews) the lease: clearing it mid-copy let a second tab or the daily run claim
// the same file while this one was still copying it. stepMove releases it when the step for the file ends.
const save = (env: Env, key: string, set: string, ...vals: unknown[]) =>
  env.DB.prepare(`UPDATE file_moves SET ${set}, lease_until = ?, updated_at = ? WHERE key = ?`).bind(...vals, new Date(Date.now() + LEASE_MS).toISOString(), nowIso(), key).run();

const release = (env: Env, key: string) => env.DB.prepare("UPDATE file_moves SET lease_until = NULL WHERE key = ?").bind(key).run();

/** Copy and check one file as far as the byte budget allows. Returns the bytes used. */
async function work(env: Env, b: { host: R2Bucket; own: R2Bucket }, row: Row, budget: number): Promise<number> {
  const { key } = row;
  const head = await b.host.head(key);
  if (!head) {
    await save(env, key, "state = 'gone', error = NULL");
    return 0;
  }
  let size = head.size;
  let parts: PartRec[] = JSON.parse(row.parts || "[]");
  let uploadId = row.upload_id;
  const etag = head.etag ?? null;
  const changed = size !== row.size_bytes || (!!row.host_etag && !!etag && row.host_etag !== etag);
  if (changed && (parts.length || uploadId)) {
    // changed on the old storage while we were copying: start this file again
    if (uploadId) await b.own.resumeMultipartUpload(key, uploadId).abort().catch(() => undefined);
    parts = [];
    uploadId = null;
    await env.DB.prepare("UPDATE file_moves SET state = 'pending', upload_id = NULL, parts = '[]', verify_n = 0, size_bytes = ?, host_etag = ? WHERE key = ?").bind(size, etag, key).run();
    row = { ...row, state: "pending", verify_n: 0 };
  } else {
    await env.DB.prepare("UPDATE file_moves SET size_bytes = ?, host_etag = COALESCE(host_etag, ?) WHERE key = ?").bind(size, etag, key).run();
  }
  const contentType = head.httpMetadata?.contentType ?? row.content_type ?? undefined;
  let used = 0;

  if (size <= PART) {
    const obj = await b.host.get(key);
    if (!obj) {
      await save(env, key, "state = 'gone', error = NULL");
      return 0;
    }
    const bytes = await obj.arrayBuffer();
    if (bytes.byteLength !== size) return await fail(env, key, "A file changed while it was being copied. Tap Try again."), size;
    const sha = await sha256(bytes);
    await b.own.put(key, bytes, { httpMetadata: { contentType } });
    const back = await b.own.get(key);
    const got = back ? await back.arrayBuffer() : null;
    if (!got || got.byteLength !== size || (await sha256(got)) !== sha) return await fail(env, key, "A copy did not match the original, so it was not counted. Tap Try again."), size * 2;
    await save(env, key, "state = 'verified', error = NULL, parts = '[]', upload_id = NULL", );
    return size * 2;
  }

  const total = Math.ceil(size / PART);
  if (row.state === "pending" && !uploadId) {
    const mp = await b.own.createMultipartUpload(key, { httpMetadata: { contentType } });
    uploadId = mp.uploadId;
    await save(env, key, "state = 'copying', upload_id = ?, content_type = ?", uploadId, contentType ?? null);
    row = { ...row, state: "copying" };
  }
  if (!uploadId) return await fail(env, key, "A file could not be copied. Nothing was removed. Tap Try again."), 0;
  const mp = b.own.resumeMultipartUpload(key, uploadId);

  if (parts.length < total) {
    while (parts.length < total && used < budget) {
      const n = parts.length + 1;
      const offset = (n - 1) * PART;
      const length = Math.min(PART, size - offset);
      const obj = await b.host.get(key, { range: { offset, length } });
      const bytes = obj ? await obj.arrayBuffer() : null;
      if (!bytes || bytes.byteLength !== length) return await abortFail(env, mp, key, "A file changed while it was being copied. Tap Try again."), used;
      const up = await mp.uploadPart(n, bytes);
      parts.push({ n, etag: up.etag, sha: await sha256(bytes) });
      used += length;
      await save(env, key, "state = 'copying', parts = ?", JSON.stringify(parts));
    }
    if (parts.length < total) return used;
    const done = await mp.complete(parts.map((p) => ({ partNumber: p.n, etag: p.etag })));
    if (done.size !== size) return await fail(env, key, "A copy did not match the original, so it was not counted. Tap Try again."), used;
    await save(env, key, "state = 'verifying', verify_n = 0");
    row = { ...row, state: "verifying", verify_n: 0 };
  }

  // Read every part back from the new storage and compare it with what the old copy gave.
  let v = row.state === "verifying" ? row.verify_n : 0;
  while (v < total && used < budget) {
    const offset = v * PART;
    const length = Math.min(PART, size - offset);
    const back = await b.own.get(key, { range: { offset, length } });
    const got = back ? await back.arrayBuffer() : null;
    if (!got || got.byteLength !== length || (await sha256(got)) !== parts[v]?.sha) return await fail(env, key, "A copy did not match the original, so it was not counted. Tap Try again."), used;
    v++;
    used += length;
    await save(env, key, "state = 'verifying', verify_n = ?", v);
  }
  if (v >= total) await save(env, key, "state = 'verified', error = NULL, upload_id = NULL");
  return used;
}

async function abortFail(env: Env, mp: R2MultipartUpload, key: string, words: string): Promise<void> {
  await mp.abort().catch(() => undefined);
  await fail(env, key, words);
}

/** One step: copy and check files until the byte or time budget is spent. Safe to call at any time, by anyone allowed to. */
export async function stepMove(env: Env, target: string, budget = STEP_BYTES, maxMs = STEP_MS): Promise<MoveView> {
  const b = buckets(env);
  if (!b || filesPlace(env) !== "own" || env.FILES_UNSURE === "1") return moveView(env, "Connect your storage first (Settings → Storage), then move your files.");
  const prior = await getSetting<string | null>(env.DB, "file_move_target", null);
  if (prior !== target) return moveView(env, prior ? "Your storage changed since this move began. Tap Move my files to start it again." : null);
  const t0 = Date.now();
  let spent = 0;
  while (spent < budget && Date.now() - t0 < maxMs) {
    const row = await claim(env);
    if (!row) break;
    try {
      spent += await work(env, b, row, budget - spent);
    } catch (e) {
      log.warn("move.file_failed", { status: e instanceof S3Error ? e.status : 0 });
      await fail(env, row.key, moveWords(e));
    } finally {
      await release(env, row.key); // the step for this file is over: the next caller may take it
    }
  }
  return moveView(env);
}

/** The daily lane: carry on a move that was started and is not finished. Never starts one by itself. */
export async function continueMove(env: Env): Promise<void> {
  const target = await currentTarget(env);
  if (!target || (await getSetting<string | null>(env.DB, "file_move_target", null)) !== target) return;
  const v = await stepMove(env, target);
  log.info("move.daily", { left: v.left, failed: v.failed });
}
