// Her originals' clean-up (owner, 20 Nov 2026): cleared RAW_RETENTION_DAYS after their clips are
// ready, emailed 14 and 3 days ahead with Download all / Keep them, a note when done; never a kept
// dump, never one still being cut, never unwarned (worker/domain/retention.ts, worker/lib/retention.ts).
// Since 21 Nov 2026 that is the rule for a studio's OWN storage (Settings → Storage); the host's shared
// storage rotates faster (tests/unit/host-storage.test.ts).
import { describe, expect, it } from "vitest";
import { Hono } from "hono";
import { clearDate, originalsToken, readOriginalsToken, retentionStep, type RetentionDump } from "@worker/domain/retention";
import { originalsRetention } from "@worker/lib/retention";
import { originals } from "@worker/routes/originals";
import { saveConnection } from "@worker/lib/connections";
import { RAW_RETENTION_DAYS } from "@shared/constants";
import { BASE_URL, harness } from "./helpers/studio-fix-env";
import { memoryR2 } from "./helpers/r2-memory";
import { StudioFiles } from "@worker/services/s3files";
import type { Env } from "@worker/env";

const DAY = 86400_000;
const READY = "2026-10-01T12:00:00.000Z";
const at = (days: number) => new Date(Date.parse(READY) + days * DAY);
const dump = (x: Partial<RetentionDump> = {}): RetentionDump => ({ id: "d", status: "ready", ready_at: READY, kept: 0, open_job: 0, sent14: null, sent3: null, ...x });

describe("the rule (pure)", () => {
  it("warns 14 days ahead, then 3 days ahead, then clears on the day", () => {
    expect(retentionStep(dump(), at(RAW_RETENTION_DAYS - 15)).do).toBe("none");
    expect(retentionStep(dump(), at(RAW_RETENTION_DAYS - 14))).toEqual({ do: "warn14", clears: at(RAW_RETENTION_DAYS).toISOString() });
    const sent14 = at(RAW_RETENTION_DAYS - 14).toISOString();
    expect(retentionStep(dump({ sent14 }), at(RAW_RETENTION_DAYS - 4)).do).toBe("none");
    expect(retentionStep(dump({ sent14 }), at(RAW_RETENTION_DAYS - 3)).do).toBe("warn3");
    const sent3 = at(RAW_RETENTION_DAYS - 3).toISOString();
    expect(retentionStep(dump({ sent14, sent3 }), at(RAW_RETENTION_DAYS - 0.5)).do).toBe("none");
    expect(retentionStep(dump({ sent14, sent3 }), at(RAW_RETENTION_DAYS))).toEqual({ do: "clear" });
  });

  it("a dump already past its day still gets the full 14 and 3 days from its first email", () => {
    const now = at(RAW_RETENTION_DAYS + 40);
    expect(retentionStep(dump(), now)).toEqual({ do: "warn14", clears: new Date(now.getTime() + 14 * DAY).toISOString() });
    const sent14 = now.toISOString();
    expect(retentionStep(dump({ sent14 }), new Date(now.getTime() + 10 * DAY)).do).toBe("none");
    expect(retentionStep(dump({ sent14 }), new Date(now.getTime() + 11 * DAY)).do).toBe("warn3");
    const sent3 = new Date(now.getTime() + 11 * DAY).toISOString();
    expect(retentionStep(dump({ sent14, sent3 }), new Date(now.getTime() + 13.9 * DAY)).do).toBe("none");
    expect(retentionStep(dump({ sent14, sent3 }), new Date(now.getTime() + 14 * DAY)).do).toBe("clear");
    // Never without the 3-day email, however late.
    expect(retentionStep(dump({ sent14 }), new Date(now.getTime() + 400 * DAY)).do).toBe("warn3");
  });

  it("never a kept dump, one still being cut, or one with a cut job open", () => {
    const late = at(RAW_RETENTION_DAYS + 100);
    const warned = { sent14: at(0).toISOString(), sent3: at(1).toISOString() };
    expect(retentionStep(dump({ ...warned }), late).do).toBe("clear");
    expect(retentionStep(dump({ ...warned, kept: 1 }), late)).toEqual({ do: "none", why: "kept" });
    expect(retentionStep(dump({ ...warned, open_job: 1 }), late)).toEqual({ do: "none", why: "open" });
    for (const status of ["uploading", "queued", "cutting", "failed"]) expect(retentionStep(dump({ ...warned, status }), late).do).toBe("none");
    expect(clearDate(dump({ kept: 1 }))).toBeNull();
  });
});

