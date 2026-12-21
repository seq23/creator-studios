// Clipping: the studio clips other creators' long videos for paid view campaigns (Content Rewards
// style, paid per 1,000 views). Owner's words, 11 Dec 2026: "clipping is a big thing ... so it can be
// easy for me to do and my friends who i have studios for", "the goal for the clipping things is to
// make money clipping", "it should have an on off switch when im ready to begin my clippin carer".
//
// Pure rules shared by the Worker, the app and the tests. The Python jobs mirror the caption rule
// (jobs/clipping.py with_disclosure) and the Worker re-checks it at the moment of posting.
//
// Legal lines (pinned word for word in tests/unit/clipping.test.ts):
// - no clip without a written rights record (rightsGate);
// - the campaign's disclosure on every caption (withDisclosure, re-checked before posting);
// - money is an estimate the studio reads back; the studio never holds or moves a payout;
// - nothing promises earnings.

/** Per studio (studios/<slug>.json "clipping", var CLIPPING). Missing or malformed = off. */
export interface ClippingConfig {
  /** The Clipping tab exists in this studio. */
  on: boolean;
  /** Default of the one-tap master switch: when off, no discovery, no cutting, no posting. */
  running: boolean;
  /** Hands-off: post without an approve tap (still rights-gated and disclosed). On unless the registry says false. */
  doItForMe: boolean;
  /**
   * Her pacing: most clipping posts per connected account per day. null = none of ours (owner, 11 Dec
   * 2026: the clips studio has no cap of its own; the campaign's rules and her Buffer plan bound it).
   */
  postsPerAccountPerDay: number | null;
  /** Lowest campaign score the hands-off loop clips (0..100). */
  scoreFloor: number;
}

export const CLIPPING_OFF: ClippingConfig = { on: false, running: false, doItForMe: false, postsPerAccountPerDay: 0, scoreFloor: 60 };

export function parseClipping(raw: string | undefined | null): ClippingConfig {
  if (!raw || !raw.trim()) return CLIPPING_OFF;
  try {
    const j = JSON.parse(raw) as Partial<ClippingConfig>;
    if (j.on !== true) return CLIPPING_OFF;
    // No upper bound of ours: her Buffer plan is the ceiling (shared/bufferPlan.ts). Absent = no pacing
    // of ours; present but not a whole number of 1 or more = the safe default of 3.
    const n = j.postsPerAccountPerDay;
    const cap = n === undefined || n === null ? null : Number.isInteger(n) && n >= 1 ? n : 3;
    const floor = Number.isFinite(j.scoreFloor) && j.scoreFloor! >= 0 && j.scoreFloor! <= 100 ? j.scoreFloor! : 60;
    return { on: true, running: j.running === true, doItForMe: j.doItForMe !== false, postsPerAccountPerDay: cap, scoreFloor: floor };
  } catch {
    return CLIPPING_OFF;
  }
}

/**
 * Is anything allowed to run? Only when the tab exists AND the master switch is on. The switch's
 * stored value (one tap, D1 setting) wins over the registry default.
 */
export function clippingActive(cfg: ClippingConfig, storedSwitch: boolean | null): boolean {
  if (!cfg.on) return false;
  return storedSwitch ?? cfg.running;
}

// ---------- the rights gate ----------

export type RightsKind = "campaign_grant" | "own_content";

export interface RightsRecord {
  kind: RightsKind | null;
  /** campaign_grant: the campaign's own sentence granting clip and repost rights, quoted. own_content: the owner's statement. */
  text: string;
  /** campaign_grant: where that sentence is published (https). */
  url: string;
}

/** The statement the owner ticks for her own footage (a legal safety text, pinned in the tests). */
export const OWN_CONTENT_STATEMENT = "This is my own content. I own it or have written permission to clip and post it.";

export type GateResult = { ok: true } | { ok: false; reason: string };

/** No clip without a written rights record. Every caller (route, job spec, hands-off loop) asks this. */
export function rightsGate(r: Partial<RightsRecord> | null | undefined): GateResult {
  if (!r || !r.kind) return { ok: false, reason: "No rights record. Add the campaign's written rights line, or mark it as your own content." };
  const text = String(r.text ?? "").trim();
  if (r.kind === "own_content") {
    return text === OWN_CONTENT_STATEMENT ? { ok: true } : { ok: false, reason: "Tick the own-content statement to clip your own video." };
  }
  if (r.kind === "campaign_grant") {
    if (text.length < 12) return { ok: false, reason: "Paste the campaign's sentence that gives you the right to clip and post its videos." };
    let u: URL | null = null;
    try {
      u = new URL(String(r.url ?? ""));
    } catch {
      u = null;
    }
    if (!u || u.protocol !== "https:") return { ok: false, reason: "Add the https link where the campaign publishes that rights line." };
    return { ok: true };
  }
  return { ok: false, reason: "Unknown rights kind." };
}

