// Unsure is keep (found live on main after #173): when her saved storage cannot be decrypted or read,
// worker/lib/practice.ts placeFiles marks FILES_UNSURE. The files she cannot be seen to hold may live only
// in her bucket, so no clean-up (originals, the budget, clip rules, full videos) may clear or mark gone
// anything; the owner reads the existing "could not be read" words on the File clean-up and Storage lights.
import { describe, expect, it } from "vitest";
import { originalsRetention } from "@worker/lib/retention";
import { clipFileRules, enforceBudget, measureStorage, storageHealth } from "@worker/lib/storage";
import { fullVideoRetention } from "@worker/lib/fullVideo";
import { hydrate } from "@worker/lib/practice";
import { STORAGE_UNSURE_WORDS } from "@worker/services/s3files";
import type { Env } from "@worker/env";
import { harness } from "./helpers/studio-fix-env";

const READY = "2026-10-01T00:00:00.000Z";
const LATE = new Date("2026-12-22T00:00:00.000Z");
type H = Awaited<ReturnType<typeof harness>>;
const badRow = (h: H) => h.db.raw.prepare("INSERT INTO connections (service, status, secret_enc, meta) VALUES ('storage', 'ok', 'not-a-cipher', '{}')").run();
const rawGone = (h: H, id: string) => h.one<{ d: string | null }>("SELECT raw_deleted_at AS d FROM assets WHERE id = ?", id).d;

/** A ready dump whose originals were warned and are due on the host's shared rule; her bucket (unreadable) is the only home. */
async function dueDump(extra: Record<string, string> = { HOST_STORAGE_GB: "0.25" }) {
  const h = await harness(extra);
  await h.dumpWith("dmp_u", [{ id: "ast_u1", name: "IMG_1.MOV", mime: "video/quicktime", bytes: new Uint8Array(10) }]);
  h.db.raw.exec(`UPDATE dumps SET status = 'ready', kind = 'clips', ready_at = '${READY}' WHERE id = 'dmp_u'; UPDATE assets SET created_at = '2026-09-30T00:00:00.000Z', size_bytes = ${240 * 1024 ** 2}; INSERT INTO file_notices (dump_id, stage, batch_id, sent_at) VALUES ('dmp_u', '3', 'fnb_unsure01', '2026-10-02T00:00:00.000Z')`);
  await h.r2.FILES.delete("raw/dmp_u/ast_u1"); // not on the host: it lives only in her bucket
  return h;
}

