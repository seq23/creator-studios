// The digest queue (per-studio switch "emailDigest", shared/upgrades.ts; migration 0053). With the
// switch on, every notice but a login code or a send she asked for is queued here instead of sent
// on its own; worker/lib/digest.ts sends them as one email. Kept apart from digest.ts so the email
// service can call it without importing the sender back.
import type { Env } from "../env";
import { newId } from "./ids";
import { parseUpgrades } from "@shared/upgrades";

/** Kinds that mean posting stopped: they lead the digest, and on a weekly studio they are the reason to write before Monday. A mail may say otherwise (`urgent`). */
export const URGENT_KINDS = new Set(["posting_problem", "connection_needs_you"]);
/** Nudges: they ride a day that has real news but never make one, and a stale one is expired unsent. */
export const NUDGE_KINDS = new Set(["time_to_dump", "niche_note"]);
/** Kinds that always go on their own. */
const OWN_KINDS = new Set(["login_code", "digest", "posting_stopped"]);

export interface QueueableMail {
  kind: string;
  to: string[];
  subject: string;
  text: string;
  refId?: string | null;
  requested?: boolean;
  /** Sent on its own, never queued. */
  direct?: boolean;
  /** Needs her before the next weekly digest; when unset, URGENT_KINDS decides. */
  urgent?: boolean;
}

/**
 * Queue the notice when this studio digests its emails. Returns the queued item's id, or null when
 * the notice should be sent as it is. The emails_sent rows are written as for a send (provider
 * "digest_<id>"), so every "did we already tell her" check keeps working.
 */
export async function queueForDigest(env: Env, mail: QueueableMail): Promise<string | null> {
  if (!parseUpgrades(env.UPGRADES).emailDigest) return null;
  if (mail.requested || mail.direct || OWN_KINDS.has(mail.kind)) return null;
  const id = newId("dgi");
  // The body without its first line (the title, which is the subject again).
  const body = mail.text.replace(/\r/g, "").split("\n").slice(1).join("\n").trim().slice(0, 4000);
  await env.DB.prepare("INSERT INTO digest_items (id, kind, urgent, subject, body, ref_id) VALUES (?, ?, ?, ?, ?, ?)")
    .bind(id, mail.kind, (mail.urgent ?? URGENT_KINDS.has(mail.kind)) ? 1 : 0, mail.subject.slice(0, 200), body, mail.refId ?? null)
    .run();
  for (const to of mail.to) {
    await env.DB.prepare("INSERT INTO emails_sent (id, kind, to_email, subject, ref_id, provider_id) VALUES (?, ?, ?, ?, ?, ?)")
      .bind(newId("eml"), mail.kind, to, mail.subject, mail.refId ?? null, `digest_${id}`)
      .run();
  }
  return id;
}