async function studio(extra = {}, keepMyOriginals = false) {
  // Her own storage: the 30-day rule with two emails and Keep. Keep my originals is ON by default (21 Dec 2026), so
  // the cases that prove the clearing turn it off first; the cases for the switch itself leave it on (keepMyOriginals).
  const h = await harness({ FILES_PLACE: "own", ...extra });
  if (!keepMyOriginals) h.db.raw.exec(`INSERT INTO settings (key, value) VALUES ('keep_originals', 'false')`);
  await h.dumpWith("dmp_r", [
    { id: "ast_r1", name: "IMG_1.MOV", mime: "video/quicktime", exif: 1 },
    { id: "ast_r2", name: "IMG_2.jpg", mime: "image/jpeg", exif: 1 },
  ]);
  await h.cut("dmp_r", undefined, 2);
  // The cut finished (the job callback marks it done; worker/crons/reapJobs.ts fails a stuck one).
  h.db.raw.exec(`UPDATE dumps SET ready_at = '${READY}' WHERE id = 'dmp_r'; UPDATE jobs SET status = 'done' WHERE ref_id = 'dmp_r'`);
  const page = new Hono().route("/originals", originals as unknown as Hono);
  const open = (p: string, method = "GET") => page.request(`${BASE_URL}${p}`, { method }, h.env);
  const emails = () => h.all<{ subject: string; ref_id: string }>("SELECT subject, ref_id FROM emails_sent WHERE kind = 'heads_up' ORDER BY sent_at, rowid");
  const stored = async () => [await h.r2.FILES.head("raw/dmp_r/ast_r1"), await h.r2.FILES.head("raw/dmp_r/ast_r2")].filter(Boolean).length;
  return { h, open, emails, stored };
}

