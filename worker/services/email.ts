// Email through Resend (section 11). Two senders (studio brief §4):
//   - login codes go through the PLATFORM sender (PLATFORM_RESEND_API_KEY / PLATFORM_EMAIL_FROM,
//     the host's Resend): a new studio has no email service yet, and she must be able to log in.
//     This is the ONLY piece shared across studios (README "Platform sender").
//   - every other email goes through the studio's OWN Resend (Setup → Email, stored encrypted;
//     else, on a host-accounts studio only, the host's RESEND_API_KEY Worker secret from
//     STUDIO_EMAIL_FROM with replies to the studio's owner: worker/lib/hostKeys.ts). Without one, Email is in practice mode: the message
//     is recorded in emails_sent, never sent, and the health light says so.
// With FAKE_SERVICES=1 nothing leaves the Worker; login codes come back to the caller so local
// development and tests can log in without a mailbox.
import type { Env } from "../env";
import { fakeServices } from "../env";
import { newId } from "../lib/ids";
import { setHealth } from "../lib/db";
import { log } from "../lib/log";
import { practice } from "../lib/practice";
import { isBlockedHost } from "../lib/mailbox";
import { queueForDigest } from "../lib/digestQueue";
import { parseUpgrades } from "@shared/upgrades";

export type EmailKind = "time_to_dump" | "clips_ready" | "posting_problem" | "connection_needs_you" | "weekly_recap" | "login_code" | "brief_ready" | "heads_up" | "niche_note" | "digest" | "posting_stopped";

export interface OutgoingEmail {
  kind: EmailKind;
  to: string[];
  subject: string;
  html: string;
  text: string;
  refId?: string | null;
  /** A send the host developer asked for by pressing a button (the [Test] heads-up). Not a notice. */
  requested?: boolean;
  /** Must reach her on its own, now, never as a line in the digest (a notice that is stale once its moment passes). */
  direct?: boolean;
  /** Needs her before the next weekly digest (worker/lib/digestQueue.ts); unset = decided by the kind. */
  urgent?: boolean;
}

export interface EmailResult {
  ok: boolean;
  providerId: string | null;
  error: string | null;
}

/** Resend's shared test sender: delivers only to the Resend account's own address. */
const fromDefault = (env: Pick<Env, "APP_NAME">) => `${(env.APP_NAME || "Studio").replace(/[<>"]/g, "")} <onboarding@resend.dev>`;

/** Which sender a message uses. Pure: login codes → the platform sender; everything else → the studio's own. */
export function senderFor(env: Pick<Env, "APP_NAME" | "RESEND_API_KEY" | "RESEND_FROM" | "RESEND_REPLY_TO" | "PLATFORM_RESEND_API_KEY" | "PLATFORM_EMAIL_FROM">, kind: EmailKind): { key: string | null; from: string; platform: boolean; replyTo: string | null } {
  if (kind === "login_code") return { key: env.PLATFORM_RESEND_API_KEY ?? null, from: env.PLATFORM_EMAIL_FROM || fromDefault(env), platform: true, replyTo: null };
  return { key: env.RESEND_API_KEY ?? null, from: env.RESEND_FROM || fromDefault(env), platform: false, replyTo: env.RESEND_REPLY_TO || null };
}

async function sendReal(env: Env, mail: OutgoingEmail): Promise<EmailResult> {
  const sender = senderFor(env, mail.kind);
  if (!sender.key) return { ok: false, providerId: null, error: sender.platform ? "The login email service is not set up on this studio." : "Resend is not connected." };
  // Last line of defence (rulings 1 and 2 Nov 2026): a studio that may not mail the host developer
  // never names her as the reply-to either, whatever set it.
  const replyTo = sender.replyTo && !(mail.kind !== "login_code" && !mail.requested && isBlockedHost(env, sender.replyTo)) ? sender.replyTo : null;
  const res = await fetch("https://api.resend.com/emails", {
    method: "POST",
    headers: { Authorization: `Bearer ${sender.key}`, "Content-Type": "application/json" },
    body: JSON.stringify({ from: sender.from, to: mail.to, subject: mail.subject, html: mail.html, text: mail.text, ...(replyTo ? { reply_to: replyTo } : {}) }),
  });
  if (!res.ok) return { ok: false, providerId: null, error: resendRefusal(res.status, await res.text().catch(() => "")) };
  const data = (await res.json()) as { id?: string };
  return { ok: true, providerId: data.id ?? null, error: null };
}