describe("her saved storage cannot be read: every clean-up keeps", () => {
  it("the originals clean-up clears nothing, marks nothing gone, sends nothing, and says why on its light", async () => {
    const h = await dueDump();
    badRow(h);
    const e = await hydrate(h.env);
    expect(e.FILES_UNSURE).toBe("1");
    const r = await originalsRetention(e, LATE);
    expect(r).toMatchObject({ checked: 0, warned14: 0, warned3: 0, cleared_files: 0, cleared_dumps: 0 });
    expect(rawGone(h, "ast_u1")).toBeNull();
    expect(h.all("SELECT 1 FROM emails_sent")).toHaveLength(0);
    const light = h.one<{ light: string; note: string; fix_guide: string }>("SELECT light, note, fix_guide FROM health WHERE name = 'File clean-up'");
    expect(light).toMatchObject({ light: "yellow", fix_guide: "own-storage" });
    expect(light.note).toContain(STORAGE_UNSURE_WORDS);
  });

  it("control: with readable settings the same studio's due original IS cleared, so the guard is what held it", async () => {
    const h = await dueDump();
    expect((await originalsRetention(await hydrate(h.env), LATE)).cleared_files).toBe(1);
    expect(rawGone(h, "ast_u1")).not.toBeNull();
  });

  it("the budget clears nothing over the ceiling while unsure, and the Storage light still asks her to save the settings again", async () => {
    const h = await dueDump();
    badRow(h);
    const e = await hydrate(h.env);
    const r = await enforceBudget(e, LATE);
    expect(r).toMatchObject({ cleared: 0, enough: false });
    expect(rawGone(h, "ast_u1")).toBeNull();
    await storageHealth(e);
    expect(h.one<{ fix_guide: string; note: string }>("SELECT fix_guide, note FROM health WHERE name = 'Storage'")).toMatchObject({ fix_guide: "own-storage", note: expect.stringMatching(/could not be read/) });
  });

  it("control: readable settings over the same ceiling clear the original", async () => {
    const h = await dueDump();
    expect((await enforceBudget(await hydrate(h.env), LATE)).cleared).toBe(1);
    expect(rawGone(h, "ast_u1")).not.toBeNull();
  });

  it("the budget keeps the clip files too (a rejected clip) while unsure", async () => {
    const h = await dueDump();
    await h.cut("dmp_u", undefined, 1);
    h.db.raw.exec("UPDATE clips SET status = 'rejected', file_bytes = 300 * 1048576 WHERE dump_id = 'dmp_u'");
    badRow(h);
    expect((await enforceBudget(await hydrate(h.env), LATE)).cleared).toBe(0);
    expect(h.one<{ s: string; b: number }>("SELECT status AS s, file_bytes AS b FROM clips WHERE dump_id = 'dmp_u'")).toEqual({ s: "rejected", b: 300 * 1048576 });
  });

  it("the clip rules (drafts after 60 days and a week's warning) mark no clip file gone and start no warning, even with no host share", async () => {
    const h = await harness({ HOST_STORAGE_GB: "0" });
    await h.dumpWith("dmp_c", [{ id: "ast_c1", name: "IMG_1.MOV", mime: "video/quicktime" }]);
    await h.cut("dmp_c", undefined, 2);
    h.db.raw.exec(`UPDATE clips SET created_at = '2026-08-01T00:00:00.000Z', delete_warned_at = '2026-09-01T00:00:00.000Z' WHERE dump_id = 'dmp_c'`);
    badRow(h);
    const e = await hydrate(h.env);
    expect(e.FILES_UNSURE).toBe("1");
    expect(await clipFileRules(e, LATE)).toEqual({ posted: 0, drafts: 0, warned: 0 });
    expect(h.all("SELECT 1 FROM clips WHERE file_deleted_at IS NOT NULL OR status = 'deleted'")).toHaveLength(0);
  });

  it("control: the same old warned drafts are cleared once the settings read fine", async () => {
    const h = await harness({ HOST_STORAGE_GB: "0" });
    await h.dumpWith("dmp_c", [{ id: "ast_c1", name: "IMG_1.MOV", mime: "video/quicktime" }]);
    await h.cut("dmp_c", undefined, 2);
    h.db.raw.exec(`UPDATE clips SET created_at = '2026-08-01T00:00:00.000Z', delete_warned_at = '2026-09-01T00:00:00.000Z' WHERE dump_id = 'dmp_c'`);
    expect((await clipFileRules(await hydrate(h.env), LATE)).drafts).toBeGreaterThan(0);
  });

  it("the full-video clean-up reads nothing and deletes nothing while unsure", async () => {
    const boom = new Proxy({}, { get: () => { throw new Error("touched the database"); } });
    expect(await fullVideoRetention({ FILES_UNSURE: "1", DB: boom, FILES: boom } as unknown as Env, LATE)).toEqual({ deleted: 0 });
    await expect(fullVideoRetention({ DB: boom, FILES: boom } as unknown as Env, LATE)).rejects.toThrow("touched the database");
  });

  it("measuring never marks an original gone while unsure (kept from before)", async () => {
    const h = await dueDump();
    badRow(h);
    expect((await measureStorage(await hydrate(h.env), LATE)).gone).toBe(0);
    expect(rawGone(h, "ast_u1")).toBeNull();
  });

  it("a connections table that fails to answer (not a missing table) is unsure, never 'she has no storage'", async () => {
    const h = await harness({ HOST_STORAGE_GB: "0.25" });
    const failing = { ...h.env, DB: { prepare: () => { throw new Error("D1_ERROR: network connection lost"); } } } as unknown as Env;
    expect((await hydrate(failing)).FILES_UNSURE).toBe("1");
    const fresh = { ...h.env, DB: { prepare: () => { throw new Error("D1_ERROR: no such table: connections"); } } } as unknown as Env;
    expect((await hydrate(fresh)).FILES_UNSURE).toBeUndefined();
  });
});
