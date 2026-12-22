import type { Context, Next } from "hono";
import { unusedServices } from "./practice";
import type { SetupServiceId } from "@shared/setup";
import { getCookie, setCookie, deleteCookie } from "hono/cookie";
import type { Env, SessionUser, Vars } from "../env";
import { authMode } from "../env";
import type { Features, Me } from "@shared/types";
import { signSession, timingSafeEqual, verifySessionCookie } from "./crypto";
import { getSetting } from "./db";
import { freeAiUsedUp } from "./freeAiState";
import { newId, nowIso, addDays } from "./ids";
import { DEFAULT_FEATURES } from "@shared/constants";
import { parseClipping } from "@shared/clipping";
import { parseUpgrades } from "@shared/upgrades";
import { readWording } from "./creatorSettings";

export const SESSION_COOKIE = "ss_session";
export const MIN_STUDIO_TOKEN_LEN = 32;
export const NOELLE_ACTOR = "noelle (token)";
const SESSION_DAYS = 30;

type C = Context<{ Bindings: Env; Variables: Vars }>;

/**
 * The studio owner's login email: the address claimed through the first-login invite (D1
 * settings.owner_email) wins over the registry's OWNER_EMAIL var. Empty until one exists.
 */
export async function ownerEmail(env: Env): Promise<string> {
  const claimed = await getSetting<string | null>(env.DB, "owner_email", null);
  return (claimed || env.OWNER_EMAIL || "").trim().toLowerCase();
}

/** The host developer's login email (Worker secret DEVELOPER_EMAIL), normalised; empty when unset. */
export function developerEmail(env: Pick<Env, "DEVELOPER_EMAIL">): string {
  return (env.DEVELOPER_EMAIL ?? "").trim().toLowerCase();
}

/**
 * Who may log in: the owner (claimed address, else the registry var), the host developer
 * (DEVELOPER_EMAIL, full access like the owner, but never the owner: settings.owner_email is
 * untouched), plus the optional helper set in Settings.
 */
export async function allowedRole(env: Env, email: string): Promise<"owner" | "helper" | null> {
  const e = email.trim().toLowerCase();
  const owner = await ownerEmail(env);
  if (owner && e === owner) return "owner";
  const dev = developerEmail(env);
  if (dev && e === dev) return "owner";
  const helper = await getSetting<string | null>(env.DB, "helper_email", null);
  if (helper && e === helper.trim().toLowerCase()) return "helper";
  return null;
}

export async function ensureUser(env: Env, email: string, role: "owner" | "helper"): Promise<SessionUser> {
  const e = email.trim().toLowerCase();
  const existing = await env.DB.prepare("SELECT id, email, role FROM users WHERE email = ?").bind(e).first<SessionUser>();
  if (existing) {
    if (existing.role !== role) await env.DB.prepare("UPDATE users SET role = ? WHERE id = ?").bind(role, existing.id).run();
    return { ...existing, role };
  }
  const id = newId("usr");
  await env.DB.prepare("INSERT INTO users (id, email, role) VALUES (?, ?, ?)").bind(id, e, role).run();
  return { id, email: e, role };
}

export async function createSession(c: C, user: SessionUser): Promise<void> {
  const id = newId("ses", 24);
  const expires = addDays(nowIso(), SESSION_DAYS);
  await c.env.DB.prepare("INSERT INTO sessions (id, user_id, expires_at, last_seen_at) VALUES (?, ?, ?, ?)").bind(id, user.id, expires, nowIso()).run();
  await c.env.DB.prepare("UPDATE users SET last_login_at = ? WHERE id = ?").bind(nowIso(), user.id).run();
  const value = await signSession(c.env.SESSION_SECRET, id);
  const secure = c.env.PUBLIC_BASE_URL.startsWith("https://");
  setCookie(c, SESSION_COOKIE, value, {
    httpOnly: true,
    secure,
    sameSite: "Lax",
    path: "/",
    maxAge: SESSION_DAYS * 24 * 3600,
  });
}

export async function destroySession(c: C): Promise<void> {
  const cookie = getCookie(c, SESSION_COOKIE);
  const id = await verifySessionCookie(c.env.SESSION_SECRET, cookie);
  if (id) await c.env.DB.prepare("DELETE FROM sessions WHERE id = ?").bind(id).run();
  deleteCookie(c, SESSION_COOKIE, { path: "/" });
}

