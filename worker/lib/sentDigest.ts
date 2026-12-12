// The sent-out email (owner, 11 Dec 2026: "i should get an email with what has been sent out with a link
// for me to easily review something and easily pull something back and give notes to never do again or
// change"). Once a day, at 7 PM Central, on a day Do it for me posted something, ONE email lists every
// clip it posted since the last email: what it was, where it goes, why each gate passed, and three
// signed links (Read it · Pull it back · Leave a note; worker/domain/sentLinks.ts, worker/routes/sentLinks.ts).
// It rides the hourly lane and decides "is it 7 PM in Chicago" in code, so it never drifts with the
// clock change. A day with posts and no email is a named failure on the health board, never silence.
import type { Env } from "../env";
import { parseJson, setHealth } from "./db";
import { newId, nowIso } from "./ids";
import { log, safeError } from "./log";
import { developerEmail, ownerEmail } from "./auth";
import { emailFrame, routeRecipients, sendEmail, type EmailLine } from "../services/email";
import { linkExpiry, linkToken } from "../domain/sentLinks";
import { whenLine } from "../domain/photoPosts";
import { PLATFORM_LABEL, type Platform } from "@shared/constants";
import type { GatePass } from "./clipping";

export const DIGEST_TZ = "America/Chicago";
export const DIGEST_HOUR = 19;
export const DIGEST_LIGHT = "Sent-out email";
/** A "sending" claim older than this is a run that died mid-send: the next hour may claim the day again. */
const STALE_CLAIM_MS = 30 * 60_000;
const MAX_ITEMS = 50;

export type DigestStop = "DIGEST_NO_RECIPIENT" | "DIGEST_SEND_FAILED" | "DIGEST_READ_FAILED";
export type TickResult = "not_time" | "nothing" | "already" | "sent" | "practice" | { failed: DigestStop };