/**
 * A model's claimed rights quote is only accepted if it appears, word for word, in the terms text
 * actually read from the source (so a model can never invent a grant). Whitespace and quote marks
 * are normalised; nothing else.
 */
export function quoteIsInSource(quote: string, sourceText: string): boolean {
  const norm = (s: string) => s.replace(/[‘’]/g, "'").replace(/[“”]/g, '"').replace(/\s+/g, " ").trim().toLowerCase();
  const q = norm(quote);
  return q.length >= 12 && norm(sourceText).includes(q);
}

// ---------- the disclosure ----------

export const DEFAULT_DISCLOSURE = "#ad";

/** The campaign's disclosure leads the caption (first words, never hidden after "more"). */
export function withDisclosure(caption: string, disclosure: string): string {
  const d = (disclosure || DEFAULT_DISCLOSURE).trim();
  const c = caption.trim();
  if (hasDisclosure(c, d)) return c;
  return c ? `${d} ${c}` : d;
}

/**
 * True when the caption opens with the disclosure as a whole tag (starting within its first 40
 * characters): "#adventure" is not "#ad", and neither is "#ads".
 */
export function hasDisclosure(caption: string, disclosure: string): boolean {
  const d = (disclosure || DEFAULT_DISCLOSURE).trim().toLowerCase();
  const esc = d.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const m = new RegExp(`(^|[^\\p{L}\\p{N}_#])${esc}(?![\\p{L}\\p{N}_])`, "u").exec(caption.trim().toLowerCase());
  return !!m && m.index + m[1].length <= 40;
}

// ---------- money (an estimate; the studio never holds or moves a payout) ----------

export const ESTIMATE_LABEL = "Estimate from the views we read. The campaign decides what it pays, and pays you directly.";

/** views / 1000 x rate, capped per clip when the campaign caps it; cents, never negative. */
export function owedEstimate(views: number, ratePer1k: number, capPerClip: number | null = null): number {
  if (!Number.isFinite(views) || !Number.isFinite(ratePer1k) || views <= 0 || ratePer1k <= 0) return 0;
  const raw = (Math.floor(views) / 1000) * ratePer1k;
  const capped = capPerClip != null && capPerClip > 0 ? Math.min(raw, capPerClip) : raw;
  return Math.round(capped * 100) / 100;
}

// ---------- ranking by expected money ----------

export interface CampaignFacts {
  id: string;
  name: string;
  ratePer1k: number | null;
  capPerClip: number | null;
  budgetLeft: number | null;
  /** ISO end time, or null when open-ended. */
  endsAt: string | null;
  /** 0..1 from the model's niche read; null when it could not be read. */
  nicheFit: number | null;
  /** How many clippers or submissions the listing shows; null when not listed. */
  competitors: number | null;
  /** The campaign's own clip-per-day cap; null when it sets none. */
  dailyCap: number | null;
  /** This studio's median views per clip on this campaign so far (null = no clips yet). */
  ownMedianViews: number | null;
  /** Her own footage (rights kind own_content): no one pays for it, so a missing rate never kills it. */
  ownContent?: boolean;
  /** Clips this studio posted to it in the last 3 days, and their total views. */
  recentClips: number;
  recentViews: number;
}

export interface Ranked {
  id: string;
  score: number;
  expectedPerDay: number;
  dead: boolean;
  why: string[];
}

/** Views a fresh clip is assumed to get before the studio has its own numbers on a campaign. */
export const PRIOR_VIEWS = 1500;

/**
 * Rank by expected dollars a day: rate x likely views per clip x clips a day, capped by the clip
 * cap and the budget left, discounted for competition and niche fit. A campaign is dead (dropped
 * fast) when its budget or time is nearly gone, or 3+ recent clips averaged under 200 views.
 */