/** Who is asking: whoever holds a live session cookie (the email-code login), or nobody. */
export async function userFromRequest(c: C): Promise<SessionUser | null> {
  const cookie = getCookie(c, SESSION_COOKIE);
  const id = await verifySessionCookie(c.env.SESSION_SECRET, cookie);
  if (!id) return null;
  const row = await c.env.DB.prepare(
    "SELECT u.id, u.email, u.role, s.expires_at FROM sessions s JOIN users u ON u.id = s.user_id WHERE s.id = ?",
  )
    .bind(id)
    .first<SessionUser & { expires_at: string }>();
  if (!row) return null;
  if (row.expires_at < nowIso()) {
    await c.env.DB.prepare("DELETE FROM sessions WHERE id = ?").bind(id).run();
    return null;
  }
  return { id: row.id, email: row.email, role: row.role };
}

/**
 * Optional Bearer token auth for studio operator automation (e.g. Noelle on P&P Studio).
 * Fail closed: requires `env.NOELLE_STUDIO_TOKEN` to be non-empty and >= 32 chars, and never
 * authenticates `/api/auth/*` routes.
 */
export function studioTokenFromRequest(c: C): SessionUser | null {
  const path = c.req.path;
  if (path === "/api/auth" || path.startsWith("/api/auth/")) return null;
  const expected = (c.env.NOELLE_STUDIO_TOKEN ?? "").trim();
  if (expected.length < MIN_STUDIO_TOKEN_LEN) return null;
  const header = c.req.header("authorization");
  if (!header) return null;
  const match = /^Bearer\s+(\S+)$/i.exec(header.trim());
  if (!match) return null;
  if (!timingSafeEqual(match[1], expected)) return null;
  return { id: "noelle", email: NOELLE_ACTOR, role: "owner" };
}

/** Middleware: every /api route except the public ones. */
export async function requireUser(c: C, next: Next) {
  const user = (await userFromRequest(c)) ?? studioTokenFromRequest(c);
  if (!user) return c.json({ error: "Please log in.", fix_guide: "log-in" }, 401);
  c.set("user", user);
  await next();
}

export async function requireOwner(c: C, next: Next) {
  const user = c.get("user");
  if (!user || user.role !== "owner") return c.json({ error: "Only the owner can do this." }, 403);
  await next();
}

/** The signed-in person as the app sees them (GET /api/me, and /api/auth/me in code mode). */
/**
 * Clipping from the main studio (rebuild phase 5): with upgrade clipsLink, this studio's own Clipping
 * off and a clips studio named in its registry (an https address), the Clipping item links there
 * (clipsLink: true plus the address). Otherwise, when a clips studio is named, only its address comes
 * back, for the one small "Open your Clips studio" link (Porch & Party: its own Clipping runs, 21 Dec
 * 2026) and never a replacement for the page. Nothing named, or not https: nothing. Pure.
 */
export function clipsLinkFor(env: Pick<Env, "UPGRADES" | "CLIPPING" | "CLIPS_STUDIO_URL">): { clipsLink?: true; clipsStudioUrl?: string } {
  let origin: string;
  try {
    const u = new URL(env.CLIPS_STUDIO_URL ?? "");
    if (u.protocol !== "https:") return {};
    origin = u.origin;
  } catch {
    return {};
  }
  if (!parseUpgrades(env.UPGRADES).clipsLink || parseClipping(env.CLIPPING).on) return { clipsStudioUrl: origin };
  return { clipsLink: true, clipsStudioUrl: origin };
}

export async function meFor(env: Env, user: SessionUser): Promise<Me> {
  const features = await getSetting<Features>(env.DB, "features", { ...DEFAULT_FEATURES });
  return { id: user.id, email: user.email, role: user.role, appName: env.APP_NAME, ownerName: env.OWNER_NAME ?? "", features, authMode: authMode(env), practice: (env.PRACTICE ?? []).filter((s) => !unusedServices(env).has(s as SetupServiceId)), freeAiUsedUp: await freeAiUsedUp(env), clipping: parseClipping(env.CLIPPING).on, lanes: parseUpgrades(env.UPGRADES).lanes, workView: parseUpgrades(env.UPGRADES).workView, brandExamples: parseUpgrades(env.UPGRADES).brandExamples, ...clipsLinkFor(env), clipBusiness: parseUpgrades(env.UPGRADES).clipBusiness, wording: await readWording(env) };
}
