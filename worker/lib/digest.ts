// One digest email (Creator Studio rebuild, phase 1; per-studio switch "emailDigest").
// Owner, 15 Dec 2026: "the emails are too cumbersome it shouldnt send so many drastically reduce them".
// With the switch on, notices are queued (worker/lib/digestQueue.ts) and this hourly tick sends:
//  - one digest a day at her hour (Settings), or Mondays only, and only on a day with news: what went
//    out, what goes out next, what the check held or fixed, and every queued notice;
//  - "Posting stopped" notices (a failed post, a disconnected account) join that same day's digest, at
//    the top: one email a day at most (owner, 21 Dec 2026: "we dont need multiple emails a day").
//    Login codes and sends she asked for never wait.
// Claimed per slot before sending (email_digests), so an hourly re-run never sends twice; a failed
// digest is tried at most MAX_ATTEMPTS times that day, and the next day's digest carries its notices.
// A nudge ("Time to dump") never makes a day's news on its own; stale notices are expired, never sent.
import type { Env } from "../env";
import { getSetting } from "./db";
import { newId, nowIso } from "./ids";
import { log } from "./log";
import { localClock } from "./sentDigest";
import { emailFrame, sendEmail, type EmailLine } from "../services/email";
import { whenLine } from "../domain/photoPosts";
import { upgradesFor } from "./upgrades";
import { NUDGE_KINDS, URGENT_KINDS } from "./digestQueue";
import { PLATFORM_LABEL, type Platform } from "@shared/constants";

export const DIGEST_HOUR_KEY = "digest_hour";
export const DIGEST_DAYS_KEY = "digest_days";
export const DEFAULT_DIGEST_HOUR = 8;
const STALE_CLAIM_MS = 30 * 60_000;
const MAX_LINES = 10;
/** A failed digest is tried this many times on its day, then it waits for the next day. */
export const MAX_ATTEMPTS = 2;
/** How old a queued notice may be when the digest goes: nudges one day, the rest three (eight on a Mondays-only digest). */
const NUDGE_MAX_DAYS = 1;

export async function readDigestSchedule(env: Env): Promise<{ hour: number; days: "daily" | "monday" }> {
  const hour = await getSetting<number>(env.DB, DIGEST_HOUR_KEY, DEFAULT_DIGEST_HOUR);
  const days = await getSetting<string>(env.DB, DIGEST_DAYS_KEY, "daily");
  return { hour: Number.isInteger(hour) && hour >= 5 && hour <= 21 ? hour : DEFAULT_DIGEST_HOUR, days: days === "monday" ? "monday" : "daily" };
}

async function recipients(env: Env): Promise<string[]> {
  const list = await getSetting<string[]>(env.DB, "notify_emails", []);
  return list.length ? list : env.OWNER_EMAIL ? [env.OWNER_EMAIL] : [];
}

/** A queued notice's body as email lines: "Label: https://..." lines become buttons. Pure. */
export function bodyLines(body: string): EmailLine[] {
  const out: EmailLine[] = [];
  for (const raw of body.split("\n")) {
    const line = raw.trim();
    if (!line) continue;
    const m = /^(.{1,40}): (https?:\/\/\S+)$/.exec(line);
    if (m) {
      const last = out[out.length - 1];
      if (last && typeof last !== "string") last.links.push({ label: m[1]!, url: m[2]! });
      else out.push({ text: "", links: [{ label: m[1]!, url: m[2]! }] });
    } else out.push(line);
  }
  return out;
}

type Item = { id: string; kind: string; subject: string; body: string; created_at: string };

/** Claim a slot; null when another run has it, it was sent, or it already failed MAX_ATTEMPTS times. */
async function claim(env: Env, slot: string, now: number): Promise<string | null> {
  const id = newId("dig");
  const ok = await env.DB.prepare("INSERT OR IGNORE INTO email_digests (id, slot, status, attempts) VALUES (?, ?, 'sending', 1)").bind(id, slot).run();
  if (ok.meta.changes) return id;
  const row = await env.DB.prepare("SELECT id, status, updated_at, attempts FROM email_digests WHERE slot = ?").bind(slot).first<{ id: string; status: string; updated_at: string; attempts: number }>();
  if (!row) return null;
  const stale = row.status === "sending" && now - Date.parse(row.updated_at) > STALE_CLAIM_MS;
  if ((row.status === "failed" || stale) && row.attempts < MAX_ATTEMPTS) {
    await env.DB.prepare("UPDATE email_digests SET status = 'sending', attempts = attempts + 1, updated_at = ? WHERE id = ?").bind(nowIso(), row.id).run();
    return row.id;
  }
  return null;
}

