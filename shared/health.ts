// Health lights as the screens show them (section 11). One list for every screen that lists
// them: Home's card and Settings' Health section read the same rows and must fold them the same
// way, or Home shows "buffer" and "Buffer" as two lights (25 Sep 2026).
//
// A row under a bare service name gets a plain label, and is hidden when the fuller row for the
// same thing exists. A pasted key is only re-checked when she asks, so an old green is not "Working".
import type { HealthItem } from "./types";

export const SERVICE_NAMES: Record<string, { label: string; supersededBy?: string; pastedKey?: boolean }> = {
  buffer: { label: "Buffer", supersededBy: "Buffer" },
  resend: { label: "Email (Resend)", supersededBy: "Email (Resend)" },
  github: { label: "Job runner (GitHub)", supersededBy: "Job runner (GitHub)" },
  openrouter: { label: "AI (OpenRouter)", pastedKey: true },
  firecrawl: { label: "Web research (Firecrawl)", pastedKey: true },
  hunter: { label: "Hunter (brand contacts)", pastedKey: true },
  meta: { label: "Instagram stats", supersededBy: "Instagram stats" },
  google: { label: "YouTube stats", supersededBy: "YouTube stats" },
  tiktok: { label: "TikTok stats", supersededBy: "TikTok stats" },
  elevenlabs: { label: "Voice overs · ElevenLabs", supersededBy: "Voice · ElevenLabs" },
  // rows the voice code writes under its own names (kept), shown under the screen's name
  Voice: { label: "Voice overs" },
  "Voice · ElevenLabs": { label: "Voice overs · ElevenLabs" },
  // connected editors (docs/EDITORS.md)
  opusclip: { label: "Editor · Opus Clip", pastedKey: true },
  vizard: { label: "Editor · Vizard", pastedKey: true },
  klap: { label: "Editor · Klap", pastedKey: true },
  submagic: { label: "Editor · Submagic", pastedKey: true },
  descript: { label: "Editor · Descript", pastedKey: true },
};

export const LIGHT_ORDER: Record<HealthItem["light"], number> = { red: 0, yellow: 1, grey: 2, green: 3 };

export type HealthRow = HealthItem & { label: string; stale: boolean };

/** A green pasted-key light older than this is not re-stated as "Working". */
export const STALE_AFTER_MS = 7 * 24 * 60 * 60 * 1000;
export const STALE_WORD = "Worked when last checked";

/** The one rule for every screen with a green dot (Health lights, Connect's key cards). */
export function isOldCheck(service: string, checkedAt: string, now = Date.now()): boolean {
  return Boolean(SERVICE_NAMES[service]?.pastedKey) && now - Date.parse(checkedAt) > STALE_AFTER_MS;
}

/** The row a service's light is written to: its bare name, unless a fuller row speaks for it. */
export function lightName(service: string): string {
  return SERVICE_NAMES[service]?.supersededBy ?? service;
}

/** Rows without the bare ones a fuller row replaced. Hidden here, never deleted. */
export function currentRows<T extends { name: string }>(rows: T[]): T[] {
  const names = new Set(rows.map((r) => r.name));
  return rows.filter((r) => lightName(r.name) === r.name || !names.has(lightName(r.name)));
}

/** Plain labels, superseded rows dropped, old pasted-key greens turned grey, worst light first, then by name. */
export function foldHealth(health: HealthItem[] | null | undefined, now = Date.now()): HealthRow[] {
  return currentRows(health ?? [])
    .map((h) => {
      const s = SERVICE_NAMES[h.name];
      const stale = h.light === "green" && isOldCheck(h.name, h.checked_at, now);
      return { ...h, light: stale ? ("grey" as const) : h.light, label: s?.label ?? h.name, stale };
    })
    .sort((a, b) => LIGHT_ORDER[a.light] - LIGHT_ORDER[b.light] || a.label.localeCompare(b.label));
}
