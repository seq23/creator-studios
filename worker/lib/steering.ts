// What steers moments and words beyond the brand profile (Creator Studio rebuild, phase 3): her Brand
// examples (switch "brandExamples") and her thumbs while uploads are being made (switch "liveFeedback").
// Each reaches a studio only with its switch on; off, these return nothing and nothing changes.
import type { Env } from "../env";
import { getSetting } from "./db";
import { upgradesFor } from "./upgrades";
import { brandExamplesLine, cleanBrandExamples, type BrandExample } from "@shared/brandExamples";
import { FEEDBACK_SHOWN, feedbackLine, type FeedbackNote } from "@shared/feedback";

export const BRAND_EXAMPLES_KEY = "brand_examples";

export async function readBrandExamples(env: Env): Promise<BrandExample[]> {
  return cleanBrandExamples(await getSetting<unknown>(env.DB, BRAND_EXAMPLES_KEY, [])).examples;
}

/** Her thumbs on this upload's clips (or the studio's newest, with no upload named), newest first. */
export async function readFeedback(env: Env, dumpId?: string): Promise<FeedbackNote[]> {
  const sql = dumpId ? "SELECT thumb, reason FROM clip_feedback WHERE dump_id = ? ORDER BY created_at DESC LIMIT ?" : "SELECT thumb, reason FROM clip_feedback ORDER BY created_at DESC LIMIT ?";
  const stmt = env.DB.prepare(sql);
  const { results } = await (dumpId ? stmt.bind(dumpId, FEEDBACK_SHOWN * 2) : stmt.bind(FEEDBACK_SHOWN * 2)).all<FeedbackNote>();
  return results;
}

/** The extra brand_profile keys a cut spec carries (strings, like every other section). */
export async function steeringProfile(env: Env, dumpId?: string): Promise<Record<string, string>> {
  const up = upgradesFor(env);
  const out: Record<string, string> = {};
  if (up.brandExamples) {
    const line = brandExamplesLine(await readBrandExamples(env));
    if (line) out.brand_examples = line;
  }
  if (up.liveFeedback) {
    // This upload's thumbs first; then the studio's newest, so a new upload starts where she left off.
    const own = dumpId ? await readFeedback(env, dumpId) : [];
    const line = feedbackLine(own.length ? own : await readFeedback(env));
    if (line) out.recent_feedback = line;
  }
  return out;
}

/** The same, as lines for the Worker's words pass prompt (per upload). */
export async function steeringLines(env: Env, dumpId: string, cache: Map<string, string>): Promise<string> {
  if (cache.has(dumpId)) return cache.get(dumpId)!;
  const p = await steeringProfile(env, dumpId);
  const line = [p.brand_examples ? `\n${p.brand_examples} Lean toward what she likes; never copy their words.` : "", p.recent_feedback ? `\nHer feedback on this upload's clips: ${p.recent_feedback} Follow it.` : ""].join("");
  cache.set(dumpId, line);
  return line;
}
