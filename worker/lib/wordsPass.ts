// The words pass (studio fix A+B, 23 Oct 2026). When no AI words came during a cut, the clip engine
// ships NO stock lines: the clip comes back words_pending (no hook, no caption, no voice script) and
// Review holds Approve. This pass, on every hourly run, writes those words with the $0 sources
// (OpenRouter free models, else the studio's share of Cloudflare Workers AI, worker/lib/freeAi.ts),
// holds them to the engine's rules (shared/clipWords.ts reads jobs/script_rules.json; layer 5's
// content rules), composes the caption in the owner's exact layout, and only then clears
// words_pending. A words-pending clip never posts (worker/domain/sourceCheck.ts POSTABLE_CLIP_SQL)
// and is never voiced until its words are in; once they are, the automatic voice over runs.
// A clip still waiting after a day of tries turns the "Clip words" health light red (nothing silent).
// Guards: tests/unit/studio-fix-ab.test.ts.
import { activeLaneRules } from "./lanes";
import { steeringLines } from "./steering";
import { lanesOfClip, wordsGuideFor, wordsGuideLine, type AllLaneRules } from "@shared/lanes";
import { writerGate } from "./nicheBrief";
import { briefPrompt } from "@shared/nicheBrief";
import type { Env } from "../env";
import { fakeServices } from "../env";
import { log } from "./log";
import { getSetting, parseJson, recordEvent, setHealth, setSetting } from "./db";
import { readStudioRules } from "./studioRules";
import { getConnectionSecret } from "./connections";
import { getLlm } from "../services/openrouter";
import { freeAi } from "./freeAi";
import { DAILY_LIMIT_KEY } from "./freeAiState";
import { lockedProfile } from "../routes/mediakit";
import { contentRules } from "./photoPosts";
import { textProblems } from "@shared/contentRules";
import { normalizeHashtags } from "../jobs/cut";
import { autoVoiceDump, autoVoiceOn } from "./autoVoice";
import { voiceAfterRedo } from "./redoNow";
import { clipTypeLabel, cleanLine, cleanScript, composeCaption, swapCaptionTags, narratesPicture, copiesPattern, crowdedHookParts, ctaLine, hookPatternFor, hookPoints, hookVarietyProblem, isReasoning, sendLine, stripCta, wantsAiNote, type WordsRules } from "@shared/clipWords";
import { latestPlaybook } from "./niche";
import { feelLine } from "@shared/videoFeel";

/**
 * Clips per run (each is one free model call at most). 3 since 2 Nov 2026: five studios now carry the
 * host's OpenRouter key (Ashly Studio joined), and 3 x 24 x 5 = 360 stays inside 80% of the studios' 500
 * a day (validator free-quota-budgeted). 72 clips a day per studio is still more than a dump makes.
 */
export const WORDS_PER_RUN = 3;
/**
 * Only clips that can still be posted get words: New and approved. A rejected clip spent five of
 * the eight hourly tries on 24 Oct 2026 while the clips she would see waited; if she restores one,
 * it is New again and gets its words then.
 */
export const WORDS_STATUSES = "('draft', 'approved')";
/**
 * How long an on-demand words pass (worker/routes/ops.ts, rewrite-words) may write before it answers.
 * Each clip is one free-model call of up to a minute, so 8 clips ran past the 5 minutes after which the
 * request was cut (24 Oct 2026: `studio.mjs words sample1` printed only "fetch failed" and the voice
 * over for that run's clips never started). It stops between clips and says how many still wait; the
 * hourly lane (no deadline) or the next call writes the rest.
 */
export const OPS_WORDS_BUDGET_MS = 180_000;
/**
 * Model asks per clip per run. A refused answer (too long, a content rule, a hook that makes the dump
 * read alike) is asked again ONCE with the plain reason, instead of waiting an hour for a blind retry
 * (24 Oct 2026: three Porch & Party clips refused three hourly tries running, every one by the repeat
 * check). Two asks x WORDS_PER_RUN keeps an hourly run at 10 free-model calls at most.
 */
