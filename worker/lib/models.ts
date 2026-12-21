// Which models a studio's jobs use (shared/models.json). Every studio asks the named free models.
// Gemini Flash goes first only when the studio has the pinnedModels upgrade AND its own free key
// (GEMINI_API_KEY); otherwise Gemini is skipped and the named OpenRouter and Workers AI models answer.
import type { Env } from "../env";
import { OPENROUTER_PINNED } from "@shared/models";
import { upgradesFor } from "./upgrades";

/**
 * The named free models are for EVERY studio (root fix B, 21 Dec 2026): openrouter/free served a 1.7B model
 * that ran out of tokens with no answer. The pinnedModels upgrade key stays in the registry, but nothing
 * switches the chain off any more.
 */
export const pinnedModels = (_env: Env): boolean => true;

/** The studio's Gemini key, only with the upgrade on and a key set. */
export function geminiKeyFor(env: Env): string | null {
  // Google may train on free-tier text, so a key alone is never enough: the studio's own upgrade must be on.
  if (!upgradesFor(env).pinnedModels) return null;
  const k = (env.GEMINI_API_KEY ?? "").trim();
  return k || null;
}

/** What a job spec carries about models: nothing with the upgrade off. */
export function aiModelsSpec(env: Env): { ai_models?: { pinned: true; gemini: boolean }; gemini_key?: string } {
  if (!pinnedModels(env)) return {};
  const key = geminiKeyFor(env);
  return { ai_models: { pinned: true, gemini: !!key }, ...(key ? { gemini_key: key } : {}) };
}

/** The Worker's own small calls (pitch drafts, brief edits): pinned words models, or null for the old router. */
export const workerModels = (env: Env): readonly string[] | null => (pinnedModels(env) ? OPENROUTER_PINNED.words : null);
