// Creator Studio rebuild phase 5 (15 Dec 2026): clipping seen from the main studio and run as a
// business, each behind its own per-studio upgrade.
//  - clipsLink: the Clipping item in a studio whose own Clipping is off links to the clips studio the
//    registry names; the address comes from that studio's hostname, never written by hand.
//  - clipBusiness: a campaign from any marketplace added by its link (the written rights gate still
//    applies), the posted campaign clips with their views and her own Mark submitted, and an earnings
//    ledger of the payouts she records beside the estimate. Nothing reads a marketplace or submits for
//    her; the studio never holds or moves a payout; money not known is never $0.
// Integration tests go through the real Worker (worker/index.ts) on an in-memory D1.
import { beforeEach, describe, expect, it } from "vitest";
import worker from "@worker/index";
import type { Env } from "@worker/env";
import { sqliteD1 } from "./helpers/sqlite-d1";
import { memoryR2 } from "./helpers/r2-memory";
import { ownerCookie } from "./helpers/owner-session";
import { clipsLinkFor } from "@worker/lib/auth";
import { marketplaceOf, PAYOUT_LINE, recordPayout, SUBMIT_LINE } from "@worker/lib/clipBusiness";
import { ESTIMATE_LABEL } from "@shared/clipping";
import { parseUpgrades, UPGRADE_KEYS } from "@shared/upgrades";
// @ts-expect-error plain .mjs module
import { envBlock, loadRegistry, withClipsStudio, withUrls } from "../../scripts/studio.mjs";

const BASE = "https://studio.example";
const KEY = "YcLVEjArFviauClfN6thsYumeyr3wqfUT9D2VnMNTm0=";
const ASSETS = { fetch: async () => new Response("<!doctype html>", { headers: { "content-type": "text/html" } }) };
const ctx = { waitUntil() {}, passThroughOnException() {} } as unknown as ExecutionContext;
let env: Env;
let raw: ReturnType<typeof sqliteD1>["raw"];

const CLIPPING_ON = JSON.stringify({ on: true, running: true, doItForMe: false });

function makeEnv(over: Partial<Record<"CLIPPING" | "UPGRADES" | "CLIPS_STUDIO_URL", string>> = {}): Env {
  const d = sqliteD1();
  raw = d.raw;
  return {
    DB: d.DB,
    FILES: memoryR2().FILES,
    ASSETS,
    APP_NAME: "Demo Studio",
    OWNER_NAME: "",
    OWNER_EMAIL: "owner@studio.example",
    STUDIO_SLUG: "sample3",
    FAKE_SERVICES: "1",
    PUBLIC_BASE_URL: BASE,
    GITHUB_REPO: "",
    AUDIENCE_TIMEZONE: "America/Chicago",
    ENV_NAME: "dev",
    AUTH_MODE: "code",
    SESSION_SECRET: "s",
    SECRETS_KEY: KEY,
    JOB_SHARED_SECRET: "j",
    CLIPPING: CLIPPING_ON,
    UPGRADES: JSON.stringify({ clipBusiness: true }),
    ...over,
  } as unknown as Env;
}