export const WORDS_ASKS_PER_CLIP = 2;
/** At most this many of the dump's hooks are listed for the model (all of them in a normal dump). */
export const USED_HOOKS_SHOWN = 60;
/** A try at most once every 50 minutes per clip (the hourly lane). */
export const WORDS_RETRY_MS = 50 * 60 * 1000;
/** After this many tries (a day of hourly runs) the health light goes red. */
export const WORDS_RED_AFTER = 24;
/**
 * The score's on-screen-words check (jobs/clipmaker.py score_clip: 10 points, and a clip still
 * waiting for its words is capped at WORDS_CAP there). Once its words are written the clip gets those
 * points back and the reason flips, so a clip is never scored high before it has a hook and never
 * stays docked after (owner, 24 Oct 2026).
 */
export const WORDS_POINTS = 10;
/** On-screen hook limits, as the engine reads them (jobs/clipmaker.py _readable_hook). */
export const HOOK_MAX_WORDS = 8;
export const HOOK_MAX_CHARS = 56;
export const WAITING_REASON = "The words are still being written";
export const WORDS_HIT = "Short, readable on-screen words";

/** The miss for a readable hook that could pull harder (jobs/clipmaker.py HOOK_WEAK). */
export const HOOK_WEAK = "The hook could be more specific";

/**
 * The score and reasons once the words are in: the clip gets its on-screen-words points back, graded
 * by how strong the hook is (hookPoints, the twin of jobs/clipmaker.py hook_points), so a strong hook
 * and a vague one never land on the same number. `base` is the score from before an earlier pass
 * cleared its words (rewriteWords keeps it, uncapped); without one the waiting score is used. Pure.
 */
export function scoreWithWords(score: number, reasons: string | null, hook?: string, base?: number | null): { score: number; score_reasons: string | null } {
  let list: string[] | null = null;
  try {
    const v = JSON.parse(reasons ?? "null");
    list = Array.isArray(v) ? v.map(String) : null;
  } catch {
    list = null;
  }
  if (list && !list.includes(WAITING_REASON)) return { score, score_reasons: reasons };
  const pts = hook === undefined ? WORDS_POINTS : hookPoints(hook, HOOK_MAX_WORDS);
  const strong = pts >= WORDS_POINTS;
  const rest = list ? list.filter((r) => r !== WAITING_REASON) : null;
  const out = rest ? (strong ? [...rest, WORDS_HIT] : [HOOK_WEAK, ...rest]) : null;
  const from = typeof base === "number" && Number.isFinite(base) ? base : score;
  return { score: Math.max(0, Math.min(100, Math.round(from) + pts)), score_reasons: out ? JSON.stringify(out) : reasons };
}

interface PendingClip {
  id: string;
  dump_id: string;
  number: number | null;
  start_s: number;
  end_s: number;
  clip_type: string | null;
  on_screen: string | null;
  uses_ai_images: number;
  words_tries: number;
  score: number;
  score_reasons: string | null;
  score_no_words: number | null;
  platforms?: string | null;
  full_video?: number | null;
  campaign_id?: string | null;
  /** Redo now (switch calendarQueue): the words to leave as they are, JSON (shared/redoNow.ts keptWords). */
  redo_keep?: string | null;
  redo_now?: string | null;
}

export interface DraftWords {
  hook: string;
  caption: string;
  hashtags: string[] | string;
  voice: string;
  beats?: string[] | string;
}

/** On-screen beats (owner, 7 Nov 2026): 2 to 4 short lines after the hook, each at most this many words. */
export const BEAT_MAX_WORDS = 6;
export const BEATS_MAX = 4;

/**
 * The model's answer made into the clip's words, or null when it must not ship: reasoning-shaped
 * or empty hook/caption, or words that break the studio's content rules. Pure.
 */
export type FinishedWords = { hook_text: string; caption: string; hashtags: string; voice_script: string | null; text_beats: string[] };

/**
 * The model's answer made into the clip's words, or the plain reason it must not ship (fed back to
 * the model on the next ask, so a refusal is never a blind retry): reasoning-shaped or empty
 * hook/caption, a hook too long to read, or words that break the studio's content rules. Pure.
 */
