// "Move my files" (owner, 21 Dec 2026: "all studios should have to connect their own storage"): copies what
// the studio still keeps on the host's storage into the studio's own, and counts a file as moved only after
// it was read back and matched. Nothing here ever deletes from the old storage.
import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import path from "node:path";
import { Hono } from "hono";
import type { Env } from "@worker/env";
import { saveConnection } from "@worker/lib/connections";
import { currentTarget, moveView, startMove, stepMove } from "@worker/lib/moveFiles";
import { archive } from "@worker/routes/archive";
import { S3Error, StudioFiles } from "@worker/services/s3files";
import { UPLOAD_PART_SIZE } from "@shared/constants";
import { BASE_URL, harness } from "./helpers/studio-fix-env";
import { memoryR2 } from "./helpers/r2-memory";
import { ownerCookie } from "./helpers/owner-session";

const MB = 1024 ** 2;
const bytesOf = (n: number, seed = 1) => Uint8Array.from({ length: n }, (_, i) => (i * 31 + seed) % 251);
const eq = (a: Uint8Array | undefined, b: Uint8Array) => !!a && a.length === b.length && a.every((x, i) => x === b[i]);

/** A studio on its own storage with the host's bucket still holding old files. */
async function setup(own: ReturnType<typeof memoryR2>["FILES"] | null = null) {
  const h = await harness({ HOST_STORAGE_GB: "0" });
  const ownR2 = memoryR2();
  const ownBucket = own ?? ownR2.FILES;
  await saveConnection(h.env, "storage", JSON.stringify({ current: { endpoint: "https://0123456789abcdef0123456789abcdef.r2.cloudflarestorage.com", bucket: "her-bucket", access_key_id: "A", secret_access_key: "S" }, previous: [] }), "ok", { bucket: "her-bucket" });
  const env = { ...h.env, FILES_PLACE: "own", FILES: new StudioFiles({ write: ownBucket, own: true, host: h.r2.FILES, readOnly: [] }) as unknown as R2Bucket } as Env;
  const target = (await currentTarget(env))!;
  return { h, env, ownR2, target };
}
const stateOf = (h: Awaited<ReturnType<typeof setup>>["h"], key: string) => h.one<{ state: string; error: string | null }>("SELECT state, error FROM file_moves WHERE key = ?", key);

