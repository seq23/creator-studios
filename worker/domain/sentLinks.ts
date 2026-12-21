// The links in the sent-out email (worker/lib/sentDigest.ts): /sent/<action>.<clipId>.<expiry>.<signature>.
// Each link is signed for ONE clip and ONE action (read, pull back, note) and stops working at its
// expiry; a Read link can never pull back, and a link for one clip never touches another. The
// signature is HMAC-SHA256 over a "sent-out:" message with the Worker's SESSION_SECRET (the same secret
// the /skip and /originals links use, kept apart by that prefix). No login: the link is the authority,
// and it can only show a clip, take it off the calendar, or store her note.
import { hmacHex, timingSafeEqual } from "../lib/crypto";

export const LINK_ACTIONS = ["read", "pull", "note"] as const;
export type LinkAction = (typeof LINK_ACTIONS)[number];

/** How long a link works (days): a link can wait a week for the weekly digest, then a week to be tapped. */
export const LINK_DAYS = 14;

const CLIP_ID = /^clp_[a-z0-9]{6,32}$/;

const message = (action: LinkAction, clipId: string, exp: number) => `sent-out:${action}:${clipId}:${exp}`;

/** A signed link token for one action on one clip, good until `exp` (unix seconds). */
export async function linkToken(secret: string, action: LinkAction, clipId: string, exp: number): Promise<string> {
  const sig = (await hmacHex(secret, message(action, clipId, exp))).slice(0, 32);
  return `${action}.${clipId}.${exp}.${sig}`;
}

export type ReadLink = { ok: true; action: LinkAction; clipId: string; exp: number; sig: string } | { ok: false; why: "bad" | "expired" };

/**
 * What a token names, or why not. A token whose signature fails is "bad" whatever else it says; only a
 * correctly signed token can be "expired" (so an expired page never confirms a forged id exists).
 */
export async function readLinkToken(secret: string, token: string, now = Date.now()): Promise<ReadLink> {
  const parts = String(token ?? "").split(".");
  if (parts.length !== 4 || !secret) return { ok: false, why: "bad" };
  const [action, clipId, expRaw, sig] = parts;
  if (!(LINK_ACTIONS as readonly string[]).includes(action) || !CLIP_ID.test(clipId) || !/^\d{9,11}$/.test(expRaw) || !/^[0-9a-f]{32}$/.test(sig)) return { ok: false, why: "bad" };
  const exp = Number(expRaw);
  const want = (await hmacHex(secret, message(action as LinkAction, clipId, exp))).slice(0, 32);
  if (!timingSafeEqual(sig, want)) return { ok: false, why: "bad" };
  if (exp * 1000 <= now) return { ok: false, why: "expired" };
  return { ok: true, action: action as LinkAction, clipId, exp, sig };
}

/** The expiry for links minted now. */
export const linkExpiry = (now = Date.now()) => Math.floor(now / 1000) + LINK_DAYS * 86_400;