export function draftWords(
  draft: Partial<DraftWords> | null,
  rules: WordsRules,
  clip: { number: number | null; uses_ai_images: boolean; on_screen?: string | null; seconds?: number; voiced?: boolean },
  problems: (text: string) => string[],
): { words: FinishedWords; why: null } | { words: null; why: string } {
  const no = (why: string) => ({ words: null, why }) as const;
  if (!draft) return no("The answer was not one JSON object.");
  const rawHook = String(draft.hook ?? "");
  const rawBody = String(draft.caption ?? "");
  if (isReasoning(rawHook) || isReasoning(rawBody)) return no("It explained the task instead of writing the words.");
  const hook = cleanLine(rawHook, 120);
  let body = cleanLine(rawBody, 400);
  if (!hook || !body) return no("The hook or the caption was empty.");
  // Short enough to read on screen (jobs/clipmaker.py _readable_hook: 8 words, 56 characters).
  if (hook.split(/\s+/).length > HOOK_MAX_WORDS || hook.length > HOOK_MAX_CHARS) return no(`The hook “${hook}” is too long: at most ${HOOK_MAX_WORDS} words and ${HOOK_MAX_CHARS} characters.`);
  const beats = (Array.isArray(draft.beats) ? draft.beats : typeof draft.beats === "string" ? draft.beats.split(/\n|\|/) : [])
    .map((b) => cleanLine(String(b ?? ""), 80).replace(/[.]+$/, ""))
    .filter(Boolean)
    .slice(0, BEATS_MAX);
  const long = beats.find((b) => b.split(/\s+/).length > BEAT_MAX_WORDS);
  if (long) return no(`The on-screen line “${long}” is too long: at most ${BEAT_MAX_WORDS} words each.`);
  // Never narrate the picture (owner, 7 Nov 2026): the viewer can see it; every line adds what it can't.
  for (const line of [hook, ...beats, body]) {
    const said = narratesPicture(line, clip.on_screen, rules.place_words);
    if (said.length) return no(`“${line}” describes what is already on screen (${said.join(", ")}). Say who it is for, the moment, how easy it is or why now instead.`);
  }
  const k = Math.max(0, (clip.number ?? 1) - 1);
  body = sendLine(k, stripCta(body, rules) || body);
  const tags = normalizeHashtags(draft.hashtags).split(" ").filter(Boolean).slice(0, 5);
  const caption = composeCaption(body, ctaLine(rules, k), tags, wantsAiNote(rules, clip.uses_ai_images));
  const broken = [hook, caption].flatMap((t) => problems(t));
  if (broken.length) return no(broken[0]);
  // Automatic voice overs off (Porch & Party, owner 7 Nov 2026): no script is kept, so nothing is spoken.
  const maxVoice = clip.seconds ? Math.max(4, Math.floor(clip.seconds * 2.5)) : undefined;
  const voice = clip.voiced === false ? "" : cleanScript(String(draft.voice ?? ""), caption, rules.cta_phrases, maxVoice);
  return { words: { hook_text: hook, caption, hashtags: tags.join(" "), voice_script: voice || null, text_beats: beats }, why: null };
}

/** draftWords' words, or null when they must not ship. Pure. */
export function finishWords(
  draft: Partial<DraftWords> | null,
  rules: WordsRules,
  clip: { number: number | null; uses_ai_images: boolean; on_screen?: string | null; seconds?: number; voiced?: boolean },
  problems: (text: string) => string[],
): FinishedWords | null {
  return draftWords(draft, rules, clip, problems).words;
}

/** The largest {...} in a model answer, parsed; null when there is none. */
export function parseDraft(text: string): Partial<DraftWords> | null {
  const m = (text ?? "").match(/\{[\s\S]*\}/);
  if (!m) return null;
  try {
    const v = JSON.parse(m[0]) as Record<string, unknown>;
    return { hook: String(v.hook ?? ""), caption: String(v.caption ?? ""), hashtags: (v.hashtags as string[] | string) ?? [], voice: String(v.voice ?? ""), beats: Array.isArray(v.beats) ? v.beats.map(String) : typeof v.beats === "string" ? v.beats : [] };
  } catch {
    return null;
  }
}

