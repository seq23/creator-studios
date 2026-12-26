// The content engine's plan check (engine/src/plan.ts): every committed plan passes, and each hard
// rule refuses the piece that breaks it: no prices, real-only formats never take an AI scene, reels
// never silent, the request link in every caption, no bare "Made with AI" caption line on engine
// pieces (risk R-END-03 filler exception; the photo note's sentence is allowed, 24 Nov 2026), "our
// real setup" never over an AI scene, the posting window, no picture in two neighbouring pieces, and
// her service mix on a plan that asks for it (20 Nov 2026).
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import { BUFFER_FREE_PLAN_POSTS_PER_CHANNEL } from "@shared/constants";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { NEVER_USE, SHOWS, aiScene, localToUtc, validatePlan, type Plan, type PlanPiece, type Shows } from "../../engine/src/plan";
import { FORMATS } from "../../engine/src/library";
import { PHOTO_NOTE } from "../../engine/src/brand";
// @ts-expect-error plain .mjs script with no types
import { approvalMismatch, shownOf } from "../../engine/approved.mjs";
// @ts-expect-error plain .mjs script with no types
import { ACCOUNT_CEILING, ENGINE_NEURON_CAP, MODELS, accountsFrom, fits, usedToday } from "../../engine/imagine.mjs";

const PLANS = path.resolve(__dirname, "..", "..", "engine", "plans");
const planFile = (f: string) => JSON.parse(readFileSync(path.join(PLANS, f), "utf8")) as Plan;
/** Every plan in the folder, so a new one cannot be committed without these checks running on it. */
const COMMITTED = readdirSync(PLANS)
  .filter((f) => f.endsWith(".json"))
  .sort();