/** Mark (never delete) the notices too old to still be news: they are not sent. Returns how many. */
export async function expireStale(env: Env, now: number, days: "daily" | "monday"): Promise<number> {
  const day = 86400_000;
  const nudgeKinds = [...NUDGE_KINDS];
  const marks = nudgeKinds.map(() => "?").join(",");
  const stamp = new Date(now).toISOString();
  const nudge = await env.DB.prepare(`UPDATE digest_items SET expired_at = ? WHERE digest_id IS NULL AND expired_at IS NULL AND kind IN (${marks}) AND created_at < ?`)
    .bind(stamp, ...nudgeKinds, new Date(now - NUDGE_MAX_DAYS * day).toISOString())
    .run();
  const rest = await env.DB.prepare(`UPDATE digest_items SET expired_at = ? WHERE digest_id IS NULL AND expired_at IS NULL AND kind NOT IN (${marks}) AND created_at < ?`)
    .bind(stamp, ...nudgeKinds, new Date(now - (days === "monday" ? 8 : 3) * day).toISOString())
    .run();
  return (nudge.meta.changes ?? 0) + (rest.meta.changes ?? 0);
}

async function finish(env: Env, digestId: string, items: Item[], ok: boolean, error: string | null): Promise<void> {
  await env.DB.prepare("UPDATE email_digests SET status = ?, items = ?, error = ?, updated_at = ? WHERE id = ?").bind(ok ? "sent" : "failed", items.length, error, nowIso(), digestId).run();
  if (!ok) return;
  for (const it of items) await env.DB.prepare("UPDATE digest_items SET digest_id = ? WHERE id = ? AND digest_id IS NULL").bind(digestId, it.id).run();
}

/**
 * RETIRED 21 Dec 2026 (worker/crons/index.ts no longer calls it): the hourly "Posting stopped" email
 * was a second email a day. Urgent notices now ride the day's digest (digestTick). Kept, with its
 * test, so it can come back; nothing schedules it.
 */
export async function stoppedTick(env: Env, now = Date.now()): Promise<"off" | "nothing" | "already" | "sent" | "failed"> {
  if (!upgradesFor(env).emailDigest) return "off";
  const { results } = await env.DB.prepare("SELECT id, kind, subject, body, created_at FROM digest_items WHERE urgent = 1 AND digest_id IS NULL ORDER BY created_at LIMIT 30").all<Item>();
  if (!results.length) return "nothing";
  const id = await claim(env, `stop:${new Date(now).toISOString().slice(0, 13)}`, now);
  if (!id) return "already";
  const lines: EmailLine[] = ["Something stopped a post from going out. Everything else keeps running."];
  for (const it of results) lines.push(`${it.subject}`, ...bodyLines(it.body));
  const n = results.length;
  const mail = emailFrame(n === 1 ? "Posting stopped" : `Posting stopped: ${n} things need you`, lines, { label: "Open the studio", url: `${env.PUBLIC_BASE_URL}/` });
  const to = await recipients(env);
  const r = to.length ? await sendEmail(env, { kind: "posting_stopped", to, subject: n === 1 ? `Posting stopped: ${results[0]!.subject}` : `Posting stopped: ${n} things need you`, ...mail }) : { ok: false, error: "no recipient" };
  await finish(env, id, results, r.ok, r.ok ? null : (r.error ?? "not sent"));
  log.info("digest.stopped", { items: n, ok: r.ok });
  return r.ok ? "sent" : "failed";
}

type PostLine = { platform: string; at: string; title: string; url: string | null };