export function rankCampaign(c: CampaignFacts, postsPerDay: number, now = Date.now()): Ranked {
  const why: string[] = [];
  const rate = c.ratePer1k ?? 0;
  const reachOnly = !!c.ownContent && rate <= 0;
  const hoursLeft = c.endsAt ? (Date.parse(c.endsAt) - now) / 3_600_000 : null;
  let dead = false;
  if (rate <= 0 && !c.ownContent) {
    dead = true;
    why.push("No pay rate listed");
  }
  if (c.budgetLeft != null && c.budgetLeft < 5) {
    dead = true;
    why.push("Budget nearly spent");
  }
  if (hoursLeft != null && hoursLeft < 24) {
    dead = true;
    why.push(hoursLeft <= 0 ? "Ended" : "Ends within a day");
  }
  if (c.recentClips >= 3 && c.recentViews / c.recentClips < 200) {
    dead = true;
    why.push(`Your last ${c.recentClips} clips averaged ${Math.round(c.recentViews / c.recentClips)} views`);
  }
  const likely = c.ownMedianViews ?? PRIOR_VIEWS;
  why.push(c.ownMedianViews != null ? `Your clips here get about ${likely.toLocaleString("en-US")} views` : `About ${PRIOR_VIEWS.toLocaleString("en-US")} views a clip assumed until yours come in`);
  let perClip = (rate * likely) / 1000;
  if (c.capPerClip != null && c.capPerClip > 0 && perClip > c.capPerClip) {
    perClip = c.capPerClip;
    why.push(`Capped at $${c.capPerClip.toFixed(2)} a clip`);
  }
  const crowd = c.competitors == null ? 1 : c.competitors <= 50 ? 1 : c.competitors <= 300 ? 0.8 : 0.6;
  if (c.competitors != null) why.push(`${c.competitors.toLocaleString("en-US")} clippers on it`);
  const fit = c.nicheFit == null ? 0.75 : 0.5 + 0.5 * Math.max(0, Math.min(1, c.nicheFit));
  if (c.nicheFit != null) why.push(c.nicheFit >= 0.7 ? "Fits your niche" : c.nicheFit >= 0.4 ? "Partly fits your niche" : "Outside your niche");
  const perDayClips = Math.max(0, Math.min(postsPerDay, c.dailyCap ?? postsPerDay));
  let perDay = perClip * perDayClips * crowd * fit;
  if (c.budgetLeft != null && perDay > c.budgetLeft) perDay = c.budgetLeft;
  if (dead) perDay = 0;
  if (!reachOnly) why.unshift(`$${rate.toFixed(2)} per 1K views`);
  if (c.budgetLeft != null) why.push(`$${Math.round(c.budgetLeft).toLocaleString("en-US")} budget left`);
  if (hoursLeft != null && hoursLeft > 0) why.push(`${Math.max(1, Math.round(hoursLeft / 24))} days left`);
  // 0..100: $25 a day or more of expected value scores 100. Her own footage with no rate is made for
  // reach, not pay: it keeps a middle score so it is clipped beside paid campaigns, never ranked dead.
  if (reachOnly) why.splice(0, 0, "Your own footage: made for reach, no pay rate");
  const score = dead ? 0 : reachOnly ? 50 : Math.round(Math.min(100, (perDay / 25) * 100));
  return { id: c.id, score, expectedPerDay: Math.round(perDay * 100) / 100, dead, why };
}

export function rankCampaigns(list: CampaignFacts[], postsPerDay: number, now = Date.now()): Ranked[] {
  return list.map((c) => rankCampaign(c, postsPerDay, now)).sort((a, b) => b.expectedPerDay - a.expectedPerDay || a.id.localeCompare(b.id));
}

/**
 * How many more clips may post today: her pacing (null = none), the campaign cap and what her Buffer
 * plan has left this week on the channel (shared/bufferPlan.ts planCap minus this week's posts), whichever is lowest.
 */
export function clipsLeftToday(o: { accountCap: number | null; campaignCap: number | null; postedToday: number; campaignPostedToday: number; weeklyLeft: number }): number {
  const acct = o.accountCap == null ? Infinity : o.accountCap - o.postedToday;
  const camp = o.campaignCap == null ? Infinity : o.campaignCap - o.campaignPostedToday;
  return Math.max(0, Math.min(acct, camp, o.weeklyLeft));
}


// ---------- discovery: the marketplaces read (public pages only) ----------

/**
 * The only marketplace discovery reads (checked 11 Dec 2026; RUNBOOK "Clipping: where campaigns come
 * from"). Its robots.txt allows the public pages and disallows /api/, which is never read; its terms
 * carry no scraping ban, and Creator Terms 17.1 is the written licence every campaign there runs
 * under. A campaign found there is kept only when that sentence is still, word for word, on the
 * terms page read in the same run. Not read: Vyro (its terms forbid scraping), Clipify and every
 * Whop page (Whop's terms forbid automated access), clipping.net (behind a bot checkpoint).
 */
export const CONTENT_REWARDS = {
  marketplace: "content_rewards",
  origin: "https://contentrewards.com",
  listPath: "/c/discover",
  campaignPath: "/c/campaigns/",
  termsUrl: "https://contentrewards.com/terms",
  grant:
    "Where a Brand provides footage or assets for a Campaign, the Brand grants you a limited, revocable, non-exclusive license to use that footage only to create and post the Campaign’s Clip.",
} as const;