const committed = planFile("pnp-2026-11-21.json");
const december = planFile("pnp-2026-12-05.json");
const BEFORE = Date.parse("2026-11-20T12:00:00.000Z");
const byTime = (p: Plan) => [...p.pieces].sort((a, b) => a.at.localeCompare(b.at));
/** An hour before a plan's first piece: each plan is checked as it was written, not as it ages. */
const before = (p: Plan) => Date.parse(localToUtc(byTime(p)[0].at, p.tz)) - 3_600_000;
/** The Monday of a local date, as the studio's weekly cap counts weeks (worker/domain/slotting.ts). */
const mondayOf = (at: string): string => {
  const d = new Date(`${at.slice(0, 10)}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() - ((d.getUTCDay() + 6) % 7));
  return d.toISOString().slice(0, 10);
};
const generatedButUnused = (p: Plan): string[] => {
  const used = new Set(p.pieces.flatMap((x) => x.pics.map((y) => y.src)).filter((s) => s.startsWith("gen:")).map((s) => s.slice(4)));
  const refs = new Set(Object.values(p.generate ?? {}).flatMap((e) => (typeof e === "object" && e.ref ? [e.ref] : [])));
  return Object.keys(p.generate ?? {}).filter((f) => !used.has(f) && !refs.has(f));
};

const base = (over: Partial<PlanPiece> = {}): PlanPiece => ({
  id: "test-piece",
  format: "pov",
  at: "2026-11-21 18:30",
  platforms: ["tiktok"],
  music: "slow-glow",
  pics: [{ src: "ai:porch/x.webp" }],
  hook: "POV: the porch is done",
  lines: ["One form"],
  captions: { tiktok: "Tell us the date. porchandparty901.com/request" },
  ...over,
});
const plan = (pieces: PlanPiece[]): Plan => ({ studio: "sample1", brand: "pnp", tz: "America/Chicago", window: [17, 21], cta: "porchandparty901.com/request", pieces });

// Three pieces failed their second review on 20 Nov 2026 and were dropped from the plan, not forced
// (engine/README.md): the countdown and wait-for-it reels (22 Nov, 2 Dec) and the 1 Dec baby-shower set.
const DROPPED_FORMATS = new Set(["countdown", "wait-for-it"]);
describe("every committed plan", () => {
  it("is one of the plans these checks know about", () => {
    expect(COMMITTED).toEqual(["pnp-2026-11-21.json", "pnp-2026-12-05.json", "pnp-2027-01.json"]);
  });
  it.each(COMMITTED)("%s passes every hard rule", (f) => {
    const p = planFile(f);
    expect(validatePlan(p, before(p))).toEqual([]);
  });
  it.each(COMMITTED)("%s makes no picture it never uses", (f) => {
    expect(generatedButUnused(planFile(f))).toEqual([]);
  });
  it("keeps every channel within Porch & Party's Buffer plan (the free plan's limit) a week, all plans counted together", () => {
    const load = new Map<string, number>();
    for (const f of COMMITTED) {
      for (const piece of planFile(f).pieces) {
        for (const pl of piece.platforms) {
          const k = `${pl} week of ${mondayOf(piece.at)}`;
          load.set(k, (load.get(k) ?? 0) + 1);
        }
      }
    }
    expect([...load].filter(([, n]) => n > BUFFER_FREE_PLAN_POSTS_PER_CHANNEL)).toEqual([]);
  });
});

describe("the November plan", () => {
  it("uses every format but the two dropped ones, and starts Sat 21 Nov in the Memphis evening", () => {
    expect(new Set(committed.pieces.map((p) => p.format))).toEqual(new Set(FORMATS.map((f) => f.id).filter((f) => !DROPPED_FORMATS.has(f))));
    expect(localToUtc(byTime(committed)[0].at, committed.tz)).toBe("2026-11-22T00:30:00.000Z");
  });
  it("covers two weeks with one reel a day, except the two days whose reel was dropped", () => {
    const reelDays = [...new Set(committed.pieces.filter((p) => p.format !== "carousel").map((p) => p.at.slice(0, 10)))].sort();
    const want = Array.from({ length: 14 }, (_, i) => new Date(Date.UTC(2026, 10, 21 + i)).toISOString().slice(0, 10)).filter((d) => d !== "2026-11-22" && d !== "2026-12-02");
    expect(reelDays).toEqual(want);
  });
});

// The December calendar was empty from 30 Nov and the November plan stops on 4 Dec (her call
// 23 Nov 2026, owner open loop olp_m84qabp137xc5w7x). This plan is the first half, 5-17 Dec.
describe("the December plan", () => {
  it("starts the day the November plan runs out and gives every day to 17 Dec a reel", () => {
    expect(byTime(committed).at(-1)?.at.slice(0, 10)).toBe("2026-12-04");
    const reelDays = [...new Set(december.pieces.filter((p) => p.format !== "carousel").map((p) => p.at.slice(0, 10)))].sort();
    const want = Array.from({ length: 13 }, (_, i) => new Date(Date.UTC(2026, 11, 5 + i)).toISOString().slice(0, 10));
    expect(reelDays).toEqual(want);
  });
  it("asks for the service-mix check and tags every piece (20 Nov 2026)", () => {
    expect(december.mix).toBe(true);
    expect(december.pieces.filter((p) => !p.shows || !SHOWS.includes(p.shows))).toEqual([]);
  });
  it("sells the Christmas porch only while the season is open (setups close mid-December)", () => {
    const porch = december.pieces.filter((p) => p.shows === "porch").map((p) => p.at.slice(0, 10)).sort();
    expect(porch.length).toBeGreaterThan(0);
    expect(porch.filter((d) => d > "2026-12-15")).toEqual([]);
  });
  it("goes to Instagram every time: the only channel that has produced a request", () => {
    expect(december.pieces.filter((p) => !p.platforms.includes("instagram"))).toEqual([]);
  });
});

describe("hard rules", () => {
  it("accepts a clean piece", () => expect(validatePlan(plan([base()]), BEFORE)).toEqual([]));
  it("no prices on screen or in captions", () => {
    expect(validatePlan(plan([base({ hook: "Porches from $350" })]), BEFORE).join()).toMatch(/no prices/);
    expect(validatePlan(plan([base({ captions: { tiktok: "Only $350. porchandparty901.com/request" } })]), BEFORE).join()).toMatch(/no prices/);
  });
  it("her seven never-use photos (24 Nov 2026) are refused under any prefix; her porch picks pass", () => {
    expect(NEVER_USE.length).toBe(7);
    for (const f of NEVER_USE) for (const k of ["ai", "real", "gen"]) expect(validatePlan(plan([base({ pics: [{ src: `${k}:${f}` }] })]), BEFORE).join()).toMatch(/never to use/);
    expect(validatePlan(plan([base({ pics: [{ src: "ai:porch/bartlett-small-front-porch-styling-under-500.jpg" }] })]), BEFORE)).toEqual([]);
    expect(committed.pieces.flatMap((p) => p.pics).filter((x) => NEVER_USE.includes(x.src.slice(x.src.indexOf(":") + 1)))).toEqual([]);
  });
  it('"Connect Four" (Hasbro) is refused on screen and in captions; "giant four-in-a-row" passes', () => {
    expect(validatePlan(plan([base({ hook: "Cornhole or Giant Connect Four?" })]), BEFORE).join()).toMatch(/Hasbro/);
    expect(validatePlan(plan([base({ pics: [{ src: "ai:porch/x.webp", label: "connect-4" }] })]), BEFORE).join()).toMatch(/Hasbro/);
    expect(validatePlan(plan([base({ captions: { tiktok: "Giant Connect 4 for the yard. porchandparty901.com/request" } })]), BEFORE).join()).toMatch(/Hasbro/);
    expect(validatePlan(plan([base({ hook: "Cornhole or giant four-in-a-row?" })]), BEFORE)).toEqual([]);
  });
  it("a real-work format never takes an AI scene", () => {
    const pics = [1, 2, 3, 4].map((i) => ({ src: `real:p${i}.jpg` }));
    expect(validatePlan(plan([base({ format: "real-montage", lines: [], pics })]), BEFORE)).toEqual([]);
    expect(validatePlan(plan([base({ format: "real-montage", lines: [], pics: [...pics.slice(0, 3), { src: "ai:x.webp" }] })]), BEFORE).join()).toMatch(/real photos only/);
  });
  it("a reel is never silent; every caption carries the request link and no bare 'Made with AI' line", () => {
    expect(validatePlan(plan([base({ music: undefined })]), BEFORE).join()).toMatch(/silent/);
    expect(validatePlan(plan([base({ captions: { tiktok: "Tell us the date." } })]), BEFORE).join()).toMatch(/must carry/);
    for (const tail of ["Made with AI", "made with ai.", "—\nMade with AI", "- Made with AI ✨"]) {
      expect(validatePlan(plan([base({ captions: { tiktok: `Idea. porchandparty901.com/request\n\n${tail}` } })]), BEFORE).join(), tail).toMatch(/Made with AI/);
    }
  });
  it("the photo note's own sentence may sit in a caption (24 Nov 2026)", () => {
    expect(validatePlan(plan([base({ captions: { tiktok: `Idea for your porch. porchandparty901.com/request\n\n${PHOTO_NOTE}.` } })]), BEFORE)).toEqual([]);
  });
  it("'our real setup' is for our own jobs: refused over an AI scene, fine over real photos", () => {
    const realPics = [{ src: "real:hotel-1.jpg" }, { src: "real:shower-1.jpg" }];
    const says = "Our real setup from last weekend. porchandparty901.com/request";
    // caption, hook, line and end line over a piece with an AI scene (ai: and gen: alike)
    expect(validatePlan(plan([base({ captions: { tiktok: says } })]), BEFORE).join()).toMatch(/caption calls an AI scene our real setup/);
    expect(validatePlan(plan([base({ captions: { tiktok: "Our real set-up. porchandparty901.com/request" } })]), BEFORE).join()).toMatch(/our real setup/);
    expect(validatePlan(plan([base({ hook: "Our real setup" })]), BEFORE).join()).toMatch(/on-screen words call an AI scene/);
    expect(validatePlan(plan([base({ lines: ["Real setups, Memphis"] })]), BEFORE).join()).toMatch(/on-screen words call an AI scene/);
    expect(validatePlan(plan([base({ endLine: "Our real setup" })]), BEFORE).join()).toMatch(/on-screen words call an AI scene/);
    const mixed = base({ format: "carousel", lines: [], music: undefined, pics: [{ src: "real:hotel-1.jpg", label: "Our real setup" }, { src: "ai:porch/x.webp", label: "Our real setup" }] });
    expect(validatePlan(plan([mixed]), BEFORE).join()).toMatch(/on-screen words call an AI scene/);
    // the same words over our own photos pass; a real photo's own label may say it in a mixed set
    expect(validatePlan(plan([base({ pics: realPics, hook: "Our real setup", captions: { tiktok: says } })]), BEFORE)).toEqual([]);
    const labelled = base({ format: "carousel", lines: [], music: undefined, pics: [{ src: "real:hotel-1.jpg", label: "Our real setup" }, { src: "ai:porch/x.webp", label: "What we can set up for you" }] });
    expect(validatePlan(plan([labelled]), BEFORE)).toEqual([]);
  });
  it("posts only inside the window and in the future", () => {
    expect(validatePlan(plan([base({ at: "2026-11-21 11:00" })]), BEFORE).join()).toMatch(/window/);
    expect(validatePlan(plan([base({ at: "2026-11-19 18:30" })]), BEFORE).join()).toMatch(/future/);
  });
  it("no picture in two neighbouring pieces", () => {
    const a = base({ id: "piece-a", at: "2026-11-21 18:30" });
    const b = base({ id: "piece-b", at: "2026-11-22 18:30" });
    expect(validatePlan(plan([a, b]), BEFORE).join()).toMatch(/repeats ai:porch\/x.webp/);
  });
  it("one real setup at most once a week across pieces (other shots of it count)", () => {
    const a = base({ id: "piece-a", at: "2026-11-21 18:30", pics: [{ src: "real:hotel-28-balloons-1.png" }] });
    const c = base({ id: "piece-c", at: "2026-11-22 18:30" });
    const near = base({ id: "piece-b", at: "2026-11-23 18:30", pics: [{ src: "real:hotel-28-balloons-2.png" }] });
    const week = base({ id: "piece-b", at: "2026-11-28 18:30", pics: [{ src: "real:hotel-28-balloons-2.png" }] });
    expect(validatePlan(plan([a, c, near]), BEFORE).join()).toMatch(/real setup "hotel-28-balloons" was in piece-a/);
    expect(validatePlan(plan([a, c, week]), BEFORE)).toEqual([]);
  });
  it("marks a piece with any AI picture as an AI scene (TikTok's switch), a real-only piece not", () => {
    expect(aiScene(base())).toBe(true);
    expect(aiScene(base({ pics: [{ src: "real:a.jpg" }] }))).toBe(false);
  });

  // Her service mix (20 Nov 2026). A piece a day from Sat 21 Nov, each with its own picture so only
  // the mix rule can speak. The order of the tags is the order they post in.
  const mixed = (tags: (Shows | undefined)[], mix = true): Plan => ({
    ...plan(
      tags.map((shows, i) => base({ id: `mix-${i}`, at: `2026-11-${21 + i} 18:30`, shows, pics: [{ src: `ai:porch/m${i}.webp` }] })),
    ),
    mix,
  });
  const SEVEN: Shows[] = ["porch", "romantic", "celebration", "event", "porch", "other", "romantic"];
  it("a mixed plan with her variety in every seven passes", () => {
    expect(validatePlan(mixed(SEVEN), BEFORE)).toEqual([]);
    // eight pieces: both windows (mix-0..mix-6 and mix-1..mix-7) still hold
    expect(validatePlan(mixed([...SEVEN, "celebration"]), BEFORE)).toEqual([]);
  });
  it("refuses a third porch piece in seven", () => {
    const three: Shows[] = ["porch", "porch", "romantic", "celebration", "event", "porch", "other"];
    expect(validatePlan(mixed(three), BEFORE).join()).toMatch(/mix-0\.\.mix-6: 3 of these 7 pieces are porch decor, at most 2/);
  });
  it("refuses a seven that is missing a romantic, a celebration or an event piece", () => {
    for (const miss of ["romantic", "celebration", "event"] as Shows[]) {
      const tags = SEVEN.map((t) => (t === miss ? "other" : t)) as Shows[];
      expect(validatePlan(mixed(tags), BEFORE).join(), miss).toMatch(new RegExp(`no ${miss} piece in these 7`));
    }
  });
  it("catches a window that goes short later in the plan, not just the first seven", () => {
    // mix-0..mix-6 is her mix; mix-1..mix-7 drops the only event and is refused
    const tags: Shows[] = ["event", "porch", "romantic", "celebration", "other", "porch", "romantic", "other"];
    expect(validatePlan(mixed(tags.slice(0, 7)), BEFORE)).toEqual([]);
    expect(validatePlan(mixed(tags), BEFORE).join()).toMatch(/mix-1\.\.mix-7: no event piece in these 7/);
  });
  it("a plan shorter than seven pieces is still checked, over all of it", () => {
    expect(validatePlan(mixed(["porch", "porch", "porch"]), BEFORE).join()).toMatch(/mix-0\.\.mix-2: 3 of these 3 pieces are porch decor/);
    expect(validatePlan(mixed(["porch", "romantic", "celebration", "event"]), BEFORE)).toEqual([]);
  });
  it("a plan that asks for the mix check needs a real shows tag on every piece", () => {
    expect(validatePlan(mixed([...SEVEN.slice(0, 6), undefined]), BEFORE).join()).toMatch(/mix-6: shows must be one of porch, romantic, celebration, event, other/);
    const bad = SEVEN.map((t, i) => (i === 6 ? ("proposal" as unknown as Shows) : t));
    expect(validatePlan(mixed(bad), BEFORE).join()).toMatch(/mix-6: shows must be one of/);
  });
  it("a romantic scene never asks the picture model for a candle alight (LED only, 8 Nov 2026)", () => {
    const romantic = (prompt: string): Plan => ({
      ...plan([base({ id: "mix-0", shows: "romantic", pics: [{ src: "gen:table.jpg" }] })]),
      mix: false,
      generate: { "table.jpg": prompt },
    });
    for (const bad of ["two brass candlesticks with lit cream tapers", "a brass lantern with a lit white pillar candle", "a candle, lit, on the nightstand"]) {
      expect(validatePlan(romantic(bad), BEFORE).join(), bad).toMatch(/table\.jpg asks for a candle alight/);
    }
    // how a lit-looking LED and an unlit taper are written, and a lit room with a candle in another sentence
    for (const ok of ["nine LED pillar candles with steady warm flames", "two brass candlesticks with unlit cream tapers", "A softly lit room. An unlit candle sits on the table."]) {
      expect(validatePlan(romantic(ok), BEFORE), ok).toEqual([]);
    }
    // a porch lantern outdoors is settled, so a porch piece is not in scope
    const porch: Plan = { ...romantic("a brass lantern with a lit white pillar candle"), pieces: [base({ id: "mix-0", shows: "porch", pics: [{ src: "gen:table.jpg" }] })] };
    expect(validatePlan(porch, BEFORE)).toEqual([]);
  });
  it("without the mix flag, shows is not required and the mix is not checked (the November plan)", () => {
    expect(validatePlan(mixed([undefined, undefined, undefined], false), BEFORE)).toEqual([]);
    expect(validatePlan(mixed(["porch", "porch", "porch", "porch"], false), BEFORE)).toEqual([]);
    expect(committed.mix).toBeUndefined();
    expect(committed.pieces.some((p) => p.shows)).toBe(false);
  });
});

describe("new scenes on Workers AI (engine/imagine.mjs): metered, fail closed", () => {
  it("a gen: picture needs its prompt in the plan, and counts as an AI scene", () => {
    const p = base({ pics: [{ src: "gen:porch.jpg" }] });
    expect(validatePlan(plan([p]), BEFORE).join()).toMatch(/no prompt/);
    expect(validatePlan({ ...plan([p]), generate: { "porch.jpg": "a porch" } }, BEFORE)).toEqual([]);
    expect(aiScene(p)).toBe(true);
  });
  it("usage that cannot be read makes nothing", async () => {
    expect(await usedToday({ account: "a", token: "t", fetchImpl: async () => new Response("{}", { status: 403 }) })).toBeNull();
    expect(await usedToday({ account: "a", token: "t", fetchImpl: async () => { throw new Error("offline"); } })).toBeNull();
  });
  it("stops at the engine's 1,500 neurons a day and before the account passes 9,000", async () => {
    const used = await usedToday({ account: "a", token: "t", fetchImpl: async () => new Response(JSON.stringify({ data: { viewer: { accounts: [{ aiInferenceAdaptiveGroups: [{ sum: { totalNeurons: 1400 }, dimensions: { modelId: "@cf/black-forest-labs/flux-2-klein-9b" } }, { sum: { totalNeurons: 3000 }, dimensions: { modelId: "@cf/other" } }] }] } } })) });
    expect(used).toEqual({ mine: 1400, all: 4400 });
    expect(ENGINE_NEURON_CAP).toBe(1500);
    expect(fits(used, 0, 150)).toBe(false);
    expect(fits({ mine: 0, all: 0 }, 1400, 150)).toBe(false); // this run's own calls count before analytics catches up
    expect(fits({ mine: 100, all: ACCOUNT_CEILING - 100 }, 0, 150)).toBe(false);
    expect(fits({ mine: 100, all: 2000 }, 0, 150)).toBe(true);
    // FLUX.2 klein 9B measured ~1,705 a picture: it never fits the engine's day
    expect(fits({ mine: 0, all: 0 }, 0, MODELS["@cf/black-forest-labs/flux-2-klein-9b"].worst)).toBe(false);
  });
  it("falls back to the second, engine-only account, which still stops before 9,000", () => {
    expect(accountsFrom({ CLOUDFLARE_ACCOUNT_ID: "a", CLOUDFLARE_API_TOKEN: "t" }).map((x: { name: string }) => x.name)).toEqual(["main"]);
    const both = accountsFrom({ CLOUDFLARE_ACCOUNT_ID: "a", CLOUDFLARE_API_TOKEN: "t", CF2_ACCOUNT_ID: "b", CF2_WORKERS_AI_TOKEN: "u" });
    expect(both.map((x: { name: string; account: string; cap: number }) => [x.name, x.account, x.cap])).toEqual([["main", "a", ENGINE_NEURON_CAP], ["second", "b", ACCOUNT_CEILING]]);
    const klein = MODELS["@cf/black-forest-labs/flux-2-klein-9b"].worst;
    expect(fits({ mine: 0, all: 0 }, 0, klein, both[1].cap)).toBe(true);
    expect(fits({ mine: 7500, all: 7500 }, 0, klein, both[1].cap)).toBe(false);
    // the same account twice is never a fallback
    expect(accountsFrom({ CLOUDFLARE_ACCOUNT_ID: "a", CF2_ACCOUNT_ID: "a", CF2_WORKERS_AI_TOKEN: "u" })).toHaveLength(1);
  });
});

// A PASS approves the output that was looked at (engine/approved.mjs): a swapped photo, format, shot
// count or line, or a re-render, never goes out on the old verdict.
describe("a PASS approves only what was reviewed", () => {
  const piece = committed.pieces[0];
  const rendered = { rendered_at: "2026-11-20T10:00:00.000Z", shown: JSON.parse(JSON.stringify(shownOf(committed, piece))) };
  const review = { verdict: "PASS", at: "2026-11-20T11:00:00.000Z", captions: piece.captions };
  const why = (p: PlanPiece, r: object = review, m: object = rendered) => approvalMismatch(committed, p, m, r) as string | null;

  it("passes the reviewed piece, also when only its time, slot or hold moved", () => {
    expect(why(piece)).toBeNull();
    expect(why({ ...piece, at: "2027-01-01 18:00", hold: true } as PlanPiece)).toBeNull();
    expect(rendered.shown.pics.map((x: { src: string }) => x.src)).toEqual(piece.pics.map((x) => x.src));
  });

  it("refuses another picture, shot count, format or line than the render's", () => {
    const [first, ...rest] = piece.pics;
    expect(why({ ...piece, pics: [{ ...first, src: "real:not-the-approved-one.jpg" }, ...rest] })).toContain("pics changed");
    expect(why({ ...piece, pics: [...piece.pics, { src: "real:one-shot-more.jpg" }] })).toContain("pics changed");
    expect(why({ ...piece, format: "carousel-other" })).toContain("format changed");
    expect(why({ ...piece, hook: "A different hook" })).toContain("hook changed");
    expect(approvalMismatch({ ...committed, brand: "other" }, piece, rendered, review)).toContain("brand changed");
  });

  it("refuses a verdict older than the render, or undated, and captions changed since it", () => {
    expect(why(piece, { ...review, at: "2026-11-20T09:00:00.000Z" })).toContain("rendered again");
    expect(why(piece, { verdict: "PASS" })).toContain("rendered again");
    expect(why({ ...piece, captions: { ...piece.captions, tiktok: "new words" } })).toContain("captions changed");
  });

  it("leaves renders and verdicts from before the record alone", () => {
    expect(why(piece, { verdict: "PASS" }, { files: [] })).toBeNull();
  });

  it("engine-queue does not send a piece whose picture is not the rendered one", () => {
    const tmp = mkdtempSync(path.join(os.tmpdir(), "engine-approved-"));
    try {
      const dir = path.join(tmp, "plan", piece.id);
      mkdirSync(dir, { recursive: true });
      const swapped = { ...rendered, files: [], shown: { ...rendered.shown, pics: [{ src: "real:the-approved-one.jpg" }] } };
      writeFileSync(path.join(dir, "manifest.json"), JSON.stringify(swapped));
      writeFileSync(path.join(dir, "review.json"), JSON.stringify(review));
      const planPath = path.join(tmp, "plan.json");
      writeFileSync(planPath, JSON.stringify({ ...committed, hold: false, pieces: [{ ...piece, hold: false }] }));
      const studio = path.resolve(__dirname, "..", "..", "scripts", "studio.mjs");
      // No secrets folder: anything that reached the studio would fail here, not be sent.
      const run = spawnSync(process.execPath, [studio, "engine-queue", committed.studio, planPath], { encoding: "utf8", env: { PATH: process.env.PATH, HOME: tmp, ENGINE_OUT: tmp, CS_SECRETS_DIR: tmp } });
      expect(run.stdout).toContain(`${piece.id}: not queued (the plan's pics changed since the render`);
      expect(run.stdout).toContain("OUTPUT 0 pieces queued");
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});