describe("the daily clean-up on a real studio", () => {
  it("warns twice by email, the link downloads, then clears and says so; clips stay", async () => {
    const { h, open, emails, stored } = await studio();
    const clipsBefore = h.one<{ n: number }>("SELECT COUNT(*) AS n FROM clips WHERE dump_id = 'dmp_r' AND status != 'deleted'").n;
    expect((await originalsRetention(h.env, at(RAW_RETENTION_DAYS - 15))).warned14).toBe(0);
    const r14 = await originalsRetention(h.env, at(RAW_RETENTION_DAYS - 14));
    expect(r14).toMatchObject({ checked: 1, warned14: 1, cleared_files: 0 });
    expect(emails().map((e) => e.subject)).toEqual([expect.stringMatching(/^Your original files clear in 14 days \(/)]);
    // Once only.
    expect((await originalsRetention(h.env, at(RAW_RETENTION_DAYS - 13))).warned14).toBe(0);
    // The email's link: the files, a Download all, a Keep; each file downloads.
    const batch = emails()[0].ref_id;
    const link = `/originals/${await originalsToken(h.env.SESSION_SECRET, batch)}`;
    expect(await readOriginalsToken(h.env.SESSION_SECRET, link.split("/")[2])).toBe(batch);
    const pageHtml = await (await open(link)).text();
    expect(pageHtml).toContain("Download all");
    expect(pageHtml).toContain("IMG_1.MOV");
    expect(pageHtml).toContain("Keep them");
    expect(pageHtml).toContain(`Clears ${at(RAW_RETENTION_DAYS).toLocaleDateString("en-US", { weekday: "short", month: "short", day: "numeric", timeZone: "America/Chicago" })}`);
    const file = await open(`${link}/file/ast_r1`);
    expect(file.status).toBe(200);
    expect(file.headers.get("content-disposition")).toBe('attachment; filename="IMG_1.MOV"');
    expect((await file.arrayBuffer()).byteLength).toBe(100);
    // A forged link opens nothing.
    expect((await open(`/originals/${batch}.${"0".repeat(32)}`)).status).toBe(404);

    expect((await originalsRetention(h.env, at(RAW_RETENTION_DAYS - 3))).warned3).toBe(1);
    expect(emails()[1].subject).toMatch(/^Last reminder: /);
    expect((await originalsRetention(h.env, at(RAW_RETENTION_DAYS - 1))).cleared_files).toBe(0);
    expect(await stored()).toBe(2);
    const done = await originalsRetention(h.env, at(RAW_RETENTION_DAYS));
    expect(done).toMatchObject({ cleared_dumps: 1, cleared_files: 2, cleared_bytes: 0 });
    expect(await stored()).toBe(0);
    expect(emails()[2].subject).toBe("Your original files were cleared");
    expect(h.one<{ n: number }>("SELECT COUNT(*) AS n FROM assets WHERE dump_id = 'dmp_r' AND raw_deleted_at IS NOT NULL").n).toBe(2);
    expect(h.one<{ n: number }>("SELECT COUNT(*) AS n FROM clips WHERE dump_id = 'dmp_r' AND status != 'deleted'").n).toBe(clipsBefore);
    // Nothing more to do, no more emails.
    expect(await originalsRetention(h.env, at(RAW_RETENTION_DAYS + 30))).toMatchObject({ checked: 0, cleared_files: 0 });
    expect(emails()).toHaveLength(3);
    expect((await open(`${link}/file/ast_r1`)).status).toBe(404);
  });

  it("Keep them from the email link: never cleared", async () => {
    const { h, open, emails, stored } = await studio();
    await originalsRetention(h.env, at(RAW_RETENTION_DAYS - 14));
    const link = `/originals/${await originalsToken(h.env.SESSION_SECRET, emails()[0].ref_id)}`;
    expect((await open(`${link}/keep`, "POST")).status).toBe(200);
    expect(await (await open(link)).text()).toContain("These files will not be cleared");
    for (const d of [-3, 0, 30, 400]) await originalsRetention(h.env, at(RAW_RETENTION_DAYS + d));
    expect(await stored()).toBe(2);
    expect(emails()).toHaveLength(1);
  });

  it("a dump with a cut job running is never cleared", async () => {
    const { h, stored } = await studio();
    h.db.raw.exec(`INSERT INTO file_notices (dump_id, stage, batch_id, sent_at) VALUES ('dmp_r', '14', 'fnb_aaaaaaaa', '${at(0).toISOString()}'), ('dmp_r', '3', 'fnb_bbbbbbbb', '${at(1).toISOString()}')`);
    h.db.raw.exec("UPDATE jobs SET status = 'running' WHERE ref_id = 'dmp_r'");
    expect((await originalsRetention(h.env, at(RAW_RETENTION_DAYS + 5))).cleared_files).toBe(0);
    expect(await stored()).toBe(2);
    h.db.raw.exec("UPDATE jobs SET status = 'done' WHERE ref_id = 'dmp_r'");
    expect((await originalsRetention(h.env, at(RAW_RETENTION_DAYS + 5))).cleared_files).toBe(2);
  });

  it("digested studio: files stay while their last warning is still waiting to be emailed; they clear once it went", async () => {
    const { h, stored } = await studio({ UPGRADES: JSON.stringify({ emailDigest: true }) });
    await originalsRetention(h.env, at(RAW_RETENTION_DAYS - 14));
    expect((await originalsRetention(h.env, at(RAW_RETENTION_DAYS - 3))).warned3).toBe(1);
    // The 3-day one needs her before Monday; the 14-day one can wait for it.
    expect(h.all("SELECT urgent FROM digest_items WHERE kind = 'heads_up' ORDER BY rowid")).toEqual([{ urgent: 0 }, { urgent: 1 }]);
    expect((await originalsRetention(h.env, at(RAW_RETENTION_DAYS + 5))).cleared_files).toBe(0);
    expect(await stored()).toBe(2);
    h.db.raw.exec("UPDATE digest_items SET digest_id = 'dig_x' WHERE urgent = 1");
    expect((await originalsRetention(h.env, at(RAW_RETENTION_DAYS + 5))).cleared_files).toBe(2);
  });

  it("NAMED STOP: with no studio email nothing is warned or cleared, and the light says why", async () => {
    const { h, stored } = await studio({ FAKE_SERVICES: "0", PRACTICE: ["resend"] });
    const r = await originalsRetention(h.env, at(RAW_RETENTION_DAYS + 200));
    expect(r).toMatchObject({ paused: true, warned14: 0, cleared_files: 0 });
    expect(await stored()).toBe(2);
    expect(h.one<{ light: string; fix_guide: string }>("SELECT light, fix_guide FROM health WHERE name = 'File clean-up'")).toEqual({ light: "yellow", fix_guide: "setup-email" });
  });
});

describe("Keep my originals (Settings, on by default)", () => {
  it("on (never touched): her own storage is never warned about or cleared, however late", async () => {
    const { h, emails, stored } = await studio({}, true);
    for (const d of [-14, -3, 0, 1, 30, 400]) {
      const r = await originalsRetention(h.env, at(RAW_RETENTION_DAYS + d));
      expect(r).toMatchObject({ warned14: 0, warned3: 0, cleared_files: 0, cleared_dumps: 0 });
    }
    expect(await stored()).toBe(2);
    expect(emails()).toHaveLength(0);
    expect(h.one<{ n: number }>("SELECT COUNT(*) AS n FROM assets WHERE dump_id = 'dmp_r' AND raw_deleted_at IS NOT NULL").n).toBe(0);
  });
  it("turned off: the rule is back (warned, then cleared)", async () => {
    const { h, stored } = await studio({}, true);
    h.db.raw.exec(`INSERT INTO settings (key, value) VALUES ('keep_originals', 'false')`);
    expect((await originalsRetention(h.env, at(RAW_RETENTION_DAYS - 14))).warned14).toBe(1);
    await originalsRetention(h.env, at(RAW_RETENTION_DAYS - 3));
    expect((await originalsRetention(h.env, at(RAW_RETENTION_DAYS))).cleared_files).toBe(2);
    expect(await stored()).toBe(0);
  });
  it("an unreadable or odd value counts as on (retention only ever skips deletes)", async () => {
    const { h, stored } = await studio({}, true);
    h.db.raw.exec(`INSERT INTO settings (key, value) VALUES ('keep_originals', '"nope"')`);
    await originalsRetention(h.env, at(RAW_RETENTION_DAYS - 14));
    await originalsRetention(h.env, at(RAW_RETENTION_DAYS - 3));
    expect((await originalsRetention(h.env, at(RAW_RETENTION_DAYS))).cleared_files).toBe(0);
    expect(await stored()).toBe(2);
  });
  it("shared (host) storage is unchanged: it still clears with the switch on", async () => {
    const h = await harness({ FILES_PLACE: "host" });
    await h.dumpWith("dmp_r", [{ id: "ast_r1", name: "IMG_1.MOV", mime: "video/quicktime", exif: 1 }]);
    await h.cut("dmp_r", undefined, 1);
    h.db.raw.exec(`UPDATE dumps SET ready_at = '${READY}' WHERE id = 'dmp_r'; UPDATE jobs SET status = 'done' WHERE ref_id = 'dmp_r'`);
    // The switch is on (never touched), and the host's rule (14 days after upload at most) still clears.
    expect(h.all<{ key: string }>("SELECT key FROM settings WHERE key = 'keep_originals'")).toHaveLength(0);
    await originalsRetention(h.env, at(11));
    const r = await originalsRetention(h.env, at(30));
    expect(r.cleared_files).toBe(1);
    expect(await h.r2.FILES.head("raw/dmp_r/ast_r1")).toBeNull();
  });
});

// Where a file lives decides its rule, not when it was uploaded (the 302 engineering check, 22 Dec 2026): files
// uploaded before her storage was connected sat on the shared rule forever, so Move my files did not stop their clearing.
describe("files moved to her own storage follow her rule, whatever day they were uploaded", () => {
  const KEY = { endpoint: "https://0123456789abcdef0123456789abcdef.r2.cloudflarestorage.com", bucket: "her-bucket", access_key_id: "A", secret_access_key: "S" };
  async function connected(states: Record<string, string>) {
    const s = await studio({}, true); // Keep my originals ON
    s.h.db.raw.exec(`UPDATE assets SET created_at = '2020-01-01T00:00:00.000Z' WHERE dump_id = 'dmp_r'`); // uploaded long before her storage
    await saveConnection(s.h.env, "storage", JSON.stringify({ current: KEY, previous: [] }), "ok", { bucket: "her-bucket" });
    for (const [id, state] of Object.entries(states)) s.h.db.raw.exec(`INSERT INTO file_moves (key, size_bytes, state) VALUES ('raw/dmp_r/${id}', 1, '${state}')`);
    return s;
  }
  it("every original verified as moved: Keep my originals holds, nothing is warned about or cleared", async () => {
    const { h, emails, stored } = await connected({ ast_r1: "verified", ast_r2: "verified" });
    for (const d of [-14, -3, 0, 30, 400]) {
      expect(await originalsRetention(h.env, at(RAW_RETENTION_DAYS + d))).toMatchObject({ warned14: 0, warned3: 0, cleared_files: 0, cleared_dumps: 0 });
    }
    expect(await stored()).toBe(2);
    expect(emails()).toHaveLength(0);
  });
  it("one still on the old storage (copying, failed or not started): the dump keeps the shared rule, so it is not held back by Keep", async () => {
    const { h, stored } = await connected({ ast_r1: "verified", ast_r2: "copying" });
    let acted = 0;
    for (const d of [60, 61, 65, 70]) {
      const r = await originalsRetention(h.env, at(d));
      acted += r.warned14 + r.warned3 + r.cleared_files;
    }
    expect(acted).toBeGreaterThan(0); // warned or cleared: Keep never held it, it still lives on the host
    expect(await stored()).toBeLessThan(2);
  });
  it("the shared rule only ever clears the HOST copy: a verified file in her bucket survives with Keep on, whatever its upload mate is doing", async () => {
    const { h, stored } = await connected({ ast_r1: "verified", ast_r2: "copying" });
    const her = memoryR2();
    await her.FILES.put("raw/dmp_r/ast_r1", new Uint8Array(100)); // the verified copy, in HER bucket
    await her.FILES.put("raw/dmp_r/ast_r2", new Uint8Array(40)); // a half-copied one, also hers
    const env = { ...h.env, FILES: new StudioFiles({ write: her.FILES, own: true, host: h.r2.FILES, readOnly: [] }) as unknown as R2Bucket } as Env;
    let cleared = 0;
    for (const d of [60, 61, 65, 70]) cleared += (await originalsRetention(env, at(d))).cleared_files;
    expect(cleared).toBe(1); // only the one still on the host
    expect(await her.FILES.head("raw/dmp_r/ast_r1")).not.toBeNull(); // her verified copy: untouched
    expect(await her.FILES.head("raw/dmp_r/ast_r2")).not.toBeNull(); // her bucket is never touched by the host's rule
    expect(await h.r2.FILES.head("raw/dmp_r/ast_r1")).not.toBeNull(); // a verified file is not cleared from the host either (not cleared at all)
    expect(await h.r2.FILES.head("raw/dmp_r/ast_r2")).toBeNull(); // the host's own copy of the unmoved one follows the host's rule
    expect(h.one<{ raw_deleted_at: string | null }>("SELECT raw_deleted_at FROM assets WHERE id = 'ast_r1'").raw_deleted_at).toBeNull();
    expect(await stored()).toBe(1);
  });
});
