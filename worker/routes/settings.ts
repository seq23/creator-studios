// Settings (section 4): caps, times, threshold, emails, features, helper login, and the
// Health panel. Connections have their own file.
import { Hono } from "hono";
import type { Env, Vars } from "../env";
import { ownerEmail, requireOwner, requireUser } from "../lib/auth";
import { getSetting, listHealth, recordEvent, setSetting } from "../lib/db";
import { fail, isEmail, readJson } from "../lib/http";
import { DEFAULT_FEATURES, DEFAULT_RECYCLE_COOLDOWN_DAYS, DEFAULT_RUNWAY_THRESHOLD_WEEKS, DEFAULT_WEEKLY_CAPS, PLATFORMS, PLATFORM_LABEL } from "@shared/constants";
import { planCap, planWords } from "@shared/bufferPlan";
import { readBufferPlan } from "../lib/bufferPlan";
import type { Features, SettingsShape } from "@shared/types";
import { cleanSound, soundSettings, type SoundSettings } from "@shared/sound";
import { cleanRules, rulesProblem } from "@shared/studioRules";
import { defaultStudioRules, readStudioRules } from "../lib/studioRules";
import { stream } from "./media";
import { APPROVED_TAGS_KEY, approvedTags, ownPosting, POSTING_BACK_ON_KEY, POSTING_ON_KEY, readLongEdit, readStop, readVoiceMode, upgradesFor } from "../lib/upgrades";
import { cleanLongEdit, LONG_EDIT_DEFAULT, LONG_EDIT_KEY } from "@shared/longEdit";
import { cleanVoiceMode, VOICE_MODE_KEY } from "@shared/voiceMode";
import { cleanTagList } from "@shared/postCheck";
import { KEEP_ORIGINALS_KEY, PAY_HOW_KEY, PAY_HOW_MAX, WORDING_KEY, WORDINGS, YOUTUBE_CATEGORY_KEY, cleanPayHow, cleanWording, isYoutubeCategory } from "@shared/creatorSettings";
import { readKeepOriginals, readPayHow, readWording, readYoutubeCategory } from "../lib/creatorSettings";
import { DEFAULT_DIGEST_DAYS, DEFAULT_DIGEST_HOUR, DIGEST_DAYS_KEY, DIGEST_HOUR_KEY, readDigestSchedule } from "../lib/digest";

/** Camera sound and voice: the studio's registry defaults with anything saved in Settings on top. */
export async function readSound(env: Env): Promise<SoundSettings> {
  return soundSettings(env.STUDIO_SOUND, await getSetting<unknown>(env.DB, "sound", null));
}

export const settings = new Hono<{ Bindings: Env; Variables: Vars }>();
settings.use("*", requireUser);

export async function readSettings(env: Env): Promise<SettingsShape> {
  const [weekly_caps, buffer_plan, runway_threshold_weeks, notify_emails, posting_slots_source, features, recycle_cooldown_days, helper_email, pay_how, keep_originals, wording, youtube_category, owner] = await Promise.all([
    getSetting(env.DB, "weekly_caps", DEFAULT_WEEKLY_CAPS),
    readBufferPlan(env),
    getSetting(env.DB, "runway_threshold_weeks", DEFAULT_RUNWAY_THRESHOLD_WEEKS),
    getSetting<string[]>(env.DB, "notify_emails", []),
    getSetting<"research" | "custom">(env.DB, "posting_slots_source", "research"),
    getSetting<Features>(env.DB, "features", { ...DEFAULT_FEATURES }),
    getSetting(env.DB, "recycle_cooldown_days", DEFAULT_RECYCLE_COOLDOWN_DAYS),
    getSetting<string | null>(env.DB, "helper_email", null),
    readPayHow(env),
    readKeepOriginals(env),
    readWording(env),
    readYoutubeCategory(env),
    ownerEmail(env),
  ]);
  // No list of her own: the studio's owner, the claimed one first (lib/auth.ts ownerEmail). A claimed
  // studio has no OWNER_EMAIL secret, and [undefined] made every notice throw (22 Dec 2026).
  const emails = notify_emails.length ? notify_emails : owner ? [owner] : [];
  const upgrades = upgradesFor(env);
  const base: SettingsShape = {
    weekly_caps, buffer_plan, runway_threshold_weeks, notify_emails: emails, posting_slots_source, features, recycle_cooldown_days, helper_email, audience_timezone: env.AUDIENCE_TIMEZONE, sound: await readSound(env),
    upgrades,
    posting_on: true,
    posting_back_on: null,
    posting_hold: null,
    approved_hashtags: [],
    digest_hour: DEFAULT_DIGEST_HOUR,
    digest_days: DEFAULT_DIGEST_DAYS,
    long_edit: upgrades.longEdit ? await readLongEdit(env) : { ...LONG_EDIT_DEFAULT },
    voice_mode: await readVoiceMode(env),
    pay_how,
    keep_originals,
    wording,
    youtube_category,
  };
  // The phase 1 settings are read only where the studio has their switch, so a studio without them
  // reads exactly what it read before.
  if (!upgrades.pausePosting && !upgrades.postCheck && !upgrades.emailDigest) return base;
  const [own, approved_hashtags, digest, stop] = await Promise.all([
    ownPosting(env),
    upgrades.postCheck ? approvedTags(env) : [],
    upgrades.emailDigest ? readDigestSchedule(env) : { hour: DEFAULT_DIGEST_HOUR, days: DEFAULT_DIGEST_DAYS },
    readStop(env),
  ]);
  const posting_hold = stop.state === "held" || stop.state === "unreadable" ? stop.state : null;
  return { ...base, posting_hold, posting_on: own.on, posting_back_on: own.backOn, approved_hashtags, digest_hour: digest.hour, digest_days: digest.days };
}

