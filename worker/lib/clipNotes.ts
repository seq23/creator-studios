// Her notes from the sent-out email (worker/routes/sentLinks.ts): "never do this again" or "change this".
// Each studio's notes live in its own D1, and the next round reads them: the buyer read (the model gate
// before a clip auto-posts, worker/lib/clipping.ts buyerRead) and the moment picker in the cut job
// (worker/jobs/clip_cut.ts spec.owner_notes → jobs/clipping.py ask_moments).
import type { Env } from "../env";
import { newId } from "./ids";

export type NoteKind = "never" | "change";
export type OwnerNote = { kind: NoteKind; note: string };

/** How many of her newest notes a prompt carries, and how long each may be. */
export const NOTES_IN_PROMPT = 20;
export const NOTE_MAX = 500;

/** Her words, tidied: one line of spaces, at most NOTE_MAX characters; empty when there are none. Pure. */
export function cleanNote(raw: unknown): string {
  return typeof raw === "string" ? raw.replace(/\s+/g, " ").trim().slice(0, NOTE_MAX) : "";
}

export async function addNote(env: Env, clipId: string, campaignId: string | null, kind: NoteKind, note: string, actor: string): Promise<string> {
  const id = newId("cnt");
  await env.DB.prepare("INSERT INTO clip_notes (id, clip_id, campaign_id, kind, note, actor) VALUES (?, ?, ?, ?, ?, ?)").bind(id, clipId, campaignId, kind, note, actor).run();
  return id;
}

/** Her newest notes, newest first. A failed read is an empty list here; the caller's gate then has less to go on, never more permission. */
export async function ownerNotes(env: Env): Promise<OwnerNote[]> {
  const { results } = await env.DB.prepare("SELECT kind, note FROM clip_notes ORDER BY created_at DESC, id DESC LIMIT ?").bind(NOTES_IN_PROMPT).all<OwnerNote>();
  return results.filter((n) => (n.kind === "never" || n.kind === "change") && n.note.trim());
}

/** The block a prompt carries: her "never again" list, then her changes. Empty string when she left none. Pure. */
export function notesPrompt(notes: OwnerNote[]): string {
  const never = notes.filter((n) => n.kind === "never").map((n) => `- ${n.note}`);
  const change = notes.filter((n) => n.kind === "change").map((n) => `- ${n.note}`);
  const out: string[] = [];
  if (never.length) out.push(`The studio owner said NEVER do these again (a clip that does any of them fails):\n${never.join("\n")}`);
  if (change.length) out.push(`The studio owner asked for these changes on earlier clips (follow them):\n${change.join("\n")}`);
  return out.join("\n\n");
}
