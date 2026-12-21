// Clipping's pure rules (shared/clipping.ts): the per-studio flag and master switch, the rights gate,
// the disclosure on every caption, the money estimate and the ranking by expected dollars.
import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import {
  CLIPPING_OFF,
  ESTIMATE_LABEL,
  OWN_CONTENT_STATEMENT,
  clippingActive,
  clipsLeftToday,
  hasDisclosure,
  owedEstimate,
  parseClipping,
  quoteIsInSource,
  rankCampaign,
  rankCampaigns,
  rightsGate,
  withDisclosure,
  type CampaignFacts,
} from "@shared/clipping";

const reg = (slug: string) => JSON.parse(readFileSync(`studios/${slug}.json`, "utf8")) as { clipping?: Record<string, unknown> };
const cfgOf = (slug: string) => {
  const c = reg(slug).clipping;
  return parseClipping(c ? JSON.stringify(c) : "");
};

describe("the per-studio flag", () => {
  it("missing, malformed or on:false is off", () => {
    expect(parseClipping(undefined)).toEqual(CLIPPING_OFF);
    expect(parseClipping("{nope")).toEqual(CLIPPING_OFF);
    expect(parseClipping('{"on":false,"running":true}')).toEqual(CLIPPING_OFF);
  });
  it("every studio has Clipping since 21 Dec 2026; Porch & Party's is paused, with the approve tap kept", () => {
    for (const slug of ["sample1", "sheila", "mercedes"]) {
      const c = cfgOf(slug);
      expect(c.on, slug).toBe(true);
      expect(c.doItForMe, slug).toBe(false);
    }
    expect(cfgOf("sample1").running).toBe(false);
  });
  it("Hadiyah and the sample studios have it, with the approve tap kept", () => {
    for (const slug of ["hadiyah", "ashly", "sample3"]) {
      const c = cfgOf(slug);
      expect(c.on, slug).toBe(true);
      expect(c.doItForMe, slug).toBe(false);
    }
  });
  it("Do it for me is ON unless the registry says false (coordinator, 11 Dec 2026); a studio without Clipping has none", () => {
    expect(parseClipping('{"on":true}').doItForMe).toBe(true);
    expect(parseClipping('{"on":true,"doItForMe":false}').doItForMe).toBe(false);
    expect(parseClipping('{"on":false,"doItForMe":true}').doItForMe).toBe(false);
    expect(CLIPPING_OFF.doItForMe).toBe(false);
  });
  it("the master switch: off means nothing runs, the stored tap wins over the default", () => {
    const on = parseClipping('{"on":true,"running":false,"doItForMe":true}');
    expect(clippingActive(on, null)).toBe(false);
    expect(clippingActive(on, true)).toBe(true);
    expect(clippingActive({ ...on, running: true }, false)).toBe(false);
    expect(clippingActive(CLIPPING_OFF, true)).toBe(false);
  });
  it("her daily pacing has no ceiling of ours (her Buffer plan is the ceiling); malformed numbers fall back safely", () => {
    expect(parseClipping('{"on":true,"postsPerAccountPerDay":500}').postsPerAccountPerDay).toBe(500);
    expect(parseClipping('{"on":true}').postsPerAccountPerDay).toBeNull();
    expect(parseClipping('{"on":true,"postsPerAccountPerDay":0}').postsPerAccountPerDay).toBe(3);
    expect(parseClipping('{"on":true,"postsPerAccountPerDay":2.5}').postsPerAccountPerDay).toBe(3);
    expect(parseClipping('{"on":true,"scoreFloor":-4}').scoreFloor).toBe(60);
  });
});

