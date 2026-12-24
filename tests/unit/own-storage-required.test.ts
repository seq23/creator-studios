// Every studio keeps its files on its own storage (owner, 21 Dec 2026: "all studios should have to connect their own
// storage too. i dont want them on my storage cloudflare anymore"). What must hold with no storage connected:
//   - the address she types can never aim the Worker at an internal host (SSRF)
//   - files already on the host stay readable, and the clear-out never touches or speeds up on them
//   - every writer that makes a file says plainly what to connect and makes nothing; an unreadable setting says "unsure"
//   - the deploy path (registry, generated config) does not mind that sample1 and mercedes still have host files
import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { Hono } from "hono";
import type { Env, Vars } from "@worker/env";
import { fakeServices } from "@worker/env";
import { hydrate } from "@worker/lib/practice";
import { dispatchJob, FILE_JOBS } from "@worker/services/github";
import { enforceBudget, jobOutputRefusal, storageHold, storageReport, uploadRefusal } from "@worker/lib/storage";
import { originalsRetention } from "@worker/lib/retention";
import { OWN_STORAGE_NEEDED_WORDS, ownStorageConfig, STORAGE_UNSURE_WORDS } from "@worker/services/s3files";
import { voice } from "@worker/routes/voice";
import { premiumNarrate } from "@worker/lib/premiumVoice";
import { sqliteD1 } from "./helpers/sqlite-d1";
import { memoryR2 } from "./helpers/r2-memory";
import { ownerCookie } from "./helpers/owner-session";
import { harness } from "./helpers/studio-fix-env";

const keys = { access_key_id: "AKID", secret_access_key: "SECRET" };
const DAY = 86400_000;
const NONE = { HOST_STORAGE_GB: "0", FILES_PLACE: "none" } as const;

describe("the storage address cannot be aimed inside (SSRF)", () => {
  const bad = [
    "https://s3.us-west-004.backblazeb2.com:8443", // a port
    "https://" + "user:pw" + "@" + "s3.us-west-004.backblazeb2.com", // userinfo
    "https://s3.us-west-004.backblazeb2.com.evil.example",
    "https://evil.example/s3.us-west-004.backblazeb2.com",
    "https://s3.us-west-004.backblazeb2.com?x=1",
    "https://127.0.0.1",
    "https://[::1]",
    "https://0x7f000001",
    "https://2130706433",
    "https://metadata.google.internal",
    "https://169.254.169.254/latest/meta-data",
    "http://s3.us-west-004.backblazeb2.com", // not https
    "ftp://s3.us-west-004.backblazeb2.com",
    "https://localhost",
  ];
  for (const endpoint of bad) it(`refuses ${endpoint}`, () => expect(ownStorageConfig({ endpoint, bucket: "my-files", ...keys }).ok).toBe(false));
  it("refuses a bucket name that is an address or a path trick", () => {
    for (const bucket of ["127.0.0.1", "10.0.0.1", "a..b", "../x", "my files", "-bad", "UPPER"]) expect(ownStorageConfig({ endpoint: "s3.us-west-004.backblazeb2.com", bucket, ...keys }).ok, bucket).toBe(false);
  });
  it("accepts the Backblaze endpoint she is told to paste, and reads its region", () => {
    expect(ownStorageConfig({ endpoint: "s3.us-west-004.backblazeb2.com", bucket: "my-files", ...keys })).toMatchObject({ ok: true, cfg: { endpoint: "https://s3.us-west-004.backblazeb2.com", region: "us-west-004" } });
  });
});

describe("old host files stay readable and are never cleared faster", () => {
  it("with no storage connected the host's files still read (get, head, list), and the meter does not pretend they are gone", async () => {
    const h = await harness({ ...NONE });
    await h.r2.FILES.put("raw/dmp_old/ast_1", "old video");
    await h.r2.FILES.put("clips/clp_1/final.mp4", "old clip");
    const e = await hydrate(h.env);
    expect(e.FILES_PLACE).toBe("none");
    expect(new TextDecoder().decode(await (await e.FILES.get("raw/dmp_old/ast_1"))?.arrayBuffer())).toBe("old video");
    expect(await e.FILES.head("clips/clp_1/final.mp4")).not.toBeNull();
    expect((await e.FILES.list({ prefix: "raw/" })).objects.map((o) => o.key)).toEqual(["raw/dmp_old/ast_1"]);
    await expect(e.FILES.put("raw/dmp_new/x", "no")).rejects.toMatchObject({ name: "OwnStorageNeeded" });
    expect(await h.r2.FILES.head("raw/dmp_new/x")).toBeNull();
  });

  it("the clear-out and the budget delete nothing when no storage is connected, however old the file; with a host share the same file is cleared (negative control)", async () => {
    const READY = "2026-11-01T12:00:00.000Z";
    const make = async (extra: Record<string, string>) => {
      const h = await harness(extra);
      await h.dumpWith("dmp_s", [{ id: "ast_s1", name: "IMG_1.MOV", mime: "video/quicktime" }]);
      await h.cut("dmp_s", undefined, 2);
      h.db.raw.exec(`UPDATE dumps SET ready_at = '${READY}' WHERE id = 'dmp_s'; UPDATE jobs SET status = 'done' WHERE ref_id = 'dmp_s'; UPDATE assets SET created_at = '2026-10-31T12:00:00.000Z'`);
      return h;
    };
    const later = (d: number) => new Date(Date.parse(READY) + d * DAY);
    const none = await make({ ...NONE });
    expect(await none.r2.FILES.head("raw/dmp_s/ast_s1")).not.toBeNull();
    for (const d of [8, 30, 400]) expect(await originalsRetention(none.env, later(d)), `day ${d}`).toMatchObject({ cleared_files: 0 });
    await enforceBudget(none.env);
    expect(await none.r2.FILES.head("raw/dmp_s/ast_s1")).not.toBeNull();
    expect(none.one<{ n: number }>("SELECT COUNT(*) AS n FROM assets WHERE id = 'ast_s1' AND upload_status = 'uploaded'").n).toBe(1);
    const host = await make({ HOST_STORAGE_GB: "1.25", FILES_PLACE: "host" });
    await originalsRetention(host.env, later(4)); // heads-up
    expect(await originalsRetention(host.env, later(7))).toMatchObject({ cleared_files: 1 }); // the same file on a share clears on day 7: the checks above can fail
    expect(await host.r2.FILES.head("raw/dmp_s/ast_s1")).toBeNull();
  });
});

