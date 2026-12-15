// Clipping as a business (Creator Studio rebuild phase 5, 15 Dec 2026), behind the per-studio upgrade
// "clipBusiness" (shared/upgrades.ts): a campaign from any marketplace added by pasting its link, the
// posted campaign clips with their views and where to submit them, her own mark that a clip was
// submitted, and an earnings ledger of the payouts she records beside the estimate.
//
// Nothing here reads a marketplace's site or submits for her: she pastes the link, submits on the
// campaign's own page and taps Mark submitted. The studio never holds or moves a payout; the
// ledger only records what she says she was paid. Money is an estimate (shared/clipping.ts
// ESTIMATE_LABEL) and nothing promises earnings.
import type { Env } from "../env";
import { newId, nowIso } from "./ids";
import { addCampaign, clipStats, type CampaignInput } from "./clipping";
import { ESTIMATE_LABEL } from "@shared/clipping";

export const PAYOUT_LINE = "The studio never holds or moves a payout. These are the payouts you recorded.";
export const SUBMIT_LINE = "The studio does not submit for you. Submit each clip on the campaign's own page, then tap Mark submitted.";

/** "https://www.whop.com/x" -> "whop.com". Null when it is not an https link. Pure. */
export function marketplaceOf(link: unknown): string | null {
  if (typeof link !== "string" || !link.trim()) return null;
  try {
    const u = new URL(link.trim());
    if (u.protocol !== "https:" || !u.hostname.includes(".")) return null;
    return u.hostname.toLowerCase().replace(/^www\./, "");
  } catch {
    return null;
  }
}

/**
 * Add a campaign by its link, from any marketplace. The link must be https and new to this studio;
 * the name defaults to the marketplace's; the written rights gate still applies (addCampaign).
 */
export async function addCampaignByLink(env: Env, input: CampaignInput): Promise<{ ok: true; id: string; marketplace: string } | { ok: false; reason: string }> {
  const market = marketplaceOf(input.campaign_url);
  if (!market) return { ok: false, reason: "Paste the campaign's link, starting with https://" };
  const link = String(input.campaign_url).trim().slice(0, 500);
  const dup = await env.DB.prepare("SELECT id FROM clip_campaigns WHERE campaign_url = ? AND status != 'dismissed'").bind(link).first<{ id: string }>();
  if (dup) return { ok: false, reason: "That campaign is already on your list." };
  const name = typeof input.name === "string" && input.name.trim() ? input.name : `${market} campaign`;
  const r = await addCampaign(env, { ...input, name, campaign_url: link });
  if (!r.ok) return r;
  await env.DB.prepare("UPDATE clip_campaigns SET marketplace = ?, updated_at = ? WHERE id = ?").bind(market, nowIso(), r.id).run();
  return { ok: true, id: r.id, marketplace: market };
}

export type SubmitStatus = "waiting" | "submitted";
export interface SubmissionRow {
  post_id: string;
  campaign_id: string;
  campaign: string;
  campaign_url: string;
  marketplace: string;
  hook: string;
  platform: string;
  url: string | null;
  posted_at: string | null;
  views: number | null;
  read_at: string | null;
  status: SubmitStatus;
  submitted_at: string | null;
}

/** Every posted campaign clip (TEST campaigns too, marked by the campaign), newest first, with its views and her mark. */
export async function submissions(env: Env): Promise<{ note: string; rows: SubmissionRow[] }> {
  const { results } = await env.DB.prepare(
    `SELECT p.id AS post_id, k.id AS campaign_id, k.name AS campaign, k.campaign_url, k.marketplace, c.hook_text AS hook, p.platform, p.url, p.posted_at,
            (SELECT m.views FROM metrics m WHERE m.post_id = p.id ORDER BY m.captured_at DESC LIMIT 1) AS views,
            (SELECT m.captured_at FROM metrics m WHERE m.post_id = p.id ORDER BY m.captured_at DESC LIMIT 1) AS read_at,
            s.status AS sub_status, s.submitted_at
       FROM posts p JOIN clips c ON c.id = p.clip_id JOIN clip_campaigns k ON k.id = c.campaign_id
       LEFT JOIN clip_submissions s ON s.post_id = p.id
      WHERE p.status = 'posted'
      ORDER BY p.posted_at DESC`,
  ).all<Omit<SubmissionRow, "status"> & { sub_status: string | null }>();
  return {
    note: SUBMIT_LINE,
    rows: results.map(({ sub_status, ...r }) => ({ ...r, views: r.views != null && Number.isFinite(r.views) ? r.views : null, read_at: r.views != null ? r.read_at : null, status: sub_status === "submitted" ? "submitted" : "waiting" })),
  };
}

/** Her mark on one posted campaign clip: submitted, or back to waiting. Refused for a post that is not a posted campaign clip. */
export async function markSubmission(env: Env, postId: string, status: unknown): Promise<{ ok: true; status: SubmitStatus } | { ok: false; code: 404 | 422; reason: string }> {
  if (status !== "submitted" && status !== "waiting") return { ok: false, code: 422, reason: "Say submitted or waiting." };
  const row = await env.DB.prepare(
    "SELECT p.id, c.campaign_id FROM posts p JOIN clips c ON c.id = p.clip_id WHERE p.id = ? AND p.status = 'posted' AND c.campaign_id IS NOT NULL",
  )
    .bind(postId)
    .first<{ id: string; campaign_id: string }>();
  if (!row) return { ok: false, code: 404, reason: "That post is not a posted campaign clip." };
  const at = status === "submitted" ? nowIso() : null;
  await env.DB.prepare(
    `INSERT INTO clip_submissions (id, post_id, campaign_id, status, submitted_at) VALUES (?, ?, ?, ?, ?)
     ON CONFLICT (post_id) DO UPDATE SET status = excluded.status, submitted_at = excluded.submitted_at`,
  )
    .bind(newId("sub"), row.id, row.campaign_id, status, at)
    .run();
  return { ok: true, status };
}