/** The discovery stops the tab names (each a plain-words line, never a silent empty list). */
export const DISCOVERY_STOPS = ["ROBOTS_DISALLOW", "LIST_UNREADABLE", "TERMS_CHANGED", "MODEL_UNAVAILABLE", "SOME_UNREAD", "NOTHING_FOUND"] as const;
/** Campaigns a free model could not read are tried again, at most this many times a day, this far apart. */
export const UNREAD_RETRIES_PER_DAY = 3;
export const UNREAD_RETRY_GAP_HOURS = 2;
export type DiscoveryStop = (typeof DISCOVERY_STOPS)[number];

// ---------- named stops (step 4a: cut, approve, post, Do it for me) ----------

/**
 * Every refusal on the way from a campaign to a post is one of these, with a plain-words reason.
 * The code is for logs, tests and the coming Clipping tab; the reason is what she reads.
 */
export const CLIP_STOPS = [
  "SWITCHED_OFF",
  "NO_RIGHTS",
  "NO_SOURCE",
  "RULES_NOT_READ",
  "CAMPAIGN_CLOSED",
  "CUT_RUNNING",
  "CUT_NOT_STARTED",
  "CLIP_GONE",
  "NOT_A_CAMPAIGN_CLIP",
  "CAMPAIGN_CLIP_ELSEWHERE",
  "WORDS_PENDING",
  "NO_PLATFORM",
  "CAP_REACHED",
  "NO_DISCLOSURE",
  "CRITIC_HELD",
  "BUYER_READ_NO",
  "BUYER_READ_UNSURE",
  "LEGAL_LINE",
  "BUFFER_REFUSED",
] as const;
export type ClipStop = (typeof CLIP_STOPS)[number];
export type Stopped = { ok: false; stop: ClipStop; reason: string };

/**
 * The fix for each light's stop: a guide that exists today (help/guides/<slug>.md, proven by
 * tests/unit/clipping-post.test.ts) and one plain sentence of what to do. Every stop opens the Clipping
 * guide (help/guides/clipping.md), except the two whose cause is fixed elsewhere: the AI writer
 * (connect-openrouter) and the job runner (setup-job-runner).
 */
export const CLIPPING_FIX: Record<string, { guide: string; fix: string }> = {
  // discovery (worker/jobs/clip_discover.ts)
  ROBOTS_DISALLOW: { guide: "clipping", fix: "Nothing to do: the marketplace asked robots not to read it, so it is skipped until that changes." },
  LIST_UNREADABLE: { guide: "clipping", fix: "Nothing to do: the list is read again at the next refresh. Tap Refresh on Clipping to try now." },
  TERMS_CHANGED: { guide: "clipping", fix: "Its campaigns are paused until its terms grant clip rights in writing again. Add a campaign by hand with its rights line meanwhile." },
  MODEL_UNAVAILABLE: { guide: "connect-openrouter", fix: "Check the AI writer (OpenRouter) on Setup; its free daily limit resets overnight." },
  SOME_UNREAD: { guide: "clipping", fix: "Nothing to do: they are kept, not dropped, and tried again by itself later today (up to three more times)." },
  NOTHING_FOUND: { guide: "clipping", fix: "Nothing to do: no campaign with written clip rights was open. The next refresh looks again." },
  JOB_FAILED: { guide: "setup-job-runner", fix: "Check the job runner on Setup, then tap Refresh or Clip it again." },
  // cutting (worker/jobs/clip_cut.ts)
  LINK_REFUSED: { guide: "clipping", fix: "The campaign's video link could not be opened. Check the link on its campaign card." },
  DOWNLOAD_FAILED: { guide: "clipping", fix: "The video did not download. Tap Clip it again later; if it keeps failing, check the link." },
  TOO_LONG: { guide: "clipping", fix: "The video is longer than the cutter takes. Pick a shorter video from the campaign." },
  NO_SPEECH: { guide: "clipping", fix: "No speech was heard, so there were no moments to cut. Pick a talking video from the campaign." },
  "cut:NOTHING_FOUND": { guide: "clipping", fix: "No moment in the video was strong enough to post. Pick another video from the campaign." },
  ALL_HELD: { guide: "clipping", fix: "Every clip failed a check; each says why. Tap Clip it again, or pick another video." },
  NOT_KEPT: { guide: "clipping", fix: "The campaign changed while it was cut (rights, link or status). Check its card, then Clip it again." },
  // posting (worker/lib/clipping.ts postRefusal)
  POST_HELD: { guide: "clipping", fix: "Open the clip on Clipping: it says which check held it. Approve it again once the cause is fixed." },
};

/** A stop's fix; a cutting stop reads its own line first ("cut:NOTHING_FOUND"), then the shared one. */
export function fixFor(stop: string, scope?: "cut"): { guide: string; fix: string } {
  return (scope && CLIPPING_FIX[`${scope}:${stop}`]) || CLIPPING_FIX[stop] || CLIPPING_FIX.POST_HELD;
}