describe("every writer says what to connect and makes nothing", () => {
  it("each file-making job type is held with a failed jobs row and the plain words; others still start", async () => {
    const h = await harness({ ...NONE });
    for (const type of FILE_JOBS) {
      const r = await dispatchJob(h.env, type, "ref_1");
      expect(r, type).toMatchObject({ dispatched: false, error: OWN_STORAGE_NEEDED_WORDS });
      expect(h.one<{ status: string }>("SELECT status FROM jobs WHERE id = ?", r.jobId).status).toBe("failed");
    }
    const other = await dispatchJob(h.env, "research" as never, null);
    expect(other.dispatched).toBe(true);
    const connected = await harness({ HOST_STORAGE_GB: "0", FILES_PLACE: "own" });
    expect((await dispatchJob(connected.env, "cut", "ref_1")).dispatched).toBe(true);
  });

  it("unreadable storage settings are 'unsure', never 'none' and never fine: jobs, uploads, job output and holds all say so", async () => {
    const h = await harness({ ...NONE, FILES_UNSURE: "1" });
    expect(await dispatchJob(h.env, "cut", "ref_1")).toMatchObject({ dispatched: false, error: STORAGE_UNSURE_WORDS });
    expect(storageHold(h.env)).toBe(STORAGE_UNSURE_WORDS);
    expect(await uploadRefusal(h.env, 10)).toMatchObject({ status: 409, error: STORAGE_UNSURE_WORDS });
    expect(await jobOutputRefusal(h.env)).toMatch(/^STORAGE_UNSURE: /);
    expect(storageHold(harnessless("own"))).toBeNull();
    expect(storageHold(harnessless("host"))).toBeNull();
    expect(storageHold(harnessless("none"))).toBe(OWN_STORAGE_NEEDED_WORDS);
    expect((await storageReport(h.env)).place).toBe("none");
  });

  it("a voice over is refused with the words before anything is made; the paid voice is never called when there is nowhere to save it", async () => {
    const db = sqliteD1();
    const env = { DB: db.DB, FILES: memoryR2().FILES, OWNER_EMAIL: "owner@example.com", SESSION_SECRET: "s", SECRETS_KEY: "YcLVEjArFviauClfN6thsYumeyr3wqfUT9D2VnMNTm0=", FAKE_SERVICES: "1", AUTH_MODE: "code", PUBLIC_BASE_URL: "http://w.example", ...NONE } as unknown as Env;
    const app = new Hono<{ Bindings: Env; Variables: Vars }>();
    app.use("*", async (c, next) => {
      c.set("fake", fakeServices(c.env));
      c.set("user", { id: "usr_owner", email: "owner@example.com", role: "owner" } as Vars["user"]);
      await next();
    });
    app.route("/api/voice", voice);
    const res = await app.request("http://w.example/api/voice/narrations", { method: "POST", headers: { "content-type": "application/json", cookie: await ownerCookie(env) }, body: JSON.stringify({ script: "A sentence or two for the voice over." }) }, env);
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: OWN_STORAGE_NEEDED_WORDS, fix_guide: "own-storage" });
    expect((db.raw.prepare("SELECT COUNT(*) AS n FROM narrations").get() as { n: number }).n).toBe(0);
    await expect(premiumNarrate(env, "nar_1", "hello there", "voice_1")).rejects.toMatchObject({ name: "OwnStorageNeeded" });
  });

  it("the Worker answers a writer that hits a missing storage with 409 and the right words, never a 500", () => {
    const src = readFileSync("worker/index.ts", "utf8");
    expect(src).toMatch(/err\.name === "OwnStorageNeeded"\) return c\.json\(\{ error: c\.env\.FILES_UNSURE === "1" \? STORAGE_UNSURE_WORDS : OWN_STORAGE_NEEDED_WORDS, fix_guide: "own-storage" \}, 409\)/);
  });
});

describe("the deploy does not mind the files still on the host", () => {
  it("six registry entries are host share zero and one (sample1) is 1 GB, the generated config carries it, with the old host files untouched by any deploy step", () => {
    const cfg = readFileSync("wrangler.jsonc", "utf8");
    expect((cfg.match(/"HOST_STORAGE_GB": "0"/g) ?? []).length).toBe(6);
    expect((cfg.match(/"HOST_STORAGE_GB": "1"/g) ?? []).length).toBe(1);
    const deploy = readFileSync("scripts/studio.mjs", "utf8");
    expect(deploy).not.toMatch(/r2 object delete|r2 bucket delete|--remote.*DELETE FROM/i);
  });
});

describe("the Storage screen never says Filling up when nothing is connected", () => {
  it("heading at place none is Needs attention, not the light's word", () => {
    const src = readFileSync("app/components/StorageSection.tsx", "utf8");
    expect(src).toContain('d.place === "none" ? "Needs attention"');
  });
});

function harnessless(place: "own" | "host" | "none"): Env {
  return { FILES_PLACE: place, HOST_STORAGE_GB: "0" } as unknown as Env;
}