/** The day's digest lines from what happened since `since`. Exported for tests. */
export async function digestContent(env: Env, since: string, now: number): Promise<{ news: boolean; lines: EmailLine[]; items: Item[]; out: number; next: number }> {
  const tz = env.AUDIENCE_TIMEZONE || "America/Chicago";
  const label = (p: string) => PLATFORM_LABEL[p as Platform] ?? p.charAt(0).toUpperCase() + p.slice(1);
  const { results: items } = await env.DB.prepare("SELECT id, kind, subject, body, created_at FROM digest_items WHERE digest_id IS NULL AND expired_at IS NULL ORDER BY urgent DESC, created_at LIMIT 40").all<Item>();
  const { results: wentOut } = await env.DB.prepare(
    `SELECT p.platform, p.posted_at AS at, c.hook_text AS title, p.url FROM posts p JOIN clips c ON c.id = p.clip_id WHERE p.status = 'posted' AND p.posted_at > ?
     UNION ALL SELECT s.platform, s.posted_at AS at, s.caption AS title, s.url FROM social_posts s WHERE s.status = 'posted' AND s.posted_at > ? ORDER BY at`,
  ).bind(since, since).all<PostLine>();
  const until = new Date(now + 24 * 3600_000).toISOString();
  const nowIsoStr = new Date(now).toISOString();
  const { results: next } = await env.DB.prepare(
    `SELECT p.platform, p.scheduled_at AS at, c.hook_text AS title, NULL AS url FROM posts p JOIN clips c ON c.id = p.clip_id WHERE p.status IN ('planned','in_buffer') AND p.scheduled_at >= ? AND p.scheduled_at < ?
     UNION ALL SELECT s.platform, s.scheduled_at AS at, s.caption AS title, NULL AS url FROM social_posts s WHERE s.status = 'scheduled' AND s.scheduled_at >= ? AND s.scheduled_at < ? ORDER BY at`,
  ).bind(nowIsoStr, until, nowIsoStr, until).all<PostLine>();
  const held = await env.DB.prepare("SELECT COUNT(*) AS n FROM events WHERE kind = 'post.held_by_check' AND created_at > ?").bind(since).first<{ n: number }>();
  const fixed = await env.DB.prepare("SELECT COUNT(*) AS n FROM events WHERE kind = 'post.fixed_by_check' AND created_at > ?").bind(since).first<{ n: number }>();
  const short = (t: string) => (t ?? "").replace(/\s+/g, " ").trim().slice(0, 70);
  const lines: EmailLine[] = [];
  // Something that stopped a post leads the one email of the day (it used to be its own hourly email).
  const stopped = items.filter((it) => URGENT_KINDS.has(it.kind));
  if (stopped.length) lines.push("Something stopped a post from going out. Everything else keeps running.");
  for (const it of stopped) lines.push({ text: `Posting stopped: ${it.subject}`, links: [] }, ...bodyLines(it.body));
  if (wentOut.length) {
    lines.push(`Went out: ${wentOut.length} post${wentOut.length === 1 ? "" : "s"}.`);
    for (const p of wentOut.slice(0, MAX_LINES)) lines.push(`${label(p.platform)}: ${short(p.title)}${p.url ? ` (${p.url})` : ""}`);
  }
  if (next.length) {
    lines.push(`Next 24 hours: ${next.length} post${next.length === 1 ? "" : "s"}. Open the calendar to take any off.`);
    for (const p of next.slice(0, MAX_LINES)) lines.push(`${whenLine(p.at, tz)} · ${label(p.platform)}: ${short(p.title)}`);
  }
  const heldN = held?.n ?? 0;
  const fixedN = fixed?.n ?? 0;
  if (heldN) lines.push(`The check held ${heldN} post${heldN === 1 ? "" : "s"} with stock words; other clips took their slots.`);
  if (fixedN) lines.push(`The check fixed the hashtags on ${fixedN} post${fixedN === 1 ? "" : "s"}.`);
  for (const it of items) if (!URGENT_KINDS.has(it.kind)) lines.push({ text: it.subject, links: [] }, ...bodyLines(it.body));
  // A nudge alone is never news: it only rides a day that has some.
  const news = items.some((it) => !NUDGE_KINDS.has(it.kind)) || wentOut.length > 0 || heldN > 0;
  return { news, lines: lines.map((l) => (typeof l !== "string" && !l.links.length ? l.text : l)), items, out: wentOut.length, next: next.length };
}

/** The day's digest. Runs hourly; sends once on the day, at or after her hour, only with news (a nudge alone is not news). */
export async function digestTick(env: Env, now = Date.now()): Promise<"off" | "not_time" | "nothing" | "no_recipient" | "already" | "sent" | "failed"> {
  if (!upgradesFor(env).emailDigest) return "off";
  const tz = env.AUDIENCE_TIMEZONE || "America/Chicago";
  const sched = await readDigestSchedule(env);
  await expireStale(env, now, sched.days);
  const clock = localClock(now, tz);
  if (clock.hour < sched.hour) return "not_time";
  if (sched.days === "monday") {
    const wd = new Intl.DateTimeFormat("en-US", { timeZone: tz, weekday: "short" }).format(new Date(now));
    if (wd !== "Mon") return "not_time";
  }
  const slot = `day:${clock.date}`;
  if (await env.DB.prepare("SELECT 1 AS x FROM email_digests WHERE slot = ? AND status = 'sent'").bind(slot).first()) return "already";
  const last = await env.DB.prepare("SELECT created_at FROM email_digests WHERE slot LIKE 'day:%' AND status = 'sent' ORDER BY created_at DESC LIMIT 1").first<{ created_at: string }>();
  const since = last?.created_at ?? new Date(now - 24 * 3600_000).toISOString();
  const c = await digestContent(env, since, now);
  if (!c.news) return "nothing";
  // No address to send to is not a failed send: no slot is claimed, so no failed row and no hourly retry.
  const to = await recipients(env);
  if (!to.length) {
    log.warn("digest.no_recipient", { items: c.items.length });
    return "no_recipient";
  }
  const id = await claim(env, slot, now);
  if (!id) return "already";
  const title = sched.days === "monday" ? "Your week in the studio" : "Today in your studio";
  const mail = emailFrame(title, c.lines, { label: "Open the calendar", url: `${env.PUBLIC_BASE_URL}/calendar` });
  const stoppedN = c.items.filter((it) => URGENT_KINDS.has(it.kind)).length;
  const parts = [stoppedN ? `${stoppedN} stopped` : "", c.out ? `${c.out} went out` : "", c.next ? `${c.next} coming up` : "", c.items.length - stoppedN ? `${c.items.length - stoppedN} note${c.items.length - stoppedN === 1 ? "" : "s"}` : ""].filter(Boolean);
  const r = await sendEmail(env, { kind: "digest", to, subject: `${title}: ${parts.join(", ") || "news"}`, ...mail });
  await finish(env, id, c.items, r.ok, r.ok ? null : (r.error ?? "not sent"));
  log.info("digest.day", { items: c.items.length, out: c.out, next: c.next, ok: r.ok });
  return r.ok ? "sent" : "failed";
}