const req = async (method: string, p: string, body?: unknown) =>
  worker.fetch(new Request(`${BASE}${p}`, { method, headers: { cookie: await ownerCookie(env), "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) }), env, ctx);
const json = async <T>(r: Response) => (await r.json()) as T;
const count = (table: string) => (raw.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n;

const BY_LINK = {
  campaign_url: "https://www.whop.com/brand/clip-campaign",
  source_url: "https://videos.example/long-talk",
  rate_per_1k: 2,
  rules_text: "Clips 30-60 s. Tag #ad.",
  rights_kind: "campaign_grant",
  rights_text: "The Brand grants you a limited, revocable, non-exclusive license to use that footage only to create and post",
  rights_url: "https://whop.com/brand/terms",
  disclosure: "#ad",
  platforms: ["tiktok", "instagram"],
};

/** A posted clip of a campaign, with the views read back (none when views is undefined). */
function postedClip(campaignId: string, postId: string, views?: number) {
  raw.exec(`INSERT OR IGNORE INTO dumps (id, door, status) VALUES ('dmp_c', 'new', 'ready');
    INSERT OR IGNORE INTO assets (id, dump_id, file_name, mime_type, size_bytes, r2_key, upload_status) VALUES ('ast_c', 'dmp_c', 'a.mp4', 'video/mp4', 1, 'raw/a.mp4', 'uploaded');`);
  raw
    .prepare("INSERT INTO clips (id, asset_id, dump_id, start_s, end_s, recipe, hook_text, caption, platforms, score, r2_key, status, campaign_id) VALUES (?, 'ast_c', 'dmp_c', 0, 30, 'talking_head', 'A hook', 'A caption', '[\"tiktok\"]', 0.5, ?, 'approved', ?)")
    .run(`clp_${postId}`, `clips/${postId}.mp4`, campaignId);
  raw.prepare("INSERT INTO posts (id, clip_id, platform, scheduled_at, status, posted_at, url) VALUES (?, ?, 'tiktok', '2026-12-08T00:00:00Z', 'posted', '2026-12-08T00:00:00Z', ?)").run(postId, `clp_${postId}`, `https://tiktok.example/${postId}`);
  if (views !== undefined) raw.prepare("INSERT INTO metrics (id, post_id, captured_at, views) VALUES (?, ?, '2026-12-09T10:00:00Z', ?)").run(`m_${postId}`, postId, views);
}

/** An own clip of hers, posted (not a campaign clip). */
function ownPosted(postId: string) {
  raw.exec(`INSERT OR IGNORE INTO dumps (id, door, status) VALUES ('dmp_o', 'new', 'ready');
    INSERT OR IGNORE INTO assets (id, dump_id, file_name, mime_type, size_bytes, r2_key, upload_status) VALUES ('ast_o', 'dmp_o', 'a.mp4', 'video/mp4', 1, 'raw/o.mp4', 'uploaded');`);
  raw.prepare("INSERT INTO clips (id, asset_id, dump_id, start_s, end_s, recipe, hook_text, caption, platforms, score, r2_key, status) VALUES (?, 'ast_o', 'dmp_o', 0, 30, 'talking_head', 'Own', 'Own', '[\"tiktok\"]', 0.5, 'clips/o.mp4', 'approved')").run(`clp_${postId}`);
  raw.prepare("INSERT INTO posts (id, clip_id, platform, scheduled_at, status, posted_at) VALUES (?, ?, 'tiktok', '2026-12-08T00:00:00Z', 'posted', '2026-12-08T00:00:00Z')").run(postId, `clp_${postId}`);
}

async function addByLink(over: Record<string, unknown> = {}): Promise<string> {
  const r = await req("POST", "/api/clipping/campaigns/link", { ...BY_LINK, ...over });
  expect(r.status).toBe(200);
  return (await json<{ id: string }>(r)).id;
}

describe("the clips studio a studio links to comes from the registry, never by hand (scripts/studio.mjs)", () => {
  const studio = (slug: string, extra: Record<string, unknown> = {}) => withUrls({ slug, hostname: `${slug}-studio.example.com`, ...extra });

  it("takes the clips studio's address from its hostname", () => {
    const [main] = withClipsStudio([studio("main", { clipsStudio: "clips" }), studio("clips", { clipping: { on: true } })]);
    expect(main.clipsStudioUrl).toBe("https://clips-studio.example.com");
  });

  it("refuses a clips studio that is missing, is the studio itself, or has Clipping off", () => {
    expect(() => withClipsStudio([studio("main", { clipsStudio: "nope" })])).toThrow(/not a studio/);
    expect(() => withClipsStudio([studio("main", { clipsStudio: "main", clipping: { on: true } })])).toThrow(/itself/);
    expect(() => withClipsStudio([studio("main", { clipsStudio: "clips" }), studio("clips")])).toThrow(/Clipping on/);
  });

  it("refuses an address written by hand", () => {
    expect(() => studio("main", { clipsStudioUrl: "https://elsewhere.example" })).toThrow(/clipsStudioUrl/);
  });

  it("a studio with no clipsStudio is left as it is, with an empty var", () => {
    const [s] = withClipsStudio([studio("solo")]);
    expect(s.clipsStudioUrl).toBeUndefined();
  });

  it("Porch & Party links to the host's clips studio; every other studio has none", () => {
    const { studios, themes } = loadRegistry();
    const vars = (slug: string) => (envBlock(studios.find((s: { slug: string }) => s.slug === slug), themes) as { vars: Record<string, string> }).vars;
    const clips = studios.find((s: { slug: string }) => s.slug === "clips");
    expect(vars("sample1").CLIPS_STUDIO_URL).toBe(clips.url);
    expect(vars("sample1").CLIPS_STUDIO_URL).toMatch(/^https:\/\//);
    for (const s of studios.filter((x: { slug: string }) => x.slug !== "sample1")) expect(vars(s.slug).CLIPS_STUDIO_URL).toBe("");
  });

  it("the upgrades: clipsLink is off everywhere (Porch & Party runs its own Clipping since 21 Dec 2026), clipBusiness is on in every studio", () => {
    expect(UPGRADE_KEYS).toEqual(expect.arrayContaining(["clipsLink", "clipBusiness"]));
    const { studios, themes } = loadRegistry();
    const up = (slug: string) => parseUpgrades((envBlock(studios.find((s: { slug: string }) => s.slug === slug), themes) as { vars: Record<string, string> }).vars.UPGRADES);
    for (const slug of ["sample1", "clips", "ashly", "hadiyah", "sample3", "sheila", "mercedes"]) {
      expect(up(slug).clipsLink, slug).toBe(false);
      expect(up(slug).clipBusiness, slug).toBe(true);
    }
  });
});

describe("clipsLinkFor: the link shows only with the upgrade, its own Clipping off and an https address", () => {
  const e = (UPGRADES: string, CLIPPING: string, CLIPS_STUDIO_URL?: string) => ({ UPGRADES, CLIPPING, CLIPS_STUDIO_URL }) as Pick<Env, "UPGRADES" | "CLIPPING" | "CLIPS_STUDIO_URL">;
  const on = JSON.stringify({ clipsLink: true });
  it("links to the clips studio's origin", () => {
    expect(clipsLinkFor(e(on, "", "https://clips-studio.example.com/anything?x=1"))).toEqual({ clipsLink: true, clipsStudioUrl: "https://clips-studio.example.com" });
  });
  it("never the replacing link without the upgrade or with its own Clipping on: only the address, for the one small link; nothing without a real https address", () => {
    expect(clipsLinkFor(e("", "", "https://clips-studio.example.com"))).toEqual({ clipsStudioUrl: "https://clips-studio.example.com" });
    expect(clipsLinkFor(e(on, CLIPPING_ON, "https://clips-studio.example.com"))).toEqual({ clipsStudioUrl: "https://clips-studio.example.com" });
    expect(clipsLinkFor(e(on, "", "http://clips-studio.example.com"))).toEqual({});
    expect(clipsLinkFor(e(on, "", "javascript:alert(1)"))).toEqual({});
    expect(clipsLinkFor(e(on, "", ""))).toEqual({});
    expect(clipsLinkFor(e(on, ""))).toEqual({});
  });
});

describe("/api/me tells the app about the link and the business tools", () => {
  it("a studio with the link and its own Clipping off", async () => {
    env = makeEnv({ CLIPPING: "", UPGRADES: JSON.stringify({ clipsLink: true }), CLIPS_STUDIO_URL: "https://clips-studio.example.com" });
    const me = await json<{ clipping: boolean; clipsLink?: boolean; clipsStudioUrl?: string; clipBusiness?: boolean }>(await req("GET", "/api/me"));
    expect(me.clipping).toBe(false);
    expect(me.clipsLink).toBe(true);
    expect(me.clipsStudioUrl).toBe("https://clips-studio.example.com");
    expect(me.clipBusiness).toBe(false);
  });
  it("the clips studio with the business tools", async () => {
    env = makeEnv();
    const me = await json<{ clipping: boolean; clipsLink?: boolean; clipBusiness?: boolean }>(await req("GET", "/api/me"));
    expect(me.clipping).toBe(true);
    expect(me.clipsLink).toBeUndefined();
    expect(me.clipBusiness).toBe(true);
  });
});

describe("marketplaceOf", () => {
  it("names the site of an https link, without www", () => {
    expect(marketplaceOf("https://www.Whop.com/x")).toBe("whop.com");
    expect(marketplaceOf(" https://contentrewards.example/c/1 ")).toBe("contentrewards.example");
  });
  it("nothing for a link that is not https", () => {
    for (const bad of ["http://whop.com/x", "whop.com/x", "javascript:alert(1)", "", null, 5, "https://localhost/x"]) expect(marketplaceOf(bad)).toBeNull();
  });
});

describe("a campaign from any marketplace, added by its link", () => {
  beforeEach(() => {
    env = makeEnv();
  });

  it("adds it with the marketplace named from the link, and reads nothing from that site", async () => {
    const id = await addByLink();
    const row = raw.prepare("SELECT name, marketplace, campaign_url, rights_kind FROM clip_campaigns WHERE id = ?").get(id) as Record<string, string>;
    expect(row).toEqual({ name: "whop.com campaign", marketplace: "whop.com", campaign_url: BY_LINK.campaign_url, rights_kind: "campaign_grant" });
  });

  it("keeps the name she typed", async () => {
    const id = await addByLink({ name: "Spring launch" });
    expect((raw.prepare("SELECT name FROM clip_campaigns WHERE id = ?").get(id) as { name: string }).name).toBe("Spring launch");
  });

  it("the same campaign is not added twice", async () => {
    await addByLink();
    const r = await req("POST", "/api/clipping/campaigns/link", BY_LINK);
    expect(r.status).toBe(422);
    expect((await json<{ error: string }>(r)).error).toMatch(/already on your list/);
    expect(count("clip_campaigns")).toBe(1);
  });

  it("the written rights gate still applies, and nothing is stored", async () => {
    const r = await req("POST", "/api/clipping/campaigns/link", { ...BY_LINK, rights_kind: undefined, rights_text: "" });
    expect(r.status).toBe(422);
    expect((await json<{ error: string }>(r)).error).toMatch(/rights/i);
    expect(count("clip_campaigns")).toBe(0);
  });

  it("refuses a link that is not https", async () => {
    const r = await req("POST", "/api/clipping/campaigns/link", { ...BY_LINK, campaign_url: "http://whop.com/x" });
    expect(r.status).toBe(422);
    expect((await json<{ error: string }>(r)).error).toMatch(/https/);
    expect(count("clip_campaigns")).toBe(0);
  });
});

describe("Submit: her posted campaign clips, and her own Mark submitted", () => {
  beforeEach(() => {
    env = makeEnv();
  });

  it("lists posted campaign clips with views read, unread as unknown, and says it never submits for her", async () => {
    const k = await addByLink();
    postedClip(k, "pst_a", 4000);
    postedClip(k, "pst_b");
    ownPosted("pst_own");
    const s = await json<{ note: string; rows: { post_id: string; views: number | null; read_at: string | null; status: string; marketplace: string; campaign_url: string }[] }>(await req("GET", "/api/clipping/submissions"));
    expect(s.note).toBe(SUBMIT_LINE);
    expect(s.rows.map((r) => r.post_id).sort()).toEqual(["pst_a", "pst_b"]);
    const a = s.rows.find((r) => r.post_id === "pst_a")!;
    const b = s.rows.find((r) => r.post_id === "pst_b")!;
    expect(a).toMatchObject({ views: 4000, status: "waiting", marketplace: "whop.com", campaign_url: BY_LINK.campaign_url });
    expect(a.read_at).toBe("2026-12-09T10:00:00Z");
    expect(b.views).toBeNull();
    expect(b.read_at).toBeNull();
  });

  it("Mark submitted, then Undo", async () => {
    const k = await addByLink();
    postedClip(k, "pst_a", 10);
    let r = await req("POST", "/api/clipping/submissions/pst_a", { status: "submitted" });
    expect(r.status).toBe(200);
    let row = raw.prepare("SELECT status, submitted_at, campaign_id FROM clip_submissions WHERE post_id = 'pst_a'").get() as { status: string; submitted_at: string | null; campaign_id: string };
    expect(row.status).toBe("submitted");
    expect(row.submitted_at).toBeTruthy();
    expect(row.campaign_id).toBe(k);
    r = await req("POST", "/api/clipping/submissions/pst_a", { status: "waiting" });
    expect(r.status).toBe(200);
    row = raw.prepare("SELECT status, submitted_at, campaign_id FROM clip_submissions WHERE post_id = 'pst_a'").get() as typeof row;
    expect(row.status).toBe("waiting");
    expect(row.submitted_at).toBeNull();
    expect(count("clip_submissions")).toBe(1);
    const s = await json<{ rows: { status: string }[] }>(await req("GET", "/api/clipping/submissions"));
    expect(s.rows[0].status).toBe("waiting");
  });

  it("refuses a post that is not a posted campaign clip, and a status that is not submitted or waiting", async () => {
    const k = await addByLink();
    postedClip(k, "pst_a");
    ownPosted("pst_own");
    expect((await req("POST", "/api/clipping/submissions/pst_own", { status: "submitted" })).status).toBe(404);
    expect((await req("POST", "/api/clipping/submissions/pst_nope", { status: "submitted" })).status).toBe(404);
    expect((await req("POST", "/api/clipping/submissions/pst_a", { status: "failed" })).status).toBe(422);
    expect(count("clip_submissions")).toBe(0);
  });
});

describe("the earnings ledger: payouts she records beside the estimate", () => {
  beforeEach(() => {
    env = makeEnv();
  });

  it("records a payout and shows it beside the estimate, with the payout line and the estimate label", async () => {
    const k = await addByLink();
    postedClip(k, "pst_a", 5000); // 5,000 views at $2 per 1,000 = $10 estimated
    const r = await req("POST", "/api/clipping/payouts", { campaign_id: k, amount_usd: "7.499", paid_on: "2026-12-10", note: "First payout" });
    expect(r.status).toBe(200);
    const l = await json<{ label: string; line: string; estimate: number | null; paid: number; unread: number; campaigns: { id: string; estimate: number | null; paid: number; payouts: { amount_usd: number; paid_on: string; note: string }[] }[] }>(await req("GET", "/api/clipping/ledger"));
    expect(l.label).toBe(ESTIMATE_LABEL);
    expect(l.line).toBe(PAYOUT_LINE);
    expect(l.line).toMatch(/never holds or moves a payout/);
    expect(l.estimate).toBe(10);
    expect(l.paid).toBe(7.5);
    expect(l.campaigns[0]).toMatchObject({ id: k, estimate: 10, paid: 7.5 });
    expect(l.campaigns[0].payouts).toEqual([expect.objectContaining({ amount_usd: 7.5, paid_on: "2026-12-10", note: "First payout" })]);
  });

  it("money not known is never $0: no rate gives an unknown estimate", async () => {
    const k = await addByLink({ rate_per_1k: null });
    postedClip(k, "pst_a", 5000);
    const l = await json<{ estimate: number | null; campaigns: { estimate: number | null }[] }>(await req("GET", "/api/clipping/ledger"));
    expect(l.estimate).toBeNull();
    expect(l.campaigns[0].estimate).toBeNull();
  });

  it("a TEST campaign is shown but never added into the totals", async () => {
    const real = await addByLink();
    const test = await addByLink({ campaign_url: "https://contentrewards.example/c/9", is_test: true });
    postedClip(real, "pst_r", 1000);
    postedClip(test, "pst_t", 9000);
    expect((await req("POST", "/api/clipping/payouts", { campaign_id: test, amount_usd: 50, paid_on: "2026-12-10" })).status).toBe(200);
    const l = await json<{ estimate: number | null; paid: number; campaigns: { id: string; is_test: boolean; estimate: number | null; paid: number }[] }>(await req("GET", "/api/clipping/ledger"));
    expect(l.campaigns).toHaveLength(2);
    expect(l.campaigns.find((c) => c.id === test)).toMatchObject({ is_test: true, estimate: 18, paid: 50 });
    expect(l.estimate).toBe(2);
    expect(l.paid).toBe(0);
  });

  it("refuses a payout of zero, too much, a day not yet come, a day that does not exist, or no campaign of hers", async () => {
    const k = await addByLink();
    const bad = [
      { campaign_id: k, amount_usd: 0, paid_on: "2026-12-10" },
      { campaign_id: k, amount_usd: -5, paid_on: "2026-12-10" },
      { campaign_id: k, amount_usd: 2_000_000, paid_on: "2026-12-10" },
      { campaign_id: k, amount_usd: "ten", paid_on: "2026-12-10" },
      { campaign_id: k, amount_usd: 5, paid_on: "2999-01-01" },
      { campaign_id: k, amount_usd: 5, paid_on: "2026-02-30" },
      { campaign_id: k, amount_usd: 5, paid_on: "12/10/2026" },
      { campaign_id: "cmp_nope", amount_usd: 5, paid_on: "2026-12-10" },
      { amount_usd: 5, paid_on: "2026-12-10" },
    ];
    for (const body of bad) expect((await req("POST", "/api/clipping/payouts", body)).status).toBe(422);
    expect(count("clip_payouts")).toBe(0);
  });

  it("a day in the future is refused against today's date", async () => {
    const k = await addByLink();
    expect(await recordPayout(env, { campaign_id: k, amount_usd: 5, paid_on: "2026-12-16" }, "2026-12-15")).toMatchObject({ ok: false });
    expect(await recordPayout(env, { campaign_id: k, amount_usd: 5, paid_on: "2026-12-15" }, "2026-12-15")).toMatchObject({ ok: true });
  });

  it("Take out removes a payout; taking out one that is gone says so", async () => {
    const k = await addByLink();
    const { id } = await json<{ id: string }>(await req("POST", "/api/clipping/payouts", { campaign_id: k, amount_usd: 5, paid_on: "2026-12-10" }));
    expect((await req("DELETE", `/api/clipping/payouts/${id}`)).status).toBe(200);
    expect(count("clip_payouts")).toBe(0);
    expect((await req("DELETE", `/api/clipping/payouts/${id}`)).status).toBe(404);
  });
});

describe("a studio without the clipBusiness upgrade sees nothing new", () => {
  it("every business route is refused, and nothing is stored", async () => {
    env = makeEnv({ UPGRADES: "" });
    const calls: [string, string, unknown?][] = [
      ["POST", "/api/clipping/campaigns/link", BY_LINK],
      ["GET", "/api/clipping/submissions"],
      ["POST", "/api/clipping/submissions/pst_a", { status: "submitted" }],
      ["GET", "/api/clipping/ledger"],
      ["POST", "/api/clipping/payouts", { campaign_id: "x", amount_usd: 5, paid_on: "2026-12-10" }],
      ["DELETE", "/api/clipping/payouts/pay_x"],
    ];
    for (const [m, p, b] of calls) {
      const r = await req(m, p, b);
      expect(r.status, `${m} ${p}`).toBe(404);
      expect((await json<{ error: string }>(r)).error).toMatch(/does not have campaign links/);
    }
    expect(count("clip_campaigns")).toBe(0);
    // The rest of Clipping works as before.
    expect((await req("GET", "/api/clipping")).status).toBe(200);
  });

  it("a studio without Clipping at all refuses them too", async () => {
    env = makeEnv({ CLIPPING: "" });
    expect((await req("GET", "/api/clipping/ledger")).status).toBe(404);
    expect((await req("POST", "/api/clipping/campaigns/link", BY_LINK)).status).toBe(404);
  });
});