/** Why a try got no words: the free daily limit (both free sources), a busy model, no answer, or words refused by the rules. */
export type WordsMiss = "daily_limit" | "busy" | "no_answer" | "refused";

/** The next midnight UTC (when OpenRouter's free daily limit resets). Pure. */
export function nextUtcMidnight(now: Date): string {
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1)).toISOString();
}

/** The setting that holds "OpenRouter's free daily limit is reached until <iso>" (cleared on reset; read by freeAiState.ts). */
export { DAILY_LIMIT_KEY };

async function askModel(env: Env, system: string, user: string, state: { dailyUntil: string | null }, now: Date): Promise<{ text: string | null; miss: WordsMiss | null }> {
  let miss: WordsMiss | null = null;
  const limited = !!state.dailyUntil && state.dailyUntil > now.toISOString();
  if (!limited && (await getConnectionSecret(env, "openrouter"))) {
    const llm = await getLlm(env);
    const r = await llm.complete({ system, user, json: true, maxTokens: 600, accept: (t) => !!parseDraft(t) });
    if (r.ok && parseDraft(r.text)) return { text: r.text, miss: null };
    if (r.limit === "daily") {
      // Named, not silent (Rule 0): no more OpenRouter calls until it resets; the light says so.
      state.dailyUntil = nextUtcMidnight(now);
      await setSetting(env.DB, DAILY_LIMIT_KEY, state.dailyUntil);
    }
    miss = r.limit === "daily" ? "daily_limit" : r.limit === "busy" ? "busy" : "no_answer";
  } else if (limited) {
    miss = "daily_limit";
  }
  // The studio's share of the free Cloudflare model (never raised, never paid).
  const f = await freeAi(env, [{ role: "system", content: system }, { role: "user", content: user }], 600);
  if (f.ok) return { text: f.content, miss: null };
  // No OpenRouter key: the Cloudflare share's own daily budget being used up is a daily limit too.
  return { text: null, miss: miss ?? (f.why === "budget_out" ? "daily_limit" : "no_answer") };
}

/** Practice mode: plain words that say what kind of clip it is (never a stock line from the engine). */
export function practiceDraft(c: Pick<PendingClip, "number" | "clip_type">): DraftWords {
  const kind = clipTypeLabel(c.clip_type) ?? "This clip";
  return { hook: `${kind}, start to finish`, caption: `${kind}: watch it come together, clip ${c.number ?? 1}.`, hashtags: ["#behindthescenes"], voice: `Here is how it came together.`, beats: ["Practice words"] };
}

/** The clip's lanes' wishes as one prompt line ("" with lanes off or nothing special). */
export function laneLine(c: Pick<PendingClip, "platforms" | "full_video" | "campaign_id">, all: AllLaneRules | null): string {
  if (!all) return "";
  const line = wordsGuideLine(wordsGuideFor(lanesOfClip({ platforms: parseJson<string[]>(c.platforms ?? null, []), full_video: c.full_video, campaign_id: c.campaign_id }), all));
  return line ? `\n${line}` : "";
}