settings.get("/", async (c) => c.json(await readSettings(c.env)));

settings.patch("/", requireOwner, async (c) => {
  const body = await readJson<Partial<SettingsShape>>(c);
  if (!body) return fail(c, 400, "Nothing to save.");
  if (body.weekly_caps) {
    const plan = await readBufferPlan(c.env);
    for (const p of PLATFORMS) {
      const n = Number(body.weekly_caps[p]);
      const max = planCap(plan, p);
      if (!Number.isInteger(n) || n < 0 || n > max) return fail(c, 422, `${PLATFORM_LABEL[p]} posts per week must be 0 to ${max} (${planWords(plan)}).`);
    }
    await setSetting(c.env.DB, "weekly_caps", { tiktok: body.weekly_caps.tiktok, instagram: body.weekly_caps.instagram, youtube: body.weekly_caps.youtube });
  }
  if (body.runway_threshold_weeks !== undefined) {
    const w = Number(body.runway_threshold_weeks);
    if (!(w >= 1 && w <= 8)) return fail(c, 422, "The runway warning must be 1 to 8 weeks.");
    await setSetting(c.env.DB, "runway_threshold_weeks", w);
  }
  if (body.notify_emails) {
    const emails = body.notify_emails.map((e) => String(e).trim().toLowerCase()).filter(Boolean);
    if (emails.some((e) => !isEmail(e))) return fail(c, 422, "One of the email addresses does not look right.");
    await setSetting(c.env.DB, "notify_emails", emails);
  }
  if (body.posting_slots_source) await setSetting(c.env.DB, "posting_slots_source", body.posting_slots_source === "custom" ? "custom" : "research");
  if (body.features) {
    const current = await getSetting<Features>(c.env.DB, "features", { ...DEFAULT_FEATURES });
    await setSetting(c.env.DB, "features", { ...current, ...body.features });
  }
  const up = upgradesFor(c.env);
  if (body.posting_on !== undefined) {
    if (!up.pausePosting) return fail(c, 422, "This studio does not have the Posting on switch yet.");
    await setSetting(c.env.DB, POSTING_ON_KEY, body.posting_on !== false);
    await setSetting(c.env.DB, POSTING_BACK_ON_KEY, null);
    await recordEvent(c.env.DB, body.posting_on === false ? "posting.paused" : "posting.resumed", null, {}, c.get("user").email);
  }
  if (body.approved_hashtags !== undefined) {
    if (!up.postCheck) return fail(c, 422, "This studio does not check hashtags yet.");
    await setSetting(c.env.DB, APPROVED_TAGS_KEY, cleanTagList(body.approved_hashtags));
  }
  if (body.digest_hour !== undefined || body.digest_days !== undefined) {
    if (!up.emailDigest) return fail(c, 422, "This studio does not send the digest yet.");
    if (body.digest_hour !== undefined) {
      const h = Number(body.digest_hour);
      if (!Number.isInteger(h) || h < 5 || h > 21) return fail(c, 422, "Pick an hour from 5 AM to 9 PM.");
      await setSetting(c.env.DB, DIGEST_HOUR_KEY, h);
    }
    if (body.digest_days !== undefined) await setSetting(c.env.DB, DIGEST_DAYS_KEY, body.digest_days === "monday" ? "monday" : "daily");
  }
  if (body.long_edit !== undefined) {
    if (!up.longEdit) return fail(c, 422, "This studio does not edit long videos yet.");
    await setSetting(c.env.DB, LONG_EDIT_KEY, cleanLongEdit(body.long_edit, await readLongEdit(c.env)));
  }
  if (body.voice_mode !== undefined) {
    if (body.voice_mode !== "auto" && body.voice_mode !== "offer") return fail(c, 422, "Pick Add them for me or Offer them in Review.");
    await setSetting(c.env.DB, VOICE_MODE_KEY, cleanVoiceMode(body.voice_mode));
  }
  if (body.pay_how !== undefined) {
    // Her payment details: only ever a string, never cut to fit (a half bank number is worse than none), never logged.
    if (typeof body.pay_how !== "string") return fail(c, 422, "How brands pay you must be text.");
    if (body.pay_how.trim().length > PAY_HOW_MAX) return fail(c, 422, `How brands pay you can be up to ${PAY_HOW_MAX} letters. Yours is ${body.pay_how.trim().length}.`);
    await setSetting(c.env.DB, PAY_HOW_KEY, cleanPayHow(body.pay_how));
  }
  if (body.keep_originals !== undefined) {
    if (typeof body.keep_originals !== "boolean") return fail(c, 422, "Keep my originals is on or off.");
    await setSetting(c.env.DB, KEEP_ORIGINALS_KEY, body.keep_originals);
  }
  if (body.wording !== undefined) {
    if (!WORDINGS.includes(body.wording)) return fail(c, 422, "Pick business words or creator words.");
    await setSetting(c.env.DB, WORDING_KEY, cleanWording(body.wording));
  }
  if (body.youtube_category !== undefined) {
    if (!isYoutubeCategory(body.youtube_category)) return fail(c, 422, "Pick one of the YouTube categories in the list.");
    await setSetting(c.env.DB, YOUTUBE_CATEGORY_KEY, String(body.youtube_category));
  }
  if (body.sound) await setSetting(c.env.DB, "sound", cleanSound(body.sound, await readSound(c.env)));
  if (body.recycle_cooldown_days !== undefined) {
    const d = Number(body.recycle_cooldown_days);
    if (!(d >= 30 && d <= 365)) return fail(c, 422, "The recycle wait must be 30 to 365 days.");
    await setSetting(c.env.DB, "recycle_cooldown_days", d);
  }
  if (body.helper_email !== undefined) {
    if (body.helper_email && !isEmail(body.helper_email)) return fail(c, 422, "That helper email does not look right.");
    await setSetting(c.env.DB, "helper_email", body.helper_email ? body.helper_email.trim().toLowerCase() : null);
    if (!body.helper_email) await c.env.DB.prepare("DELETE FROM sessions WHERE user_id IN (SELECT id FROM users WHERE role = 'helper')").run();
  }
  await recordEvent(c.env.DB, "settings.changed", null, { keys: Object.keys(body) }, c.get("user").email);
  return c.json(await readSettings(c.env));
});

