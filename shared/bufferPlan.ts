// The posting cap follows the studio's Buffer plan (owner, 11 Dec 2026: "others should be able to do
// more than 10 if they pay for buffer so its silly to limit them"). Buffer holds the next
// BUFFER_WINDOW_DAYS (7) of posts, so its scheduled-posts limit per channel is the most a channel can
// post in a week. Read on every Buffer check (worker/crons/buffer-sync.ts bufferState) from
// Organization.limits.scheduledPosts and, when Buffer sets one, Channel.weeklyPostingLimit.limit.
// Not read (no key yet, Buffer down, a field missing) = Buffer's free-plan limit, flagged so the
// caller logs it and Settings says so. Pure: the Worker, the app and the tests share it.
import { BUFFER_FREE_PLAN_POSTS_PER_CHANNEL } from "./constants";

/** What Buffer said about the plan, as stored on the Buffer connection's meta. */
export interface BufferPlanRead {
  /** Organization.limits.scheduledPosts: scheduled posts allowed per channel. */
  postsPerChannel: number | null;
  /** Channel.weeklyPostingLimit.limit by channel (tiktok, instagram, youtube, facebook), when Buffer sets one. */
  weekly?: Partial<Record<string, number>>;
  read_at?: string;
}

export interface BufferPlan {
  /** Scheduled posts per channel the plan allows. */
  postsPerChannel: number;
  weekly: Partial<Record<string, number>>;
  /** false = Buffer could not be read; postsPerChannel is the free-plan fallback. */
  fromBuffer: boolean;
}

const positiveInt = (v: unknown): v is number => typeof v === "number" && Number.isInteger(v) && v > 0;

/** The plan, or the free-plan fallback when Buffer's answer is missing or malformed. */
export function bufferPlan(read: BufferPlanRead | null | undefined): BufferPlan {
  if (!read || !positiveInt(read.postsPerChannel)) return { postsPerChannel: BUFFER_FREE_PLAN_POSTS_PER_CHANNEL, weekly: {}, fromBuffer: false };
  const weekly: Partial<Record<string, number>> = {};
  for (const [k, v] of Object.entries(read.weekly ?? {})) if (positiveInt(v)) weekly[k] = v;
  return { postsPerChannel: read.postsPerChannel, weekly, fromBuffer: true };
}

/** The most one channel may post in a week: the plan's per-channel limit, or Buffer's weekly limit when lower. */
export function planCap(plan: BufferPlan, channel: string): number {
  return Math.min(plan.postsPerChannel, plan.weekly[channel] ?? Infinity);
}

/** A channel's cap this week: her pacing setting, never above what her Buffer plan allows. */
export function channelCap(weeklySetting: number | undefined, plan: BufferPlan, channel: string): number {
  return Math.max(0, Math.min(weeklySetting ?? 0, planCap(plan, channel)));
}

/** Plain words for Settings and health lines. */
export function planWords(plan: BufferPlan): string {
  return plan.fromBuffer ? "your Buffer plan" : "Buffer's free plan (yours not read yet)";
}
