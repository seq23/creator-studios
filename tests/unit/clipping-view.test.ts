// The Clipping tab's words (shared/clippingView.ts): a number not read is "Not read yet", money that
// cannot be worked out is "unknown", never 0 views or $0; held clips say why in plain words.
import { describe, expect, it } from "vitest";
import { CONTENT_REWARDS } from "@shared/clipping";
import { heldWords, NOT_READ, owedWords, postWords, rateWords, rightsWords, roomWords, totalWords, UNKNOWN, viewsWords, type StatCampaign } from "@shared/clippingView";

const zero = /(^|[^0-9.,])\$?0(\.0+)?($|[^0-9.,])/;

function camp(over: Partial<StatCampaign> & { postViews: (number | null)[] }): StatCampaign {
  const rate = over.rate_per_1k === undefined ? 2 : over.rate_per_1k;
  const posts = over.postViews.map((v, i) => ({ post_id: `p${i}`, platform: "tiktok", url: null, posted_at: null, views: v, owed: v == null || rate == null ? null : (v / 1000) * rate }));
  const read = posts.filter((p) => p.views != null);
  return {
    id: over.id ?? "k1",
    name: "TEST campaign",
    is_test: over.is_test ?? false,
    rate_per_1k: rate,
    views: read.reduce((n, p) => n + (p.views ?? 0), 0),
    owed: read.reduce((n, p) => n + (p.owed ?? 0), 0),
    unread: posts.length - read.length,
    clips: [{ clip_id: "c1", hook: "TEST hook", views: 0, owed: 0, unread: 0, posts }],
  };
}

describe("money words never show 0 for a number not read or not known", () => {
  it("a post never read: Not read yet for views and money", () => {
    expect(postWords({ views: null, owed: null })).toEqual({ views: NOT_READ, owed: NOT_READ });
  });
  it("a post read on a campaign with no rate: its views, money unknown", () => {
    expect(postWords({ views: 1200, owed: null })).toEqual({ views: "1,200 views", owed: UNKNOWN });
  });
  it("a campaign whose posts are all unread: Not read yet, never 0 views or $0", () => {
    const k = camp({ postViews: [null, null] });
    expect(viewsWords(k.views, k.unread, 2)).toBe(NOT_READ);
    expect(owedWords(k.owed, k.rate_per_1k, k.unread, 2)).toBe(NOT_READ);
    expect(viewsWords(k.views, k.unread, 2)).not.toMatch(zero);
  });
  it("a campaign with no rate written down: money unknown even when views were read", () => {
    const k = camp({ rate_per_1k: null, postViews: [5000] });
    expect(owedWords(k.owed, k.rate_per_1k, k.unread, 1)).toBe(UNKNOWN);
    expect(rateWords(null, null)).toMatch(/unknown/);
  });
  it("read posts show their dollars, and unread ones are counted apart", () => {
    const k = camp({ postViews: [3000, null] });
    expect(viewsWords(k.views, k.unread, 2)).toBe("3,000 views (1 post not read yet)");
    expect(owedWords(k.owed, k.rate_per_1k, k.unread, 2)).toBe("$6 so far");
  });
  it("a real zero (read, 0 views) is shown as read, not hidden", () => {
    const k = camp({ postViews: [0] });
    expect(viewsWords(k.views, k.unread, 1)).toBe("0 views");
    expect(owedWords(k.owed, k.rate_per_1k, k.unread, 1)).toBe("$0");
  });
  it("the total: nothing posted, nothing read, nothing priced, and a partial read each say so in words", () => {
    expect(totalWords([]).owed).toBe("Nothing posted yet");
    expect(totalWords([camp({ postViews: [null] })]).owed).toBe(NOT_READ);
    expect(totalWords([camp({ rate_per_1k: null, postViews: [900] })]).owed).toBe(UNKNOWN);
    const t = totalWords([camp({ postViews: [1500, null] }), camp({ id: "k2", rate_per_1k: null, postViews: [800] })]);
    expect(t.owed).toBe("$3");
    expect(t.note).toMatch(/1 post not read yet/);
    expect(t.note).toMatch(/1 campaign with an unknown rate/);
  });
  it("TEST campaigns stay out of the total", () => {
    expect(totalWords([camp({ is_test: true, postViews: [10000] })]).owed).toBe("Nothing posted yet");
  });
});

describe("campaign card and clip words", () => {
  it("the rights line comes from the same gate as every cut: a written grant passes, none says it cannot be clipped", () => {
    expect(rightsWords({ rights_kind: "campaign_grant", rights_text: CONTENT_REWARDS.grant, rights_url: CONTENT_REWARDS.termsUrl }).ok).toBe(true);
    const none = rightsWords({ rights_kind: null, rights_text: "", rights_url: "" });
    expect(none.ok).toBe(false);
    expect(none.words).toMatch(/^Cannot be clipped: \S/);
  });
  it("clips left today: a count, or the plain reason there are none", () => {
    expect(roomWords(2, null)).toBe("2 clips left today");
    expect(roomWords(0, "TikTok has 10 posts this week.")).toBe("No clips left today: TikTok has 10 posts this week.");
  });
  it("a held clip says why in words; an unheld one is not held", () => {
    expect(heldWords({ hidden: true, hidden_reason: "the face leaves the frame", auto_outcome: null, auto_reason: null })).toBe("The quality check held it: the face leaves the frame");
    expect(heldWords({ hidden: false, hidden_reason: null, auto_outcome: "held", auto_reason: "The buyer read said no: off brief." })).toBe("The buyer read said no: off brief.");
    expect(heldWords({ hidden: true, hidden_reason: "", auto_outcome: null, auto_reason: null })).toMatch(/held it/);
    expect(heldWords({ hidden: false, hidden_reason: null, auto_outcome: "posted", auto_reason: null })).toBeNull();
  });
});