describe("the rights gate (no clip without a written rights record)", () => {
  it("refuses a source with no rights record", () => {
    expect(rightsGate(null).ok).toBe(false);
    expect(rightsGate({ kind: null, text: "", url: "" }).ok).toBe(false);
  });
  it("refuses a campaign grant with no quoted line or no https source", () => {
    expect(rightsGate({ kind: "campaign_grant", text: "", url: "https://x.example/terms" }).ok).toBe(false);
    expect(rightsGate({ kind: "campaign_grant", text: "You may clip and post this creator's videos.", url: "" }).ok).toBe(false);
    expect(rightsGate({ kind: "campaign_grant", text: "You may clip and post this creator's videos.", url: "http://x.example/terms" }).ok).toBe(false);
  });
  it("accepts a quoted grant with its https source", () => {
    expect(rightsGate({ kind: "campaign_grant", text: "You may clip and post this creator's videos.", url: "https://x.example/terms" })).toEqual({ ok: true });
  });
  it("own content needs the exact statement ticked", () => {
    expect(rightsGate({ kind: "own_content", text: "mine", url: "" }).ok).toBe(false);
    expect(rightsGate({ kind: "own_content", text: OWN_CONTENT_STATEMENT, url: "" })).toEqual({ ok: true });
  });
  it("a model's rights quote must appear in the terms actually read", () => {
    const terms = "17.1 the Brand grants you a limited, revocable, non-exclusive license to use that footage only to create and post";
    expect(quoteIsInSource("the Brand grants you a limited, revocable, non-exclusive license", terms)).toBe(true);
    expect(quoteIsInSource("you may repost anything forever", terms)).toBe(false);
    expect(quoteIsInSource("license", terms)).toBe(false);
  });
});

describe("the disclosure (a legal safety text)", () => {
  it("leads every caption, once", () => {
    expect(withDisclosure("This changed everything", "#ad")).toBe("#ad This changed everything");
    expect(withDisclosure("#ad This changed everything", "#ad")).toBe("#ad This changed everything");
    expect(withDisclosure("", "#sponsored")).toBe("#sponsored");
    expect(withDisclosure("x", "")).toBe("#ad x");
  });
  it("a caption with the tag buried at the end does not count", () => {
    const long = `${"word ".repeat(30)}#ad`;
    expect(hasDisclosure(long, "#ad")).toBe(false);
    expect(hasDisclosure(withDisclosure(long, "#ad"), "#ad")).toBe(true);
  });
  it("the own-content statement and the estimate label are pinned word for word", () => {
    expect(OWN_CONTENT_STATEMENT).toBe("This is my own content. I own it or have written permission to clip and post it.");
    expect(ESTIMATE_LABEL).toBe("Estimate from the views we read. The campaign decides what it pays, and pays you directly.");
  });
});

describe("money owed (an estimate)", () => {
  it("is views / 1000 x rate", () => {
    expect(owedEstimate(12_345, 1)).toBe(12.35);
    expect(owedEstimate(1000, 1.5)).toBe(1.5);
  });
  it("respects the per-clip cap and never goes negative", () => {
    expect(owedEstimate(1_000_000, 2, 50)).toBe(50);
    expect(owedEstimate(-5, 1)).toBe(0);
    expect(owedEstimate(999, 0)).toBe(0);
    expect(owedEstimate(Number.NaN, 1)).toBe(0);
  });
  it("boundary: 0 and 1 view", () => {
    expect(owedEstimate(0, 1)).toBe(0);
    expect(owedEstimate(1, 1)).toBe(0);
  });
});

const NOW = Date.parse("2026-12-11T12:00:00Z");
const base: CampaignFacts = { id: "a", name: "A", ratePer1k: 1, capPerClip: null, budgetLeft: 5000, endsAt: "2026-12-25T00:00:00Z", nicheFit: 0.8, competitors: 40, dailyCap: null, ownMedianViews: null, recentClips: 0, recentViews: 0 };

