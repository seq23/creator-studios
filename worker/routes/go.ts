// /go/<id>: the link in a post (letter H, 21 Dec 2026). Opens with no login, like a short link.
//   GET /go/<id>   counts one click for that post (once per real visit) and sends the visitor on with a 302
//
// What it keeps: one number per post per day (post_clicks). NOT the visitor's IP address, user agent or
// cookies: nothing is read from the visit but "was this a person's browser opening it".
// What it never does:
//   - send anyone anywhere but an http(s) link of a public site name: the destination is checked by
//     safeLink again here, so a row written some other way is not followed. The id is the only input
//     (no ?url= parameter), so there is no open redirect to point at someone else's link.
//   - count a robot: link-preview fetchers, crawlers, prefetches and HEAD requests are sent on without a count
//   - let one studio's links be hammered: counting stops past a per-minute cap for the studio (the visitor
//     is still sent on: a reader is never stranded because the studio is busy)
//   - fail closed on the count: if D1 cannot count, the visitor still goes where the link goes
// Docs: Hono redirect, https://hono.dev/docs/api/context#redirect (302 default; we set it explicitly).
import { Hono, type Context } from "hono";
import type { Env, Vars } from "../env";
import { studioSlug } from "../env";
import { readStudioRules } from "../lib/studioRules";
import { effectiveLink, GO_ID_RE } from "../lib/postLinks";
import { log } from "../lib/log";
import { trackedLink, type TrackSource } from "@shared/postText";
import { clipTag } from "@shared/clipNumber";
import { page } from "./skip";

export const go = new Hono<{ Bindings: Env; Variables: Vars }>();
type C = Context<{ Bindings: Env; Variables: Vars }>;

/** Clicks one studio can count per minute. Over this, visitors are sent on and nothing is counted. */
export const CLICKS_PER_MINUTE = 300;
const WINDOW_S = 60;

const BOT = /bot|crawl|spider|slurp|preview|fetch|scan|monitor|probe|headless|lighthouse|curl|wget|python|java\/|okhttp|go-http|node-fetch|axios|libwww|httpclient|facebookexternalhit|embedly|quora|pinterest|whatsapp|telegram|discord|slack|skype|linkedin|twitter|vkshare|bytespider|yandex|baidu|duckduck|ahrefs|semrush|mj12|dotbot|petalbot/i;

/** True when the visit is a person's browser opening the link (not a robot, a prefetch or a probe). Pure. */
export function looksHuman(method: string, h: { get(name: string): string | null }): boolean {
  if (method !== "GET") return false;
  const ua = h.get("user-agent") ?? "";
  if (!ua || ua.length < 20 || BOT.test(ua)) return false;
  const purpose = `${h.get("purpose") ?? ""} ${h.get("sec-purpose") ?? ""} ${h.get("x-moz") ?? ""}`.toLowerCase();
  if (/prefetch|prerender/.test(purpose)) return false;
  const dest = h.get("sec-fetch-dest");
  if (dest && !["document", "iframe", "empty"].includes(dest) ) return false;
  return true;
}

function show(c: C, title: string, body: string, status: 404 | 410 | 503) {
  c.header("Cache-Control", "no-store");
  c.header("X-Robots-Tag", "noindex");
  return c.html(page(c.env.APP_NAME, title, body), status);
}

async function underCap(env: Env): Promise<boolean> {
  const now = Math.floor(Date.now() / 1000);
  const window = now - (now % WINDOW_S);
  try {
    const row = await env.DB.prepare(
      `INSERT INTO auth_limits (key, window_start, count) VALUES (?, ?, 1)
       ON CONFLICT (key) DO UPDATE SET count = CASE WHEN auth_limits.window_start = excluded.window_start THEN auth_limits.count + 1 ELSE 1 END,
         window_start = excluded.window_start
       RETURNING count`,
    ).bind(`go:${studioSlug(env)}`, window).first<{ count: number }>();
    return !!row && row.count <= CLICKS_PER_MINUTE;
  } catch {
    return false; // unsure: not counted (the visitor is still sent on)
  }
}

async function handle(c: C) {
  const id = c.req.param("id") ?? "";
  if (!GO_ID_RE.test(id)) return show(c, "Link not found", "<h1>This link does not work</h1><p>Check it was copied in full.</p>", 404);
  let row: { post_id: string; platform: string; link: string | null; number: number | null; version: number | null; dump_created_at: string | null } | null;
  try {
    row = await c.env.DB.prepare(
      `SELECT p.id AS post_id, p.platform, c.link, c.number, c.version, (SELECT d.created_at FROM dumps d WHERE d.id = c.dump_id) AS dump_created_at
         FROM posts p JOIN clips c ON c.id = p.clip_id WHERE p.go_id = ? AND c.status != 'deleted'`,
    ).bind(id).first();
  } catch (err) {
    log.warn("go.lookup_failed", { error: err instanceof Error ? err.message : String(err) });
    return show(c, "Try again", "<h1>One moment</h1><p>This link could not open just now. Please try again.</p>", 503);
  }
  if (!row) return show(c, "Link not found", "<h1>This link does not work</h1><p>Check it was copied in full.</p>", 404);
  let studioLink = "";
  try {
    studioLink = (await readStudioRules(c.env)).cta_link;
  } catch {
    studioLink = "";
  }
  // Her link for this post, else the studio's: the same safe-link check as when she saved it.
  const dest = effectiveLink(row.link, studioLink);
  if (!dest) return show(c, "Link taken down", "<h1>This link was taken down</h1><p>The person who shared it removed it.</p>", 410);
  if (looksHuman(c.req.method, c.req.raw.headers) && (await underCap(c.env))) {
    try {
      const day = new Date().toISOString().slice(0, 10);
      await c.env.DB.prepare("INSERT INTO post_clicks (post_id, day, clicks) VALUES (?, ?, 1) ON CONFLICT (post_id, day) DO UPDATE SET clicks = clicks + 1").bind(row.post_id, day).run();
    } catch (err) {
      log.warn("go.count_failed", { error: err instanceof Error ? err.message : String(err) });
    }
  }
  const source = row.platform as TrackSource;
  const tag = clipTag(row.dump_created_at ?? "", row.number ?? null, row.version ?? 1, c.env.AUDIENCE_TIMEZONE);
  c.header("Cache-Control", "no-store");
  c.header("X-Robots-Tag", "noindex");
  return c.redirect(trackedLink(dest, source, studioSlug(c.env), tag), 302);
}

go.get("/:id", handle);
go.on("HEAD", "/:id", handle);
