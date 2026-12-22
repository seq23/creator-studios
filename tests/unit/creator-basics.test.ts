// Creator basics (21 Dec 2026, hostile review of a creator who does a little of everything):
// "How brands pay me" on the invoice, the Settings that hold it, Keep my originals, the YouTube
// category and the wording choice. Through the real Worker on an in-memory D1.
import { beforeEach, describe, expect, it } from "vitest";
import worker from "@worker/index";
import type { Env } from "@worker/env";
import { sqliteD1 } from "./helpers/sqlite-d1";
import { memoryR2 } from "./helpers/r2-memory";
import { ownerCookie } from "./helpers/owner-session";
// The cap is the promise in Settings ("600 letters"): written out here, never read from the code under test.
const PAY_HOW_MAX = 600;

const BASE = "https://studio.example";
const ASSETS = { fetch: async () => new Response("<!doctype html>", { headers: { "content-type": "text/html" } }) };
let env: Env;
let raw: ReturnType<typeof sqliteD1>["raw"];

function makeEnv(over: Partial<Env> = {}): Env {
  const d = sqliteD1();
  raw = d.raw;
  return {
    DB: d.DB, FILES: memoryR2().FILES, ASSETS, APP_NAME: "Demo Studio", OWNER_NAME: "", OWNER_EMAIL: "owner@studio.example", STUDIO_SLUG: "sample1",
    FAKE_SERVICES: "1", PUBLIC_BASE_URL: BASE, GITHUB_REPO: "", AUDIENCE_TIMEZONE: "America/Chicago", ENV_NAME: "dev", AUTH_MODE: "code", SESSION_SECRET: "s",
    SECRETS_KEY: "YcLVEjArFviauClfN6thsYumeyr3wqfUT9D2VnMNTm0=", JOB_SHARED_SECRET: "j", ...over,
  } as unknown as Env;
}
const req = async (method: string, p: string, body?: unknown) =>
  worker.fetch(new Request(`${BASE}${p}`, { method, headers: { cookie: await ownerCookie(env), "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) }), env, { waitUntil() {}, passThroughOnException() {} } as unknown as ExecutionContext);

beforeEach(() => { env = makeEnv(); });

function invoicedDeal(): string {
  raw.prepare("INSERT INTO brands (id, name) VALUES ('brd_1', 'Golden Hour')").run();
  raw.prepare("INSERT INTO deals (id, brand_id, stage, terms, invoice_number, invoiced_at, invoice_due_at) VALUES ('dl_1', 'brd_1', 'invoiced', ?, 'INV-0001', '2026-12-01T12:00:00.000Z', '2026-12-31T12:00:00.000Z')")
    .run(JSON.stringify({ fee: 500, deliverables: "2 TikTok videos" }));
  return "dl_1";
}

describe("invoice: how brands pay me", () => {
  it("empty: no brackets anywhere, asks her to add it, links to Settings", async () => {
    const id = invoicedDeal();
    const html = await (await req("GET", `/api/deals/deals/${id}/invoice`)).text();
    expect(html).not.toContain("[");
    expect(html).not.toContain("]");
    expect(html).toContain("Add how brands pay you");
    expect(html).toContain('href="/settings"');
    expect(html).not.toContain("How to pay");
  });
  it("filled: printed with line breaks, no ask, no brackets", async () => {
    const id = invoicedDeal();
    const r = await req("PATCH", "/api/settings", { pay_how: "Zelle: pay@studio.example\nBank: 1234" });
    expect(r.status).toBe(200);
    const html = await (await req("GET", `/api/deals/deals/${id}/invoice`)).text();
    expect(html).toContain("How to pay");
    expect(html).toContain("Zelle: pay@studio.example<br>Bank: 1234");
    expect(html).not.toContain("Add how brands pay you");
    expect(html).not.toContain("[add");
    expect(html).toContain("Print or save as PDF");
  });
  it("escaped: a script in the payment text is printed as text", async () => {
    const id = invoicedDeal();
    await req("PATCH", "/api/settings", { pay_how: '<script>alert(1)</script> "x" & y' });
    const html = await (await req("GET", `/api/deals/deals/${id}/invoice`)).text();
    expect(html).not.toContain("<script>alert");
    expect(html).toContain("&lt;script&gt;alert(1)&lt;/script&gt; &quot;x&quot; &amp; y");
  });
  it("cap: over the limit is refused with a plain 422 and nothing is saved or cut", async () => {
    const r = await req("PATCH", "/api/settings", { pay_how: "x".repeat(PAY_HOW_MAX + 1) });
    expect(r.status).toBe(422);
    expect(((await r.json()) as { error?: string }).error ?? "").toMatch(/600/);
    expect(((await (await req("GET", "/api/settings")).json()) as { pay_how: string }).pay_how).toBe("");
    expect((await req("PATCH", "/api/settings", { pay_how: "x".repeat(PAY_HOW_MAX) })).status).toBe(200);
    expect((await req("PATCH", "/api/settings", { pay_how: 42 })).status).toBe(422);
  });
  it("never logged: the saved event holds the setting's name, not her payment text", async () => {
    await req("PATCH", "/api/settings", { pay_how: "Sort code 99-88-77 account 12345678" });
    const rows = raw.prepare("SELECT kind, detail FROM events WHERE kind = 'settings.changed'").all() as { detail: string }[];
    expect(rows.length).toBeGreaterThan(0);
    expect(rows.map((x) => x.detail).join("|")).not.toContain("12345678");
  });
  it("a failed read of the setting never prints placeholder text: the invoice asks her", async () => {
    const id = invoicedDeal();
    raw.prepare("DELETE FROM settings WHERE key = 'pay_how'").run();
    const html = await (await req("GET", `/api/deals/deals/${id}/invoice`)).text();
    expect(html).toContain("Add how brands pay you");
    expect(html).not.toMatch(/\[add|here before sending/);
  });
});

describe("settings: Keep my originals, wording, YouTube category", () => {
  const get = async () => (await (await req("GET", "/api/settings")).json()) as Record<string, unknown>;
  it("defaults: Keep my originals ON, business words, category 26, nothing to pay yet", async () => {
    const s = await get();
    expect(s.keep_originals).toBe(true);
    expect(s.wording).toBe("business");
    expect(s.youtube_category).toBe("26");
    expect(s.pay_how).toBe("");
  });
  it("good values save and read back", async () => {
    const r = await req("PATCH", "/api/settings", { keep_originals: false, wording: "creator", youtube_category: "22" });
    expect(r.status).toBe(200);
    const s = await get();
    expect([s.keep_originals, s.wording, s.youtube_category]).toEqual([false, "creator", "22"]);
  });
  it("bad values are refused with a plain 422 and save nothing", async () => {
    for (const body of [{ keep_originals: "no" }, { wording: "pirate" }, { youtube_category: "9999" }, { youtube_category: null }, { youtube_category: 9999 }]) {
      const r = await req("PATCH", "/api/settings", body);
      expect(r.status).toBe(422);
    }
    const s = await get();
    expect([s.keep_originals, s.wording, s.youtube_category]).toEqual([true, "business", "26"]);
  });
  it("/api/me carries the wording so Start and the nav can use it", async () => {
    expect(((await (await req("GET", "/api/me")).json()) as { wording: string }).wording).toBe("business");
    await req("PATCH", "/api/settings", { wording: "creator" });
    expect(((await (await req("GET", "/api/me")).json()) as { wording: string }).wording).toBe("creator");
  });
  it("a stored odd wording reads as business", async () => {
    raw.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES ('wording', ?)").run(JSON.stringify("pirate"));
    expect(((await (await req("GET", "/api/me")).json()) as { wording: string }).wording).toBe("business");
  });
});