/** The local date and hour (0-23) at `ms` in `timeZone`. Pure. */
export function localClock(ms: number, timeZone: string): { date: string; hour: number } {
  const p = Object.fromEntries(
    new Intl.DateTimeFormat("en-US", { timeZone, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", hourCycle: "h23" }).formatToParts(new Date(ms)).map((x) => [x.type, x.value]),
  );
  return { date: `${p.year}-${p.month}-${p.day}`, hour: Number(p.hour) % 24 };
}

type PostLine = { platform: Platform; status: string; scheduled_at: string; url: string | null };
export type DigestItem = { autoId: string; clipId: string; campaign: string; hook: string; caption: string; gates: GatePass[]; pulledBack: boolean; posts: PostLine[] };

/** Auto-posted clips: those no email has listed yet ("due"), or the newest few whatever was sent ("recent", for the TEST send). */
export async function digestItems(env: Env, which: "due" | "recent"): Promise<DigestItem[]> {
  const where = which === "due" ? "a.outcome = 'posted' AND a.digest_id IS NULL ORDER BY a.created_at, a.id LIMIT ?" : "a.outcome = 'posted' ORDER BY a.created_at DESC, a.id DESC LIMIT ?";
  const { results } = await env.DB.prepare(
    `SELECT a.id AS auto_id, a.clip_id, a.gates, a.pulled_back_at, COALESCE(k.name, '') AS campaign, COALESCE(c.hook_text, '') AS hook, COALESCE(c.caption, '') AS caption
       FROM clip_auto a JOIN clips c ON c.id = a.clip_id LEFT JOIN clip_campaigns k ON k.id = a.campaign_id WHERE ${where}`,
  )
    .bind(which === "due" ? MAX_ITEMS : 5)
    .all<{ auto_id: string; clip_id: string; gates: string; pulled_back_at: string | null; campaign: string; hook: string; caption: string }>();
  const out: DigestItem[] = [];
  for (const r of results) {
    const { results: posts } = await env.DB.prepare("SELECT platform, status, scheduled_at, url FROM posts WHERE clip_id = ? ORDER BY scheduled_at, platform").bind(r.clip_id).all<PostLine>();
    out.push({ autoId: r.auto_id, clipId: r.clip_id, campaign: r.campaign, hook: r.hook, caption: r.caption, gates: parseJson<GatePass[]>(r.gates, []), pulledBack: !!r.pulled_back_at, posts });
  }
  return out;
}

const GATE_LABEL: Record<GatePass["gate"], string> = { rights: "Rights", disclosure: "Disclosure", critic: "Quality", buyer: "Buyer read", legal: "Legal line" };

/** Where one post stands, in plain words. Pure. */
export function whereLine(p: PostLine, timeZone: string): string {
  const name = PLATFORM_LABEL[p.platform] ?? p.platform;
  switch (p.status) {
    case "posted":
      return `${name}: out${p.url ? ` (${p.url})` : ""}`;
    case "planned":
    case "in_buffer":
      return `${name}: goes out ${whenLine(p.scheduled_at, timeZone)}`;
    case "unscheduled":
      return `${name}: pulled back, not going out`;
    default:
      return `${name}: did not go out`;
  }
}

/** The email for these clips. `test` marks it TEST in the subject and the first line. */
export async function digestEmail(env: Env, items: DigestItem[], now = Date.now(), test = false): Promise<{ subject: string; html: string; text: string }> {
  const exp = linkExpiry(now);
  const link = async (action: "read" | "pull" | "note", clipId: string) => `${env.PUBLIC_BASE_URL}/sent/${await linkToken(env.SESSION_SECRET, action, clipId, exp)}`;
  const n = items.length;
  const title = `Do it for me today: ${n} clip${n === 1 ? "" : "s"}`;
  const lines: EmailLine[] = [];
  if (test) lines.push("TEST: this is a test of the sent-out email. The links below are real.");
  lines.push(`Do it for me sent ${n === 1 ? "this clip" : `these ${n} clips`} out after every check passed. Each one's Where line says if it is out yet or when it goes. Nothing to do if they look right.`);
  for (const [i, it] of items.entries()) {
    lines.push(`${i + 1}. ${it.campaign || "Campaign clip"}: “${it.hook || "(no hook)"}”`);
    if (it.caption) lines.push(`Caption: “${it.caption.slice(0, 200)}”`);
    lines.push(`Where: ${it.posts.length ? it.posts.map((p) => whereLine(p, DIGEST_TZ)).join(" · ") : "no posts left on the calendar"}`);
    lines.push(`Why it passed: ${it.gates.length ? it.gates.map((g) => `${GATE_LABEL[g.gate] ?? g.gate}: ${g.why}`).join(" · ") : "every gate passed (reasons were not recorded for this older clip)"}`);
    const links = [{ label: "Read it", url: await link("read", it.clipId) }];
    if (!it.pulledBack) links.push({ label: "Pull it back", url: await link("pull", it.clipId) });
    links.push({ label: "Leave a note", url: await link("note", it.clipId) });
    lines.push({ text: it.pulledBack ? "Already pulled back." : "", links });
  }
  lines.push("A note (“never do this again” or “change this”) is read by the next round of checks. These links work for 7 days; after that, open Clipping in your studio.");
  const frame = emailFrame(title, lines, { label: "Open Clipping", url: `${env.PUBLIC_BASE_URL}/clipping` });
  return { subject: `${test ? "TEST · " : ""}${title} · ${env.APP_NAME}`, html: frame.html, text: frame.text };
}

/** Claim today's email: true when this run owns it (a new day, a failed earlier try, or a claim that died mid-send). */
async function claimDay(env: Env, date: string, now: number): Promise<string | null> {
  const id = newId("sdg");
  const stale = new Date(now - STALE_CLAIM_MS).toISOString();
  const r = await env.DB.prepare(
    `INSERT INTO sent_digests (id, local_date, status) VALUES (?, ?, 'sending')
     ON CONFLICT(local_date) DO UPDATE SET status = 'sending', updated_at = ?, stop = NULL, error = NULL
     WHERE sent_digests.status = 'failed' OR (sent_digests.status = 'sending' AND sent_digests.updated_at < ?)`,
  )
    .bind(id, date, nowIso(), stale)
    .run();
  if (!r.meta?.changes) return null;
  return (await env.DB.prepare("SELECT id FROM sent_digests WHERE local_date = ?").bind(date).first<{ id: string }>())?.id ?? null;
}

async function failed(env: Env, digestId: string | null, stop: DigestStop, reason: string): Promise<TickResult> {
  if (digestId) await env.DB.prepare("UPDATE sent_digests SET status = 'failed', stop = ?, error = ?, updated_at = ? WHERE id = ?").bind(stop, reason.slice(0, 300), nowIso(), digestId).run();
  await setHealth(env.DB, DIGEST_LIGHT, "red", `Today's sent-out email did not go out (${stop}): ${reason}`, "clipping");
  log.warn("sent_digest.failed", { stop });
  return { failed: stop };
}

/**
 * The hourly check: from 7 PM Central, once per local day, email what Do it for me posted since the
 * last email. No posts = no email. Posts and no delivered email = a named failure (red light), and the
 * clips stay unlisted so the next hour tries again.
 */
export async function sentDigestTick(env: Env, now = Date.now()): Promise<TickResult> {
  const { date, hour } = localClock(now, DIGEST_TZ);
  if (hour < DIGEST_HOUR) return "not_time";
  let items: DigestItem[];
  try {
    const done = await env.DB.prepare("SELECT status, updated_at FROM sent_digests WHERE local_date = ?").bind(date).first<{ status: string; updated_at: string }>();
    if (done && (done.status === "sent" || done.status === "practice")) return "already";
    items = await digestItems(env, "due");
  } catch (e) {
    return failed(env, null, "DIGEST_READ_FAILED", `The studio's records could not be read: ${safeError(e)}`);
  }
  if (!items.length) return "nothing";
  const digestId = await claimDay(env, date, now);
  if (!digestId) return "already";
  const to = await ownerEmail(env);
  if (!to || !routeRecipients(env, { kind: "heads_up", to: [to] }).length)
    return failed(env, digestId, "DIGEST_NO_RECIPIENT", "No one to send it to: the studio's owner email is missing, or studio notices to that address are switched off.");
  let r: { ok: boolean; providerId: string | null; error: string | null };
  try {
    const mail = await digestEmail(env, items, now);
    r = await sendEmail(env, { kind: "heads_up", to: [to], subject: mail.subject, html: mail.html, text: mail.text, refId: digestId });
  } catch (e) {
    r = { ok: false, providerId: null, error: safeError(e) };
  }
  if (!r.ok) return failed(env, digestId, "DIGEST_SEND_FAILED", r.error ?? "The email service did not take it.");
  const practice = (r.providerId ?? "").startsWith("practice_");
  const ids = items.map((i) => i.autoId);
  await env.DB.batch([
    env.DB.prepare(`UPDATE clip_auto SET digest_id = ? WHERE id IN (${ids.map(() => "?").join(",")})`).bind(digestId, ...ids),
    env.DB.prepare("UPDATE sent_digests SET status = ?, items = ?, provider_id = ?, updated_at = ? WHERE id = ?").bind(practice ? "practice" : "sent", items.length, r.providerId, nowIso(), digestId),
  ]);
  if (practice) await setHealth(env.DB, DIGEST_LIGHT, "grey", `Practice mode · today's sent-out email (${items.length} clip${items.length === 1 ? "" : "s"}) is listed, not sent. Set up Email on Setup.`, "setup-email");
  else await setHealth(env.DB, DIGEST_LIGHT, "green", `Sent ${date}: ${items.length} clip${items.length === 1 ? "" : "s"}`, null);
  log.info("sent_digest.sent", { items: items.length, practice });
  return practice ? "practice" : "sent";
}

/**
 * A TEST sent-out email to the host developer ONLY (DEVELOPER_EMAIL), from the newest auto-posted
 * clips, whatever was sent before. Marked TEST in the subject and body; marks nothing.
 */
export async function sendTestDigest(env: Env, now = Date.now()): Promise<{ ok: boolean; items: number; providerId?: string | null; error?: string }> {
  const to = developerEmail(env);
  if (!to) return { ok: false, items: 0, error: "no developer email" };
  const items = await digestItems(env, "recent");
  if (!items.length) return { ok: false, items: 0, error: "no auto-posted clips yet" };
  const mail = await digestEmail(env, items, now, true);
  const r = await sendEmail(env, { kind: "heads_up", to: [to], subject: mail.subject, html: mail.html, text: mail.text, refId: items[0].autoId, requested: true });
  log.info("sent_digest.test", { items: items.length, ok: r.ok });
  return { ok: r.ok, items: items.length, providerId: r.providerId, error: r.ok ? undefined : "send failed" };
}
