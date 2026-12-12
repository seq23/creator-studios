// The Clipping tab's words (app/pages/Clipping.tsx), pure so tests can hold them: a number the studio
// has not read is "Not read yet", money it cannot work out is "unknown", never 0 views or $0 (owner,
// 11 Dec 2026: money shown must never claim what was not read).
import { rightsGate } from "./clipping";

export const NOT_READ = "Not read yet";
export const UNKNOWN = "unknown";

export const usd = (n: number): string => `$${n.toLocaleString("en-US", { minimumFractionDigits: n % 1 ? 2 : 0, maximumFractionDigits: 2 })}`;

/** A campaign's pay line: "$1.50 per 1,000 views, up to $200 a clip", or that the rate is unknown. */
export function rateWords(rate: number | null, capPerClip: number | null): string {
  if (rate == null || !Number.isFinite(rate)) return `Pay rate ${UNKNOWN}`;
  return `${usd(rate)} per 1,000 views${capPerClip != null && Number.isFinite(capPerClip) ? `, up to ${usd(capPerClip)} a clip` : ""}`;
}

/** The rights line on a campaign card, from the same gate every cut and post asks (shared/clipping.ts rightsGate). */
export function rightsWords(c: { rights_kind: string | null; rights_text: string; rights_url: string }): { ok: boolean; words: string } {
  const gate = rightsGate({ kind: c.rights_kind as never, text: c.rights_text, url: c.rights_url });
  if (!gate.ok) return { ok: false, words: `Cannot be clipped: ${gate.reason}` };
  return { ok: true, words: c.rights_kind === "own_content" ? "Your own content: you said you own it or have written permission." : "Clip rights granted in writing by the campaign." };
}

/** "3 clips left today", or the plain reason there are none. */
export function roomWords(left: number, why: string | null): string {
  if (left > 0) return `${left === Infinity ? "No limit" : left} clip${left === 1 ? "" : "s"} left today`;
  return why ? `No clips left today: ${why}` : "No clips left today.";
}

/** Views for a clip or a campaign: posts never read are counted apart, never as 0. */
export function viewsWords(views: number, unread: number, posts: number): string {
  if (posts <= 0) return "Nothing posted yet";
  if (unread >= posts) return NOT_READ;
  const base = `${views.toLocaleString("en-US")} view${views === 1 ? "" : "s"}`;
  return unread > 0 ? `${base} (${unread} post${unread === 1 ? "" : "s"} not read yet)` : base;
}

/** Money owed for a clip or a campaign: unknown without a rate, not read yet without views, never $0 for either. */
export function owedWords(owed: number, rate: number | null, unread: number, posts: number): string {
  if (posts <= 0) return "Nothing posted yet";
  if (rate == null || !Number.isFinite(rate)) return UNKNOWN;
  if (unread >= posts) return NOT_READ;
  return unread > 0 ? `${usd(owed)} so far` : usd(owed);
}

/** One post's line: its views and money, each in words when not read or not known. */
export function postWords(p: { views: number | null; owed: number | null }): { views: string; owed: string } {
  if (p.views == null) return { views: NOT_READ, owed: NOT_READ };
  return { views: `${p.views.toLocaleString("en-US")} view${p.views === 1 ? "" : "s"}`, owed: p.owed == null ? UNKNOWN : usd(p.owed) };
}

export interface StatCampaign {
  id: string;
  name: string;
  is_test: boolean;
  rate_per_1k: number | null;
  views: number;
  owed: number;
  unread: number;
  clips: {
    clip_id: string;
    hook: string;
    views: number;
    owed: number;
    unread: number;
    posts: { post_id: string; platform: string; url: string | null; posted_at: string | null; views: number | null; owed: number | null }[];
  }[];
}

/** The money total at the top: what was read and priced; "Not read yet" or "unknown" when nothing was. */
export function totalWords(campaigns: StatCampaign[]): { owed: string; note: string | null } {
  const real = campaigns.filter((k) => !k.is_test);
  const posts = real.reduce((n, k) => n + k.clips.reduce((m, c) => m + c.posts.length, 0), 0);
  if (!posts) return { owed: "Nothing posted yet", note: null };
  const priced = real.filter((k) => k.rate_per_1k != null);
  const readPosts = priced.reduce((n, k) => n + k.clips.reduce((m, c) => m + c.posts.filter((p) => p.views != null).length, 0), 0);
  const unknown = real.length - priced.length;
  const unread = real.reduce((n, k) => n + k.unread, 0);
  const notes = [unread ? `${unread} post${unread === 1 ? "" : "s"} not read yet` : "", unknown ? `${unknown} campaign${unknown === 1 ? "" : "s"} with an ${UNKNOWN} rate` : ""].filter(Boolean);
  if (!readPosts) return { owed: priced.length ? NOT_READ : UNKNOWN, note: notes.join("; ") || null };
  const sum = Math.round(priced.reduce((n, k) => n + k.owed, 0) * 100) / 100;
  return { owed: usd(sum), note: notes.length ? `Plus ${notes.join("; ")}.` : null };
}

export interface ClipCard {
  id: string;
  campaign: string;
  status: string;
  hook_text: string;
  caption: string;
  hidden: boolean;
  hidden_reason: string | null;
  auto_outcome: "posted" | "held" | null;
  auto_stop: string | null;
  auto_reason: string | null;
  pulled_back_at: string | null;
  media_url: string | null;
  cover_url: string | null;
}

/** Why a clip is held, in plain words (the quality check's own reason, or the Do it for me gate that stopped it); null when it is not held. */
export function heldWords(c: Pick<ClipCard, "hidden" | "hidden_reason" | "auto_outcome" | "auto_reason">): string | null {
  if (c.auto_outcome === "held") return c.auto_reason?.trim() || "Do it for me held it at a check and saved no reason. Look at it and approve it yourself.";
  if (c.hidden) return c.hidden_reason?.trim() ? `The quality check held it: ${c.hidden_reason.trim()}` : "The quality check held it and saved no reason.";
  return null;
}