/** Resend's message with every address, key and long token taken out, short enough to show. Pure. */
export function scrubRefusal(message: string): string {
  return message
    .replace(/[^\s<>()"',;]+@[^\s<>()"',;]+/g, "[address]")
    .replace(/\bre_[A-Za-z0-9_]+/g, "[key]")
    .replace(/[A-Za-z0-9_-]{24,}/g, "[token]")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 160);
}

/**
 * Resend's refusal in plain words. The common ones: test mode (delivers only to the Resend account's
 * own address until a sending domain is verified) and a key tied to a domain that is not verified
 * (HTTP 400, found 21 Dec 2026 on two studios; Resend's legacy error has a `message` and no `name`).
 * Anything else keeps Resend's own error `name` and its message with every address, key and long
 * token scrubbed out, so a refusal is never just "answered 400" (Resend errors doc: name + message).
 */
export function resendRefusal(status: number, body: string): string {
  let name = "";
  let message = "";
  try {
    const j = JSON.parse(body) as { name?: unknown; message?: unknown };
    if (typeof j.name === "string" && /^[a-z_]{1,40}$/.test(j.name)) name = j.name;
    if (typeof j.message === "string") message = scrubRefusal(j.message);
  } catch {
    // not JSON: nothing of Resend's own words to keep
  }
  if (status === 401) return "Resend says this key is not valid.";
  if (status === 403 && /only send testing emails|verify a domain/i.test(body)) return "Resend is in test mode: it only delivers to the Resend account's own address until a sending domain is verified.";
  if (status === 429) return "Resend says we sent too many emails; it will work again shortly.";
  if (/domain/i.test(message) && /not verified|unverified/i.test(message)) return "Resend says this studio's key belongs to a domain that is not verified. Make a new Resend key on a verified domain and replace the studio's RESEND_API_KEY.";
  return `Resend answered ${status}${name ? ` (${name})` : ""}${message ? `: ${message}` : ""}`;
}

/**
 * Per-studio notify-to override (Worker secret NOTIFY_EMAIL; owner's ruling 22 Oct 2026 for Porch &
 * Party Studio: every studio email goes only to the host, none to the owner). Every kind except the
 * login code is re-addressed to NOTIFY_EMAIL alone; a login code still goes to the address typed on
 * the login page, so the owner can sign in.
 *
 * Then the host developer's own mailbox (DEVELOPER_EMAIL, in any spelling Gmail delivers: dots,
 * +tag, capitals) is taken off every notice of every studio but Porch & Party. Owner's rulings:
 * 1 Nov 2026 "I don't need creator studio emails at all, not even pnp studio", then 2 Nov 2026 "pnp
 * is different since im running it u can keep that one" (worker/lib/mailbox.ts HOST_EMAIL_STUDIOS).
 * Mail to the studio's own owner and notify list is untouched. Kept everywhere: login codes, and a
 * send she asked for by pressing a button (`requested`, the [Test] heads-up). Pure.
 */
export function routeRecipients(env: Pick<Env, "NOTIFY_EMAIL" | "DEVELOPER_EMAIL" | "STUDIO_SLUG">, mail: Pick<OutgoingEmail, "kind" | "to" | "requested">): string[] {
  if (mail.kind === "login_code") return mail.to;
  const override = (env.NOTIFY_EMAIL ?? "").trim().toLowerCase();
  const to = override ? [override] : mail.to;
  if (mail.requested) return to;
  return to.filter((a) => !isBlockedHost(env, a));
}

export async function sendEmail(env: Env, original: OutgoingEmail): Promise<EmailResult> {
  const mail: OutgoingEmail = { ...original, to: routeRecipients(env, original) };
  // Nobody left to tell (the 1 Nov 2026 ruling took the host developer off it): a named skip, never a
  // send to an empty list and never a red Email light.
  if (!mail.to.length) {
    log.info("email.suppressed", { kind: mail.kind, reason: "no_recipient_after_routing" });
    return { ok: true, providerId: null, error: null };
  }
  // Practice: the studio has no Resend of its own yet. Recorded (provider id practice_…), not sent.
  // One digest (per-studio switch emailDigest): the notice waits for the day's email (worker/lib/digest.ts).
  // Checked before any await, so a studio without the switch sends exactly as before.
  const queued = parseUpgrades(env.UPGRADES).emailDigest ? await queueForDigest(env, mail) : null;
  if (queued) {
    log.info("email.queued", { kind: mail.kind, recipients: mail.to.length });
    return { ok: true, providerId: `digest_${queued}`, error: null };
  }
  const practiceMail = mail.kind !== "login_code" && !fakeServices(env) && practice(env, "resend");
  const result = fakeServices(env)
    ? { ok: true, providerId: `fake_${newId("em")}`, error: null }
    : practiceMail
      ? { ok: true, providerId: `practice_${newId("em")}`, error: null }
      : await sendReal(env, mail);
  for (const to of mail.to) {
    await env.DB.prepare("INSERT INTO emails_sent (id, kind, to_email, subject, ref_id, provider_id) VALUES (?, ?, ?, ?, ?, ?)")
      .bind(newId("eml"), mail.kind, to, mail.subject, mail.refId ?? null, result.providerId)
      .run();
  }
  log.info("email.send", { kind: mail.kind, recipients: mail.to.length, ok: result.ok });
  // A refused send turns the Email light red with the reason, so the health board never says
  // "Ready to send" while nothing arrives. The next good send turns it green again.
  if (practiceMail) await setHealth(env.DB, "Email (Resend)", "grey", "Practice mode · emails are listed here, not sent. Set up Email on Setup.", "setup-email");
  else if (!fakeServices(env) && mail.kind !== "login_code") {
    if (!result.ok) await setHealth(env.DB, "Email (Resend)", "red", `The last email was not delivered: ${result.error ?? "Resend did not answer"}`, "connect-resend");
    else await setHealth(env.DB, "Email (Resend)", "green", "Ready to send", null);
  }
  return result;
}

/** A line of an email: plain words, or words with tappable links under them (each its own 44 px button). */
export type EmailLine = string | { text: string; links: { label: string; url: string }[] };

/** Plain, phone-friendly email frame. Every email says exactly what to click. */
export function emailFrame(title: string, lines: EmailLine[], cta?: { label: string; url: string }): { html: string; text: string } {
  const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
  const para = (t: string) => `<p style="font-size:16px;line-height:1.5;margin:0 0 12px">${esc(t)}</p>`;
  const htmlLine = (l: EmailLine) =>
    typeof l === "string"
      ? para(l)
      : `${l.text ? para(l.text) : ""}<p style="margin:0 0 20px">${l.links
          .map((k) => `<a href="${esc(k.url)}" style="display:inline-block;min-height:44px;line-height:44px;padding:0 16px;margin:0 8px 8px 0;border:2px solid #1f2328;border-radius:999px;color:#1f2328;text-decoration:none;font-weight:700;font-size:15px">${esc(k.label)}</a>`)
          .join("")}</p>`;
  const textLine = (l: EmailLine) => (typeof l === "string" ? l : [l.text, ...l.links.map((k) => `${k.label}: ${k.url}`)].filter(Boolean).join("\n"));
  const html = `<!doctype html><html><body style="margin:0;background:#f5f5f2;font-family:Helvetica,Arial,sans-serif;color:#1b1d21">
<div style="max-width:520px;margin:0 auto;padding:32px 20px">
<h1 style="font-family:Georgia,'Times New Roman',serif;font-size:26px;margin:0 0 16px">${esc(title)}</h1>
${lines.map(htmlLine).join("")}
${cta ? `<p style="margin:24px 0"><a href="${esc(cta.url)}" style="display:inline-block;background:#1f2328;color:#ffffff;text-decoration:none;font-weight:700;padding:14px 22px;border-radius:999px">${esc(cta.label)}</a></p>` : ""}
</div></body></html>`;
  const text = [title, "", ...lines.map(textLine), cta ? `\n${cta.label}: ${cta.url}` : ""].join("\n");
  return { html, text };
}