/** One hourly run. Returns how many clips got their words, how many still wait, and how many are past a day. */
export async function wordsPass(env: Env, now = new Date(), opts: { deadline?: number } = {}): Promise<{ written: number; waiting: number; stuck: number; daily_limit_until: string | null; misses: Partial<Record<WordsMiss, number>> }> {
  const since = new Date(now.getTime() - WORDS_RETRY_MS).toISOString();
  const { results } = await env.DB.prepare(
    `SELECT id, dump_id, number, start_s, end_s, clip_type, on_screen, uses_ai_images, words_tries, score, score_reasons, score_no_words, platforms, full_video, campaign_id, redo_keep, redo_now FROM clips
     WHERE words_pending = 1 AND status IN ${WORDS_STATUSES} AND (words_tried_at IS NULL OR words_tried_at < ?) ORDER BY created_at LIMIT ?`,
  )
    .bind(since, WORDS_PER_RUN)
    .all<PendingClip>();
  let written = 0;
  const dumps = new Set<string>();
  const voiced_after: string[] = [];
  const misses: Partial<Record<WordsMiss, number>> = {};
  const saved = await getSetting<string | null>(env.DB, DAILY_LIMIT_KEY, null);
  const state = { dailyUntil: saved && saved > now.toISOString() ? saved : null };
  if (saved && !state.dailyUntil) await setSetting(env.DB, DAILY_LIMIT_KEY, null); // it reset: try again
  // The niche brief (owner, 7 Nov 2026): no writer writes for a studio whose brief is being researched
  // or failed; never generic copy. The clips wait, named on the brief's light (worker/lib/nicheBrief.ts).
  const gate = results.length ? await writerGate(env) : ({ ok: true, brief: null } as const);
  if (!gate.ok) {
    log.info("words.brief_stop");
    return { written: 0, waiting: results.length, stuck: 0, daily_limit_until: null, misses: {} };
  }
  if (results.length) {
    const rules = await readStudioRules(env);
    const profile = await lockedProfile(env);
    const cr = contentRules(env);
    const niche = await latestPlaybook(env).catch(() => null);
    const patterns = (niche?.hooks ?? []).slice(0, 6);
    const voiced = await autoVoiceOn(env);
    // Lanes (switch "lanes"): the hook style, caption length and hashtag count the clip's lanes ask for.
    const laneRules = await activeLaneRules(env);
    // Brand examples and her thumbs on this upload (switches brandExamples, liveFeedback; lib/steering.ts).
    const steerCache = new Map<string, string>();
    // The winners' way (owner, 7 Nov 2026, from the top room, picnic and party setup accounts):
    // never describe the picture; say who it is for, the moment, the ease, a true reason to book now.
    const system =
      `You write the words for one short vertical video clip for a small local business. Reply with ONE JSON object only: ` +
      `{"hook": "at most 8 words, shown big on screen for the first 2 seconds", "beats": ["2 to 4 short on-screen lines, at most ${BEAT_MAX_WORDS} words each, shown one after another"], "caption": "two or three plain sentences", "hashtags": ["3 or 4 tags: the town and the occasion"]` +
      (voiced ? `, "voice": "a short spoken voice-over, plain sentences"}. ` : `}. There is no voice over: the words on screen carry it. `) +
      `Write in their voice: ${profile?.voice || "warm and direct"}.${feelLine(profile)} Never mention: ${profile?.off_limits || "nothing listed"}. ` +
      (gate.brief ? `${briefPrompt(gate.brief, "tiktok")} ` : "") +
      `RULE ONE: never describe what is on screen. The viewer can see what is in the shot; never name the things in it. Every line adds what the video cannot show: who it is for and the moment ("POV: they think you did all this", "He says he doesn't need anything"), the problem it solves ("Hosting and already tired?"), the ease (one form, from your phone, we set up while they're out, no ladder), the outcome (they walk in, you take the credit), or a true reason to book now (how many weeks until the holiday). ` +
      `The hook is a written headline, never a line someone says in the video. Hook shapes that win: POV, the person it is for, the problem, reveal-first ("Wait for the bedroom…"), a true countdown. The buyer is the hero; the business stays behind the scenes. ` +
      `Never invent a customer, a review, a count of bookings or "almost sold out". Never invite anyone to visit, stop by, come by or tour: there is no shop. Only the services the business really offers. ` +
      `The hook is different from every hook already used: no shared two-word phrase, never the opening two other hooks already use, and never a word the list of crowded words names. Each clip gets its own hook pattern; follow it.` +
      (patterns.length ? ` Hooks that work in this niche, as patterns only (never word for word, and never their filler words): ${patterns.join(" | ")}.` : "") +
      (niche?.caption_style ? ` Captions in this niche read: ${niche.caption_style}.` : "") + ` ` +
      `No call to action in the caption (it is added after), no links, no prices${rules.prices ? " unless real" : ""}, no names or addresses, ` +
      `never mention automation, software or how the video was made. No lists, no markdown, no notes about the task.` +
      (rules.place_words.length ? ` Use one of these local towns naturally: ${rules.place_words.join(", ")}.` : "");
    for (const c of results) {
      // Out of time (an on-demand call): stop between clips; the rest are still waiting, never lost.
      if (opts.deadline !== undefined && Date.now() >= opts.deadline) break;
      // The other hooks in this dump that can still be seen or posted (New, approved, scheduled,
      // posted; a rejected or deleted clip never posts, so its hook takes no words away): the new
      // hook must not repeat one, open the way two of them do, or reuse a word two of them use.
      const { results: others } = await env.DB.prepare("SELECT hook_text FROM clips WHERE dump_id = ? AND id != ? AND status NOT IN ('deleted', 'rejected') AND hook_text != '' ORDER BY number")
        .bind(c.dump_id, c.id)
        .all<{ hook_text: string }>();
      const used = others.map((o) => o.hook_text);
      const crowd = crowdedHookParts(used, rules.place_words);
      const pattern = hookPatternFor(used.length, patterns, crowd.openings);
      // Redo now: what stays as it is. A kept hook is in the video already, so it is never judged again.
      const keep = new Set(parseJson<string[]>(c.redo_keep, []));
      const kept = keep.size ? await env.DB.prepare("SELECT hook_text, caption, hashtags, voice_script, text_beats FROM clips WHERE id = ?").bind(c.id).first<{ hook_text: string; caption: string; hashtags: string; voice_script: string | null; text_beats: string | null }>() : null;
      const keepHook = !!kept && keep.has("hook");
      const user =
        `Kind of clip: ${clipTypeLabel(c.clip_type) ?? "a short clip"}. Length: ${Math.round(c.end_s - c.start_s)} seconds.${c.on_screen ? ` On screen, in order: ${c.on_screen}` : ""}` +
        (used.length ? `\nHooks already used (write a different one): ${used.slice(0, USED_HOOKS_SHOWN).join(" | ")}` : "") +
        (crowd.openings.length ? `\nNever open the hook with: ${crowd.openings.join(", ")}.` : "") +
        (crowd.words.length ? `\nCrowded words, never in the hook: ${crowd.words.join(", ")}.` : "") +
        (pattern ? `\nHook pattern for this clip: ${pattern}` : "") +
        laneLine(c, laneRules) +
        (keepHook ? `\nThe hook stays as it is (it is in the video): ${kept!.hook_text}. Write the rest to go with it.` : "") +
        (await steeringLines(env, c.dump_id, steerCache));
      let words: FinishedWords | null = null;
      let miss: WordsMiss | null = null;
      let why: string | null = null;
      for (let ask = 0; ask < WORDS_ASKS_PER_CLIP && !words; ask++) {
        if (ask > 0 && opts.deadline !== undefined && Date.now() >= opts.deadline) break;
        const prompt = why ? `${user}\nYour last answer could not be used: ${why} Write a different one.` : user;
        const asked = fakeServices(env) ? { text: JSON.stringify(practiceDraft(c)), miss: null } : await askModel(env, system, prompt, state, now);
        if (!asked.text) {
          miss = asked.miss; // no answer at all (a limit, a busy model): another ask now would not help
          break;
        }
        const d = draftWords(parseDraft(asked.text), rules, { number: c.number, uses_ai_images: !!c.uses_ai_images, on_screen: c.on_screen, seconds: c.end_s - c.start_s, voiced }, (t) => textProblems(t, cr));
        // Practice mode's labelled stand-in names the clip type, so it is exempt from the variety check.
        why = d.why ?? (fakeServices(env) || keepHook ? null : hookVarietyProblem(d.words.hook_text, used, rules.place_words));
        const copied = !why && !fakeServices(env) && !keepHook ? copiesPattern(d.words!.hook_text, patterns) : null;
        if (copied) why = `It copies the pattern “${copied}” word for word: use it as a shape only, in your own words.`;
        if (!why) words = d.words;
      }
      if (!words) {
        const why: WordsMiss = miss ?? "refused";
        misses[why] = (misses[why] ?? 0) + 1;
        await env.DB.prepare("UPDATE clips SET words_tries = words_tries + 1, words_tried_at = ? WHERE id = ?").bind(now.toISOString(), c.id).run();
        continue;
      }
      const fresh = { hashtags: words.hashtags };
      if (kept) {
        const beats = parseJson<string[]>(kept.text_beats, []);
        words = {
          ...words,
          hook_text: keep.has("hook") ? kept.hook_text : words.hook_text,
          text_beats: keep.has("beats") ? beats : words.text_beats,
          voice_script: keep.has("voice") ? kept.voice_script : words.voice_script,
          caption: keep.has("caption") ? kept.caption : words.caption,
          hashtags: keep.has("hashtags") ? kept.hashtags : words.hashtags,
        };
        // The tags live inside the caption that posts: keep one, remake the other, and put them back together.
        if (keep.has("caption") && !keep.has("hashtags")) words.caption = swapCaptionTags(kept.caption, kept.hashtags, words.hashtags);
        else if (!keep.has("caption") && keep.has("hashtags")) words.caption = swapCaptionTags(words.caption, fresh.hashtags, kept.hashtags);
      }
      const scored = scoreWithWords(c.score, c.score_reasons, words.hook_text, c.score_no_words);
      await env.DB.prepare(
        "UPDATE clips SET hook_text = ?, caption = ?, hashtags = ?, voice_script = ?, text_beats = ?, score = ?, score_reasons = ?, score_no_words = NULL, words_pending = 0, redo_keep = NULL, words_tries = words_tries + 1, words_tried_at = ? WHERE id = ? AND words_pending = 1",
      )
        .bind(words.hook_text, words.caption, words.hashtags, words.voice_script, words.text_beats.length ? JSON.stringify(words.text_beats) : null, scored.score, scored.score_reasons, now.toISOString(), c.id)
        .run();
      written++;
      dumps.add(c.dump_id);
      if (c.redo_now?.includes("voice_after")) voiced_after.push(c.id);
    }
  }
  // Redo now with a new cut and a new voice over: the voice over waited for these words. It starts
  // before the automatic pass, which then skips a clip that has one (one voice job, never two).
  for (const id of voiced_after) await voiceAfterRedo(env, id);
  // Words in: the automatic voice over now voices those clips (it skips clips already voiced).
  for (const d of dumps) await autoVoiceDump(env, d).catch(() => log.warn("words.voice_failed"));
  const left = await env.DB.prepare(`SELECT COUNT(*) AS n, SUM(CASE WHEN words_tries >= ? THEN 1 ELSE 0 END) AS stuck FROM clips WHERE words_pending = 1 AND status IN ${WORDS_STATUSES}`)
    .bind(WORDS_RED_AFTER)
    .first<{ n: number; stuck: number | null }>();
  const waiting = Number(left?.n ?? 0);
  const stuck = Number(left?.stuck ?? 0);
  if (written) await recordEvent(env.DB, "clip.words_written", null, { clips: written });
  // The free daily limit is a named state, never a silent fallback (owner, 24 Oct 2026): the clips
  // wait (no words = no hook, never shown as ready, scored as waiting) and are written on the first
  // hourly run after it resets.
  const limited = !!state.dailyUntil && waiting > 0;
  const resets = state.dailyUntil ? `${state.dailyUntil.slice(11, 16)} UTC` : "";
  await setHealth(
    env.DB,
    "Clip words",
    stuck ? "red" : limited ? "yellow" : "green",
    stuck
      ? `${stuck} clip${stuck === 1 ? "" : "s"} still ${stuck === 1 ? "has" : "have"} no words after a day of tries (the free AI did not answer). They stay off the calendar; tap Try another version in Review to cut them again.`
      : limited
        ? `The free AI's daily limit is reached. ${waiting} clip${waiting === 1 ? " waits" : "s wait"} for ${waiting === 1 ? "its" : "their"} words, written on the first hourly run after it resets (${resets}). Until then ${waiting === 1 ? "it stays" : "they stay"} off the calendar.`
        : `OK · ${written} written this run, ${waiting} waiting`,
    stuck || limited ? "review-and-approve-clips" : null,
  );
  log.info("words.pass", { written, waiting, stuck, daily_limit: !!state.dailyUntil, ...misses });
  return { written, waiting, stuck, daily_limit_until: state.dailyUntil, misses };
}