describe("ranking by expected dollars a day", () => {
  it("her own footage with no pay rate stays alive for reach; a paid campaign with no rate is still dead", () => {
    const own = rankCampaign({ ...base, ratePer1k: null, budgetLeft: null, endsAt: null, ownContent: true }, 3, NOW);
    expect(own.dead).toBe(false);
    expect(own.score).toBeGreaterThan(0);
    expect(own.expectedPerDay).toBe(0);
    expect(own.why[0]).toMatch(/own footage/i);
    const paid = rankCampaign({ ...base, ratePer1k: null }, 3, NOW);
    expect(paid.dead).toBe(true);
    expect(paid.why.join(" ")).toMatch(/no pay rate/i);
  });
  it("a higher rate ranks higher, all else equal", () => {
    const r = rankCampaigns([{ ...base, id: "low" }, { ...base, id: "high", ratePer1k: 3 }], 3, NOW);
    expect(r.map((x) => x.id)).toEqual(["high", "low"]);
    expect(r[0].why[0]).toContain("$3.00 per 1K");
  });
  it("crowded campaigns and off-niche campaigns are discounted", () => {
    const quiet = rankCampaign(base, 3, NOW).expectedPerDay;
    expect(rankCampaign({ ...base, competitors: 900 }, 3, NOW).expectedPerDay).toBeLessThan(quiet);
    expect(rankCampaign({ ...base, nicheFit: 0.1 }, 3, NOW).expectedPerDay).toBeLessThan(quiet);
  });
  it("the campaign's own daily cap and per-clip cap limit the expected value", () => {
    expect(rankCampaign({ ...base, dailyCap: 1 }, 3, NOW).expectedPerDay).toBeLessThan(rankCampaign(base, 3, NOW).expectedPerDay);
    expect(rankCampaign({ ...base, ownMedianViews: 1_000_000, capPerClip: 2 }, 3, NOW).why.join(" ")).toContain("Capped at $2.00");
  });
  it("dead campaigns are dropped fast: spent, ending, or flopping", () => {
    expect(rankCampaign({ ...base, budgetLeft: 2 }, 3, NOW).dead).toBe(true);
    expect(rankCampaign({ ...base, endsAt: "2026-12-11T20:00:00Z" }, 3, NOW).dead).toBe(true);
    expect(rankCampaign({ ...base, recentClips: 3, recentViews: 300 }, 3, NOW).dead).toBe(true);
    expect(rankCampaign({ ...base, recentClips: 2, recentViews: 0 }, 3, NOW).dead).toBe(false);
    expect(rankCampaign({ ...base, budgetLeft: 2 }, 3, NOW).score).toBe(0);
  });
  it("the studio's own views replace the prior once it has clips", () => {
    expect(rankCampaign({ ...base, ownMedianViews: 15_000 }, 3, NOW).expectedPerDay).toBeGreaterThan(rankCampaign(base, 3, NOW).expectedPerDay);
  });
});

describe("clips left today", () => {
  it("takes the lowest of the account, campaign and weekly caps", () => {
    expect(clipsLeftToday({ accountCap: 3, campaignCap: null, postedToday: 0, campaignPostedToday: 0, weeklyLeft: 10 })).toBe(3);
    expect(clipsLeftToday({ accountCap: 3, campaignCap: 1, postedToday: 0, campaignPostedToday: 0, weeklyLeft: 10 })).toBe(1);
    expect(clipsLeftToday({ accountCap: 3, campaignCap: 5, postedToday: 1, campaignPostedToday: 0, weeklyLeft: 1 })).toBe(1);
    expect(clipsLeftToday({ accountCap: 3, campaignCap: 5, postedToday: 5, campaignPostedToday: 0, weeklyLeft: 1 })).toBe(0);
    // No pacing of ours (the clips studio): only the campaign and what the Buffer plan has left this week bound it.
    expect(clipsLeftToday({ accountCap: null, campaignCap: null, postedToday: 40, campaignPostedToday: 0, weeklyLeft: 25 })).toBe(25);
    expect(clipsLeftToday({ accountCap: null, campaignCap: 2, postedToday: 40, campaignPostedToday: 1, weeklyLeft: 25 })).toBe(1);
  });
});
