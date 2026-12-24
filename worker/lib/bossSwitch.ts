// The owner's stop switches in Boss OS (24 Dec 2026). Only her own studios ask: a studio whose registry
// entry has no bossSwitch address (var BOSS_SWITCH) never calls Boss OS and is never held by it. The address lives only in her own
// studios' registry entries, so a client studio's code names nobody. Protocol: GET <BOSS_SWITCH> →
// { v: 1, post, held: [[fromDay, toDay | null], ...] } in Chicago days. An answer that cannot be read holds.
import type { Env } from "../env";
import { zonedToUtc } from "../domain/slotting";

/** The first day this studio listens to Boss OS. A stop window that opened earlier counts from here. */
export const OBEYS_FROM = "2026-12-24";

export type Window = [string, string | null];
export type BossSwitch = { state: "on" | "held" | "unreadable"; held: Window[] };

/** Where this studio asks Boss OS about its stop switch (registry bossSwitch). */
export const switchUrl = (env: Env): string | null => env.BOSS_SWITCH || null;

const DAY = /^\d{4}-\d{2}-\d{2}$/;
const isWindow = (w: unknown): w is Window =>
  Array.isArray(w) && w.length === 2 && typeof w[0] === "string" && DAY.test(w[0]) && (w[1] === null || (typeof w[1] === "string" && DAY.test(w[1])));

export async function bossSwitch(env: Env, timeoutMs = 3000): Promise<BossSwitch> {
  const url = switchUrl(env);
  if (!url) return { state: "on", held: [] };
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) });
    if (!res.ok) return { state: "unreadable", held: [] };
    const body = (await res.json()) as { v?: unknown; post?: unknown; held?: unknown };
    if (body?.v !== 1 || typeof body.post !== "boolean" || !Array.isArray(body.held) || !body.held.every(isWindow)) return { state: "unreadable", held: [] };
    return { state: body.post ? "on" : "held", held: body.held };
  } catch {
    return { state: "unreadable", held: [] };
  }
}

/**
 * A stop that has ended moves every post still waiting, dated on or after its first day, later by the
 * stop's length, so nothing held comes out in one burst. Once per stop: the move and its marker are one
 * transaction, so two runs at once move it once. Posts already sent are never touched.
 */
export async function slideHeld(db: D1Database, held: Window[]): Promise<number> {
  let moved = 0;
  for (const [from, to] of held) {
    if (!to) continue;
    const start = from > OBEYS_FROM ? from : OBEYS_FROM;
    const days = Math.round((Date.parse(to) - Date.parse(start)) / 86400_000);
    if (days <= 0) continue;
    const key = `switch_slid:${from}..${to}`;
    const [y, m, d] = start.split("-").map(Number) as [number, number, number];
    const since = zonedToUtc(y, m, d, 0, 0, "America/Chicago");
    const shift = `strftime('%Y-%m-%dT%H:%M:%fZ', scheduled_at, '+${days} days')`;
    const once = "scheduled_at >= ? AND NOT EXISTS (SELECT 1 FROM settings WHERE key = ?)";
    const [a, b] = await db.batch([
      db.prepare(`UPDATE posts SET scheduled_at = ${shift} WHERE status = 'planned' AND ${once}`).bind(since, key),
      db.prepare(`UPDATE social_posts SET scheduled_at = ${shift} WHERE status = 'scheduled' AND ${once}`).bind(since, key),
      db.prepare("INSERT OR IGNORE INTO settings (key, value, updated_at) VALUES (?, 'true', ?)").bind(key, new Date().toISOString()),
    ]);
    moved += (a?.meta.changes ?? 0) + (b?.meta.changes ?? 0);
  }
  return moved;
}