export interface PayoutInput {
  campaign_id?: unknown;
  amount_usd?: unknown;
  paid_on?: unknown;
  note?: unknown;
}

const DAY = /^\d{4}-\d{2}-\d{2}$/;

/** Record a payout she was paid. Amount over 0 and at most 1,000,000; a real date, not in the future; a campaign of hers. */
export async function recordPayout(env: Env, input: PayoutInput, today = nowIso().slice(0, 10)): Promise<{ ok: true; id: string } | { ok: false; reason: string }> {
  const amount = typeof input.amount_usd === "number" ? input.amount_usd : typeof input.amount_usd === "string" ? Number(input.amount_usd) : NaN;
  if (!Number.isFinite(amount) || amount <= 0 || amount > 1_000_000) return { ok: false, reason: "Type the amount you were paid, in dollars." };
  const paidOn = typeof input.paid_on === "string" ? input.paid_on.trim() : "";
  if (!DAY.test(paidOn) || Number.isNaN(Date.parse(`${paidOn}T00:00:00Z`)) || new Date(`${paidOn}T00:00:00Z`).toISOString().slice(0, 10) !== paidOn) return { ok: false, reason: "Pick the day you were paid." };
  if (paidOn > today) return { ok: false, reason: "That day has not happened yet. Pick the day you were paid." };
  const cid = typeof input.campaign_id === "string" ? input.campaign_id : "";
  const k = cid ? await env.DB.prepare("SELECT id FROM clip_campaigns WHERE id = ?").bind(cid).first<{ id: string }>() : null;
  if (!k) return { ok: false, reason: "Pick the campaign that paid you." };
  const id = newId("pay");
  const note = typeof input.note === "string" ? input.note.trim().slice(0, 200) : "";
  await env.DB.prepare("INSERT INTO clip_payouts (id, campaign_id, amount_usd, paid_on, note) VALUES (?, ?, ?, ?, ?)")
    .bind(id, k.id, Math.round(amount * 100) / 100, paidOn, note)
    .run();
  return { ok: true, id };
}

export async function deletePayout(env: Env, id: string): Promise<boolean> {
  const r = await env.DB.prepare("DELETE FROM clip_payouts WHERE id = ?").bind(id).run();
  return (r.meta?.changes ?? 0) > 0;
}

export interface LedgerCampaign {
  id: string;
  name: string;
  is_test: boolean;
  /** The estimate from the views read (null = no rate written down, so it cannot be worked out). */
  estimate: number | null;
  unread: number;
  paid: number;
  payouts: { id: string; amount_usd: number; paid_on: string; note: string }[];
}

/** Per campaign: the estimate from the views read beside the payouts she recorded. TEST campaigns are marked, never added in. */
export async function ledger(env: Env): Promise<{ label: string; line: string; estimate: number | null; unread: number; paid: number; campaigns: LedgerCampaign[] }> {
  const stats = await clipStats(env);
  const { results: ks } = await env.DB.prepare("SELECT id, name, is_test, rate_per_1k FROM clip_campaigns WHERE status != 'dismissed' ORDER BY created_at").all<{ id: string; name: string; is_test: number; rate_per_1k: number | null }>();
  const { results: pays } = await env.DB.prepare("SELECT id, campaign_id, amount_usd, paid_on, note FROM clip_payouts ORDER BY paid_on DESC, created_at DESC").all<{ id: string; campaign_id: string; amount_usd: number; paid_on: string; note: string }>();
  const r2 = (n: number) => Math.round(n * 100) / 100;
  const campaigns: LedgerCampaign[] = [];
  for (const k of ks) {
    const s = stats.campaigns.find((x) => x.id === k.id);
    const mine = pays.filter((p) => p.campaign_id === k.id).map(({ campaign_id: _c, ...p }) => p);
    if (!s && !mine.length) continue;
    campaigns.push({
      id: k.id,
      name: k.name,
      is_test: k.is_test === 1,
      estimate: k.rate_per_1k == null ? null : r2(s?.owed ?? 0),
      unread: s?.unread ?? 0,
      paid: r2(mine.reduce((n, p) => n + p.amount_usd, 0)),
      payouts: mine,
    });
  }
  const real = campaigns.filter((k) => !k.is_test);
  return {
    label: ESTIMATE_LABEL,
    line: PAYOUT_LINE,
    // Never $0 for money not known: null when no real campaign has a pay rate written down.
    estimate: real.some((k) => k.estimate != null) ? r2(real.reduce((n, k) => n + (k.estimate ?? 0), 0)) : null,
    unread: real.reduce((n, k) => n + k.unread, 0),
    paid: r2(real.reduce((n, k) => n + k.paid, 0)),
    campaigns,
  };
}