/** Settings → Your clips (shared/studioRules.ts): the call to action, Made with AI, clips per dump, the bar, local words, prices, logo. */
settings.get("/rules", async (c) => {
  const rules = await readStudioRules(c.env);
  return c.json({ rules, defaults: defaultStudioRules(c.env), logo_url: rules.logo_r2_key ? "/api/settings/rules/logo" : null });
});

settings.patch("/rules", requireOwner, async (c) => {
  const body = await readJson<Record<string, unknown>>(c);
  if (!body) return fail(c, 400, "Nothing to save.");
  const problem = rulesProblem(body);
  if (problem) return fail(c, 422, problem, "your-clips");
  if (typeof body.logo_r2_key === "string" && !(await c.env.FILES.head(body.logo_r2_key))) return fail(c, 422, "That logo didn't finish uploading. Choose it again.", "your-clips");
  const current = await readStudioRules(c.env);
  const next = cleanRules(body, current);
  if (current.logo_r2_key && current.logo_r2_key !== next.logo_r2_key) await c.env.FILES.delete(current.logo_r2_key);
  await setSetting(c.env.DB, "studio_rules", next);
  await recordEvent(c.env.DB, "settings.rules_changed", null, { keys: Object.keys(body) }, c.get("user").email);
  return c.json({ rules: next, defaults: defaultStudioRules(c.env), logo_url: next.logo_r2_key ? "/api/settings/rules/logo" : null });
});

/** The end-card logo, for the Settings screen. */
settings.get("/rules/logo", async (c) => {
  const rules = await readStudioRules(c.env);
  if (!rules.logo_r2_key) return c.text("Not found", 404);
  return stream(c, c.env.FILES, rules.logo_r2_key, "image/png");
});

settings.get("/health", async (c) => c.json(await listHealth(c.env.DB)));

/** "Check everything now": re-check Buffer and every pasted key, rewrite the lights, return them. */
settings.post("/health/recheck", async (c) => {
  const { recheckEverything } = await import("../crons/buffer-sync");
  await recheckEverything(c.env);
  await recordEvent(c.env.DB, "health.recheck", null, {}, c.get("user").email);
  return c.json(await listHealth(c.env.DB));
});