describe("Move my files", () => {
  it("copies small and multi-part files, verifies each, and leaves every old copy untouched", async () => {
    const { h, env, ownR2, target } = await setup();
    const small = bytesOf(3 * MB, 1);
    const big = bytesOf(UPLOAD_PART_SIZE * 2 + 5 * MB, 2);
    await h.r2.FILES.put("raw/dmp_1/ast_1", small, { httpMetadata: { contentType: "video/mp4" } });
    await h.r2.FILES.put("clips/c1/final.mp4", big);
    const started = await startMove(env, target);
    expect(started).toMatchObject({ state: "working", total: 2, left: 2, bytes_total: small.length + big.length });
    let v = started;
    for (let i = 0; i < 10 && v.state === "working"; i++) v = await stepMove(env, target, 20 * MB);
    expect(v).toMatchObject({ state: "done", verified: 2, left: 0, failed: 0, old_copies_untouched: true });
    expect(eq(ownR2.objects.get("raw/dmp_1/ast_1")?.bytes, small)).toBe(true);
    expect(eq(ownR2.objects.get("clips/c1/final.mp4")?.bytes, big)).toBe(true);
    expect(ownR2.objects.get("raw/dmp_1/ast_1")?.contentType).toBe("video/mp4");
    // nothing on the host was touched
    expect([...h.r2.objects.keys()].sort()).toEqual(["clips/c1/final.mp4", "raw/dmp_1/ast_1"]);
    expect(eq(h.r2.objects.get("clips/c1/final.mp4")?.bytes, big)).toBe(true);
  });

  it("a half-copied file is never marked moved: one part stored wrong is 'failed', not verified, and says so", async () => {
    const bad = memoryR2();
    const real = bad.FILES.resumeMultipartUpload.bind(bad.FILES);
    bad.FILES.resumeMultipartUpload = ((key: string, id: string) => {
      const mp = real(key, id);
      const up = mp.uploadPart.bind(mp);
      mp.uploadPart = (async (n: number, body: ArrayBuffer) => up(n, n === 2 ? new Uint8Array(body.byteLength) : new Uint8Array(body))) as typeof mp.uploadPart;
      return mp;
    }) as typeof bad.FILES.resumeMultipartUpload;
    const { h, env, target } = await setup(bad.FILES);
    await h.r2.FILES.put("clips/c1/final.mp4", bytesOf(UPLOAD_PART_SIZE * 2 + MB));
    await startMove(env, target);
    let v = await stepMove(env, target, 100 * MB);
    for (let i = 0; i < 3 && v.left > 0; i++) v = await stepMove(env, target, 100 * MB);
    expect(stateOf(h, "clips/c1/final.mp4").state).toBe("failed");
    expect(v).toMatchObject({ state: "stuck", verified: 0, failed: 1 });
    expect(v.error).toMatch(/did not match/);
    expect(h.r2.objects.has("clips/c1/final.mp4")).toBe(true);
  });

  it("a small file that lands damaged is failed too (the read-back is compared, not assumed)", async () => {
    const bad = memoryR2();
    const put = bad.FILES.put.bind(bad.FILES);
    bad.FILES.put = (async (k: string, b: ArrayBuffer, o: never) => put(k, new Uint8Array(b.byteLength), o)) as typeof bad.FILES.put;
    const { h, env, target } = await setup(bad.FILES);
    await h.r2.FILES.put("raw/dmp_1/ast_1", bytesOf(2 * MB));
    await startMove(env, target);
    const v = await stepMove(env, target);
    expect(v).toMatchObject({ state: "stuck", verified: 0, failed: 1 });
  });

  it("the new storage down is 'failed' with a plain line, never done; Try again re-queues it and finishes", async () => {
    let down = true;
    const flaky = memoryR2();
    const put = flaky.FILES.put.bind(flaky.FILES);
    flaky.FILES.put = (async (k: string, b: never, o: never) => {
      if (down) throw new S3Error("write", 503);
      return put(k, b, o);
    }) as typeof flaky.FILES.put;
    const { h, env, target } = await setup(flaky.FILES);
    await h.r2.FILES.put("raw/dmp_1/ast_1", bytesOf(MB));
    await startMove(env, target);
    const v1 = await stepMove(env, target);
    expect(v1).toMatchObject({ state: "stuck", failed: 1, verified: 0 });
    expect(v1.error).toMatch(/did not answer/);
    expect(h.r2.objects.has("raw/dmp_1/ast_1")).toBe(true);
    down = false;
    await startMove(env, target); // "Try again"
    expect((await stepMove(env, target)).state).toBe("done");
  });

  it("the old storage's list failing is 'could not check', not an empty move and not done", async () => {
    const { h, env, target } = await setup();
    await h.r2.FILES.put("raw/dmp_1/ast_1", bytesOf(MB));
    const real = h.r2.FILES.list.bind(h.r2.FILES);
    h.r2.FILES.list = (async () => {
      throw new Error("r2 down");
    }) as typeof real;
    const v = await startMove(env, target);
    expect(v.state).toBe("not_started");
    expect(v.error).toMatch(/could not read the list/);
    expect(h.one<{ n: number }>("SELECT COUNT(*) AS n FROM file_moves").n).toBe(0);
  });

  it("sizes and the list come from the old storage; a lying browser body is ignored", async () => {
    const { h, env, target } = await setup();
    await h.r2.FILES.put("raw/dmp_1/ast_1", bytesOf(MB));
    const app = new Hono().route("/api/archive", archive as unknown as Hono);
    const res = await app.request(`${BASE_URL}/api/archive/storage/move/start`, { method: "POST", headers: { "content-type": "application/json", cookie: await ownerCookie(env) }, body: JSON.stringify({ keys: ["raw/not/there", "../../etc/passwd"], size: 1, size_bytes: 1, total: 0, target: "evil" }) }, env);
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ total: 1, bytes_total: MB });
    expect(h.all<{ key: string; size_bytes: number }>("SELECT key, size_bytes FROM file_moves")).toEqual([{ key: "raw/dmp_1/ast_1", size_bytes: MB }]);
    void target;
  });

  it("owner only: nobody signed in, and a studio with no storage connected, are refused", async () => {
    const { env } = await setup();
    const app = new Hono().route("/api/archive", archive as unknown as Hono);
    expect((await app.request(`${BASE_URL}/api/archive/storage/move/start`, { method: "POST" }, env)).status).toBeGreaterThanOrEqual(401);
    const none = await harness({ HOST_STORAGE_GB: "0" });
    const res = await app.request(`${BASE_URL}/api/archive/storage/move/start`, { method: "POST", headers: { cookie: await ownerCookie(none.env) } }, none.env);
    expect(res.status).toBe(409);
    expect(none.one<{ n: number }>("SELECT COUNT(*) AS n FROM file_moves").n).toBe(0);
  });

  it("it only runs when this studio writes to its own storage and the settings can be read", async () => {
    const { h, env, target } = await setup();
    await h.r2.FILES.put("raw/dmp_1/ast_1", bytesOf(MB));
    for (const bad of [{ FILES_PLACE: "none" }, { FILES_PLACE: "host" }, { FILES_UNSURE: "1" }]) {
      const v = await startMove({ ...env, ...bad } as Env, target);
      expect(v.state).toBe("not_started");
      expect(v.error).toMatch(/Connect your storage first/);
    }
    expect(h.one<{ n: number }>("SELECT COUNT(*) AS n FROM file_moves").n).toBe(0);
  });

  it("a file the normal clear-out removed meanwhile is 'gone', never counted as moved", async () => {
    const { h, env, target } = await setup();
    await h.r2.FILES.put("raw/dmp_1/ast_1", bytesOf(MB));
    await h.r2.FILES.put("raw/dmp_1/ast_2", bytesOf(MB, 5));
    await startMove(env, target);
    await h.r2.FILES.delete("raw/dmp_1/ast_1");
    const v = await stepMove(env, target);
    expect(stateOf(h, "raw/dmp_1/ast_1").state).toBe("gone");
    expect(v).toMatchObject({ state: "done", verified: 1, gone: 1 });
  });

  it("a file changed on the old storage while it was copying starts over and ends matching the new original", async () => {
    const { h, env, ownR2, target } = await setup();
    const first = bytesOf(UPLOAD_PART_SIZE * 2 + MB, 3);
    await h.r2.FILES.put("clips/c1/final.mp4", first);
    await startMove(env, target);
    await stepMove(env, target, UPLOAD_PART_SIZE); // one part copied
    expect(stateOf(h, "clips/c1/final.mp4").state).toBe("copying");
    const second = bytesOf(UPLOAD_PART_SIZE * 2 + 3 * MB, 9);
    await h.r2.FILES.put("clips/c1/final.mp4", second);
    let v = await moveView(env);
    for (let i = 0; i < 10 && v.state === "working"; i++) v = await stepMove(env, target, 100 * MB);
    expect(v.state).toBe("done");
    expect(eq(ownR2.objects.get("clips/c1/final.mp4")?.bytes, second)).toBe(true);
  });

  it("the same size but different bytes on the old storage (its etag moved) also starts the file over", async () => {
    const { h, env, ownR2, target } = await setup();
    let version = 1;
    const head = h.r2.FILES.head.bind(h.r2.FILES);
    h.r2.FILES.head = (async (k: string) => {
      const r = await head(k);
      return r ? { ...r, etag: `v${version}` } : r;
    }) as typeof head;
    await h.r2.FILES.put("clips/c1/final.mp4", bytesOf(UPLOAD_PART_SIZE * 2 + MB, 3));
    await startMove(env, target);
    await stepMove(env, target, UPLOAD_PART_SIZE);
    const second = bytesOf(UPLOAD_PART_SIZE * 2 + MB, 7);
    version = 2;
    await h.r2.FILES.put("clips/c1/final.mp4", second);
    let v = await moveView(env);
    for (let i = 0; i < 10 && v.state === "working"; i++) v = await stepMove(env, target, 100 * MB);
    expect(v.state).toBe("done");
    expect(eq(ownR2.objects.get("clips/c1/final.mp4")?.bytes, second)).toBe(true);
  });

  it("two callers at once never copy the same file twice", async () => {
    const counting = memoryR2();
    const put = counting.FILES.put.bind(counting.FILES);
    let puts = 0;
    counting.FILES.put = (async (k: string, b: never, o: never) => {
      puts++;
      return put(k, b, o);
    }) as typeof counting.FILES.put;
    const { h, env, target } = await setup(counting.FILES);
    await h.r2.FILES.put("raw/dmp_1/ast_1", bytesOf(2 * MB));
    await startMove(env, target);
    await Promise.all([stepMove(env, target), stepMove(env, target)]);
    expect(puts).toBe(1);
    expect((await moveView(env)).state).toBe("done");
  });

  it("a second tab or the daily run cannot claim a file that is still being copied: the lease holds across the saves inside one step", async () => {
    const counting = memoryR2();
    const real = counting.FILES.resumeMultipartUpload.bind(counting.FILES);
    const uploaded: number[] = [];
    let nested: Awaited<ReturnType<typeof stepMove>> | null = null;
    let ctx: { env: Env; target: string } | null = null;
    counting.FILES.resumeMultipartUpload = ((key: string, id: string) => {
      const mp = real(key, id);
      const up = mp.uploadPart.bind(mp);
      mp.uploadPart = (async (n: number, body: ArrayBuffer) => {
        uploaded.push(n);
        // Part 2 is being copied: the save after part 1 has already happened. Another caller arrives now.
        if (n === 2 && !nested && ctx) nested = await stepMove(ctx.env, ctx.target, 100 * MB);
        return up(n, new Uint8Array(body));
      }) as typeof mp.uploadPart;
      return mp;
    }) as typeof counting.FILES.resumeMultipartUpload;
    const { h, env, target } = await setup(counting.FILES);
    ctx = { env, target };
    await h.r2.FILES.put("raw/dmp_1/ast_1", bytesOf(UPLOAD_PART_SIZE * 2 + 5 * MB));
    await startMove(env, target);
    let v = await stepMove(env, target, 100 * MB);
    for (let i = 0; i < 5 && v.state === "working"; i++) v = await stepMove(env, target, 100 * MB);
    expect(nested).not.toBeNull();
    expect(uploaded).toEqual([1, 2, 3]); // every part sent once: the second caller found the file taken
    expect(v).toMatchObject({ state: "done", verified: 1, failed: 0 });
  });

  it("a different storage than the move began with: the old checks are dropped and nothing is stepped", async () => {
    const { h, env, target } = await setup();
    await h.r2.FILES.put("raw/dmp_1/ast_1", bytesOf(MB));
    await startMove(env, target);
    const v = await stepMove(env, `${target}-other`);
    expect(v.error).toMatch(/storage changed/);
    expect(stateOf(h, "raw/dmp_1/ast_1").state).toBe("pending");
    await startMove(env, `${target}-other`);
    expect(h.all("SELECT key FROM file_moves")).toHaveLength(1);
    expect(stateOf(h, "raw/dmp_1/ast_1").state).toBe("pending");
  });

  it("the move never deletes: its code has no delete call on the old storage", async () => {
    const src = readFileSync(path.resolve(__dirname, "../../worker/lib/moveFiles.ts"), "utf8");
    expect(src.replace(/\/\/.*$/gm, "")).not.toMatch(/\.delete\(|DELETE FROM (?!file_moves)/);
  });
});
