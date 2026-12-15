// Feedback while creating (Creator Studio rebuild, phase 3; per-studio switch "liveFeedback"): a
// thumbs up or down on a clip, with a reason, while its upload is still being made. The clips of that
// upload still waiting for words, and later cuts, follow it. Pure.

export const MAX_REASON_CHARS = 200;
/** How many recent reasons a new cut or words pass reads. */
export const FEEDBACK_SHOWN = 10;

export interface FeedbackNote {
  thumb: 1 | -1;
  reason: string;
}

export function cleanThumb(raw: unknown): 1 | -1 | null {
  return raw === 1 || raw === "up" ? 1 : raw === -1 || raw === "down" ? -1 : null;
}

export function cleanReason(raw: unknown): string {
  return String(raw ?? "").replace(/\s+/g, " ").trim().slice(0, MAX_REASON_CHARS);
}

/** One line for a prompt: what she liked and did not like, in her words, newest first. */
export function feedbackLine(notes: readonly FeedbackNote[]): string {
  const liked = notes.filter((n) => n.thumb === 1 && n.reason).map((n) => n.reason);
  const disliked = notes.filter((n) => n.thumb === -1 && n.reason).map((n) => n.reason);
  const ups = notes.filter((n) => n.thumb === 1).length;
  const downs = notes.length - ups;
  if (!notes.length) return "";
  const parts = [`She has given ${ups} thumbs up and ${downs} thumbs down on clips so far.`];
  if (liked.length) parts.push(`More like this: ${liked.slice(0, FEEDBACK_SHOWN).join("; ")}.`);
  if (disliked.length) parts.push(`Less like this: ${disliked.slice(0, FEEDBACK_SHOWN).join("; ")}.`);
  return parts.join(" ");
}
