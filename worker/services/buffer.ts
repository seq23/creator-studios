// Buffer posting (section 10). Buffer's public API is GraphQL at https://api.buffer.com
// with a personal key (free plan: 3,000 requests per 30 days, so callers budget). The
// client is behind one interface so the fake and the real one are interchangeable and
// the rest of the dashboard never learns which is in play.
import type { Env } from "../env";
import { fakeServices } from "../env";
import type { Platform } from "@shared/constants";
import type { BufferPlanRead } from "@shared/bufferPlan";
import { getConnectionSecret } from "../lib/connections";
import { log } from "../lib/log";
import { readYoutubeCategory } from "../lib/creatorSettings";

export interface BufferChannel {
  id: string;
  platform: Platform;
  handle: string;
  connected: boolean;
  /** Queue paused inside Buffer: nothing publishes until she presses Resume there. */
  paused?: boolean;
  /** The platform's own id for the account (YouTube: the UC… channel id), from Buffer's `serviceId`. */
  service_id?: string | null;
  /** The account's public link (Buffer's `externalLink`). */
  link?: string | null;
}

/**
 * Her Facebook Page as Buffer lists it (Service enum "facebook", developers.buffer.com reference). Kept
 * apart from BufferChannel: Facebook is not one of the clip platforms (caps, calendar), only photo
 * posts go there (owner, 13 Nov 2026: Facebook through the posting service she already connected).
 */
export interface BufferFacebookPage {
  id: string;
  handle: string;
  connected: boolean;
  paused?: boolean;
}

export interface BufferPostStatus {
  id: string;
  /** unknown = the read did not get through; the post is left as it is. */
  status: "queued" | "posted" | "failed" | "unknown";
  url: string | null;
  error: string | null;
  /** Buffer answered that it no longer has this post. */
  gone?: boolean;
}

/** What the owner reads when a tap needed a post out of Buffer and Buffer did not confirm it. */
export const TAKE_BACK_REFUSED = "Buffer did not let us take it back. Delete it in Buffer now, then try again (connect Buffer here first if it is disconnected).";

export const ALREADY_OUT = "This one already went out.";

/** Take a queued post out of Buffer. "out": Buffer confirms it is gone. "sent": its time has come and
 * Buffer says it was published, so it is left for the read-back (taking it off would let the same clip
 * go out again). "kept": not confirmed, so the caller changes nothing about the post. */
export async function takeBack(client: Pick<BufferClient, "deletePost" | "getPost">, id: string, dueAt: string): Promise<"out" | "sent" | "kept"> {
  if (dueAt <= new Date().toISOString()) {
    const st = await client.getPost(id);
    if (st.status === "posted") return "sent";
    if (st.status === "unknown" && !st.gone) return "kept";
  }
  return (await client.deletePost(id)) ? "out" : "kept";
}

/** Buffer's own error code for a post it does not have (developers.buffer.com/guides/error-handling.md). */
const notFound = (e: unknown) => (e as { code?: unknown } | null)?.code === "NOT_FOUND";

/** One number Buffer gives for a sent post (docs: developers.buffer.com/guides/post-metrics). */
export interface BufferMetric {
  type: string;
  name: string;
  value: number;
  unit: string;
}
/** A sent post as Buffer lists it with its numbers. `metrics` null = Buffer has none for it yet. */
export interface SentPostRead {
  id: string;
  channelId: string | null;
  dueAt: string | null;
  metrics: BufferMetric[] | null;
  metricsUpdatedAt: string | null;
}
/** Why a read of numbers did not happen. Every kind means "could not check": never a zero. */
export type BufferFailKind = "no_access" | "rate_limited" | "bad_key" | "unavailable";
/** Requests left in Buffer's windows (the RateLimit headers), null where Buffer did not say. */
export interface BufferLimits {
  r15m: number | null;
  r24h: number | null;
  r30d: number | null;
}
export type SentPostsRead =
  | { ok: true; posts: SentPostRead[]; pages: number; complete: boolean; limits: BufferLimits }
  | { ok: false; kind: BufferFailKind; limits: BufferLimits };
export interface ReadSentPostsArgs {
  organizationId: string;
  channelIds: string[];
  /** ISO time: only posts due after it are listed. */
  startDate: string;
  /** Pages of 50 at most; paging stops sooner once every wanted id has been seen. */
  maxPages: number;
  wanted: ReadonlySet<string>;
}
export const SENT_PAGE_SIZE = 50;

/** One post for one channel. `title` is the clip's hook (YouTube requires a title). */
export interface CreatePostArgs {
  channelId: string;
  platform: Platform | "facebook";
  text: string;
  title: string;
  mediaUrl: string;
  scheduledAt: string;
  /** The clip carries an automatic or added voice over in her cloned voice: disclosed to the platform. */
  aiGenerated?: boolean;
  /** A full video for YouTube: the privacy she picked (Public / Unlisted / Private). */
  privacy?: "public" | "unlisted" | "private";
  /** A photo post: these images, in order, instead of the video at mediaUrl. */
  imageUrls?: string[];
}

/**
 * The post's assets: one entry per file, each exactly one of image or video (developers.buffer.com
 * examples/create-image-post: "an ordered list where each entry specifies exactly one of image,
 * video, or document"). Pure.
 */
export function postAssets(input: Pick<CreatePostArgs, "mediaUrl" | "imageUrls">): Record<string, unknown>[] {
  return input.imageUrls?.length ? input.imageUrls.map((url) => ({ image: { url } })) : [VIDEO_ASSET(input.mediaUrl)];
}

/**
 * Per-platform metadata Buffer requires. Found in the Phase 0 live test (26 Sep 2026): without it
 * Buffer refused every Instagram post ("Instagram posts require a type (post, story, or reel).")
 * and every YouTube post ("YouTube posts require a title., YouTube posts require a category.").
 * TikTok needs none. Category 26 = Howto & Style.
 */
export const YOUTUBE_CATEGORY_ID = "26";
//
// aiGenerated: a clip with a voice over in her cloned voice is AI-generated audio. Buffer's schema
// (introspected with the live key, 26 Sep 2026) has `isAiGenerated: Boolean` on
// TikTokPostMetadataInput, InstagramPostMetadataInput and YoutubePostMetadataInput ("Whether the
// post discloses AI-generated content"); each platform shows its own AI label from it.
export function postMetadata(platform: Platform | "facebook", title: string, aiGenerated = false, privacy: "public" | "unlisted" | "private" = "public", photos = 0, categoryId: string = YOUTUBE_CATEGORY_ID): Record<string, unknown> | undefined {
  const ai = aiGenerated ? { isAiGenerated: true } : {};
  // Photo posts (owner, 13 Nov 2026: photo sets on Instagram and TikTok too). Buffer reference:
  // InstagramPostMetadataInput.type is required (PostType: post | carousel | reel | story…), and
  // TikTokPostMetadataInput.title is "the title of the TikTok post (for photo posts)".
  if (photos > 0 && platform === "instagram") return { instagram: { type: photos > 1 ? "carousel" : "post", shouldShareToFeed: true, ...ai } };
  if (photos > 0 && platform === "tiktok") return { tiktok: { title: title.replace(/\s+/g, " ").trim().slice(0, 90) || "New post" } };
  if (platform === "instagram") return { instagram: { type: "reel", shouldShareToFeed: true, ...ai } };
  // FacebookPostMetadataInput.type is required (PostTypeFacebook: post | reel | story). A photo set
  // or a video both go out as a Page post.
  if (platform === "facebook") return { facebook: { type: "post" } };
  if (platform === "youtube") {
    const t = title.replace(/\s+/g, " ").trim().slice(0, 100) || "New video";
    // privacy: YoutubePrivacy enum (public | unlisted | private), introspected 26 Sep 2026.
    return { youtube: { title: t, categoryId, privacy, madeForKids: false, notifySubscribers: privacy === "public", ...ai } };
  }
  if (platform === "tiktok" && aiGenerated) return { tiktok: { isAiGenerated: true } };
  return undefined;
}

export interface FindPostsArgs {
  channelId: string;
  text: string;
  due: string;
}

/** A post of the channel at the minute we sent ours; `same`: with our words too. `text` and `due`
 * are Buffer's, shown to her when she has to say whether a look-alike is hers. */
export interface FoundPost {
  id: string;
  same: boolean;
  text: string;
  due: string;
}

/** Buffer may trim our words or change their line ends: those still count as the same. */
const atThatMinute = (posts: { id: string; text?: string | null; dueAt?: string | null }[], b: FindPostsArgs): FoundPost[] => {
  const words = (t: string) => t.replace(/\r\n/g, "\n").trim();
  return posts.filter((p) => !!p.dueAt && Math.abs(Date.parse(p.dueAt) - Date.parse(b.due)) < 60_000).map((p) => ({ id: p.id, same: words(p.text ?? "") === words(b.text), text: p.text ?? "", due: p.dueAt! }));
};

/** Pages of 100 read for one minute of one channel; more than this and the answer is "could not read". */
const FIND_MAX_PAGES = 5;

export interface BufferClient {
  /**
   * `plan`: what the studio's Buffer plan allows (shared/bufferPlan.ts); null when Buffer would not
   * say, which the caller treats as the free-plan limit and logs; absent when `plan: false` (the
   * caller read it within the day and keeps that, saving one request of the free API budget).
   */
  checkKey(opts?: { plan?: boolean }): Promise<{ ok: boolean; channels: BufferChannel[]; error: string | null; organizationId?: string; facebook?: BufferFacebookPage | null; plan?: BufferPlanRead | null }>;
  /** `unanswered`: no answer came, so Buffer may or may not have the post (worker/lib/unansweredCreate.ts). */
  createPost(input: CreatePostArgs): Promise<{ ok: boolean; id: string | null; error: string | null; unanswered?: boolean }>;
  /** The channel's posts at this time; null when Buffer could not be read. */
  findPosts(args: FindPostsArgs): Promise<FoundPost[] | null>;
  getPost(id: string): Promise<BufferPostStatus>;
  deletePost(id: string): Promise<boolean>;
  /** Posts waiting in the channel's queue; -1 when Buffer could not say. */
  queueCount(channelId: string): Promise<number>;
  /** The sent posts with their numbers (needs a key with the insights scope). Never throws. */
  readSentPosts(args: ReadSentPostsArgs): Promise<SentPostsRead>;
}

// ---- fake: realistic answers including the failure shapes tests need.
// Stateful across calls in one Worker isolate so the hourly sync can be exercised end to end:
//   createPost → the post sits "queued" in the channel (queueCount counts it); the sync only
//   reads a post back once its time has come, and the fake answers that read "posted" (the
//   fake compresses the platform's publish into that one read). A media link containing
//   "fail" is accepted and then fails on every read; one containing "reject" is refused at
//   create. queueCount = created, not yet read back, not deleted.
// An id the fake has never seen (the isolate restarted) reads as posted, or failed if it
// carries "fail", so a restart never strands a post.
interface FakePostState {
  channelId: string;
  reads: number;
  fail: boolean;
  deleted: boolean;
  /** What the real client would send as metadata (tests read it: the AI disclosure). */
  metadata: Record<string, unknown> | undefined;
  /** The words the fake was given (letter H: tests read what each channel was sent). */
  sent?: { platform: string; text: string; title: string; due?: string };
}
const FAKE_POSTS = new Map<string, FakePostState>();

/** Test hook: forget every fake post (unit tests start from an empty Buffer). */
export function resetFakeBuffer(): void {
  FAKE_POSTS.clear();
  FAKE_SENT.clear();
  fakeSentReads.n = 0;
  fakeSentReads.pageSize = SENT_PAGE_SIZE;
  fakeSentReads.limits = { r15m: 140, r24h: 590, r30d: 900 };
}

/** Test hook: the text and title the fake was sent for a post, and the channel it was sent to (letter H). */
export function fakePostSent(id: string): { channelId: string; platform: string; text: string; title: string } | undefined {
  const st = FAKE_POSTS.get(id);
  return st?.sent ? { channelId: st.channelId, ...st.sent } : undefined;
}

/** Test hook: the metadata the fake was given for a post (the same postMetadata the real client sends). */
export function fakePostMetadata(id: string): Record<string, unknown> | undefined {
  return FAKE_POSTS.get(id)?.metadata;
}


// What the fake's sent list holds, so the daily number read can be run end to end. A test sets a post's
// numbers with setFakeSent; the key picks a failure shape: "insights-missing" (key without the insights
// scope), "rate-limited", "buffer-down", "bad…" (not valid). `fakeSentReads` counts reads (an idle studio
// must make none); `fakeSentPageSize` makes paging testable.
interface FakeSent {
  channelId: string;
  dueAt: string | null;
  metrics: BufferMetric[] | null;
  metricsUpdatedAt: string | null;
}
const FAKE_SENT = new Map<string, FakeSent>();
export const fakeSentReads = { n: 0, pageSize: SENT_PAGE_SIZE, limits: { r15m: 140, r24h: 590, r30d: 900 } as BufferLimits };
export function setFakeSent(id: string, s: Partial<FakeSent> & { channelId?: string }): void {
  FAKE_SENT.set(id, { channelId: s.channelId ?? "ch_tiktok", dueAt: s.dueAt ?? null, metrics: s.metrics ?? null, metricsUpdatedAt: s.metricsUpdatedAt ?? null });
}

export class FakeBuffer implements BufferClient {
  constructor(private key: string | null, private category: string = YOUTUBE_CATEGORY_ID) {}
  async checkKey() {
    if (!this.key) return { ok: false, channels: [], error: "No key pasted yet." };
    if (this.key.startsWith("bad")) return { ok: false, channels: [], error: "Buffer says this key is not valid." };
    if (this.key.startsWith("expired")) return { ok: false, channels: [], error: "Buffer says this key has expired." };
    // "no-channels": a real Buffer account where nothing has been added yet (her state on 25 Sep).
    // Plan (shared/bufferPlan.ts): free = 10 scheduled per channel; "paid-plan" = Buffer's paid 2,000;
    // "plan-unreadable" = Buffer answered the key but not the limits (the free-plan fallback path).
    const plan: BufferPlanRead | null = this.key.includes("plan-unreadable") ? null : { postsPerChannel: this.key.includes("paid-plan") ? 2000 : 10, weekly: {} };
    if (this.key.includes("no-channels")) return { ok: true, channels: [], error: null, organizationId: "fake_org", plan };
    const channels: BufferChannel[] = [
      { id: "ch_tiktok", platform: "tiktok", handle: "@sample.creator", connected: true },
      { id: "ch_instagram", platform: "instagram", handle: "@samplechannel", connected: !this.key.includes("ig-missing"), service_id: "17841400000000001", link: "https://instagram.com/samplechannel" },
      { id: "ch_youtube", platform: "youtube", handle: "Sample Creator", connected: true, service_id: "UCfakeSampleCreator0001", link: "https://www.youtube.com/channel/UCfakeSampleCreator0001" },
    ];
    // "fb-page": a Buffer account with a Facebook Page added (Porch & Party's, 13 Nov 2026).
    const facebook: BufferFacebookPage | null = this.key.includes("fb-page") ? { id: "ch_facebook", handle: "Sample Creator Page", connected: true } : null;
    return { ok: true, channels, error: null, organizationId: "fake_org", facebook, plan };
  }
  async createPost(input: CreatePostArgs) {
    if (!this.key) return { ok: false, id: null, error: "Buffer is not connected." };
    // The fake refuses what real Buffer refuses (see postMetadata).
    if (input.platform === "youtube" && !input.title.trim()) return { ok: false, id: null, error: "Invalid post: YouTube posts require a title." };
    if (input.mediaUrl.includes("reject")) return { ok: false, id: null, error: "Buffer rejected the video (too long for this channel)." };
    const fail = input.mediaUrl.includes("fail");
    const id = `fake_post_${fail ? "fail_" : ""}${Math.random().toString(36).slice(2, 10)}`;
    FAKE_POSTS.set(id, { channelId: input.channelId, reads: 0, fail, deleted: false, metadata: postMetadata(input.platform, input.title, !!input.aiGenerated, input.privacy, input.imageUrls?.length ?? 0, this.category) });
    FAKE_POSTS.get(id)!.sent = { platform: input.platform, text: input.text, title: input.title, due: input.scheduledAt };
    return { ok: true, id, error: null };
  }
  async getPost(id: string): Promise<BufferPostStatus> {
    const st = FAKE_POSTS.get(id);
    if (!st) {
      if (id.includes("fail")) return { id, status: "failed", url: null, error: "The platform rejected the upload." };
      return { id, status: "posted", url: `https://example.invalid/post/${id}`, error: null };
    }
    st.reads++;
    if (st.fail) return { id, status: "failed", url: null, error: "The platform rejected the upload." };
    return { id, status: "posted", url: `https://example.invalid/post/${id}`, error: null };
  }
  async deletePost(id: string) {
    const st = FAKE_POSTS.get(id);
    if (st) st.deleted = true;
    return true;
  }
  async findPosts(args: FindPostsArgs) {
    if (!this.key || this.key.startsWith("bad")) return null;
    const held = [...FAKE_POSTS.entries()].filter(([, v]) => v.channelId === args.channelId && !v.deleted);
    return atThatMinute(held.map(([id, v]) => ({ id, text: v.sent?.text, dueAt: v.sent?.due })), args);
  }
  async queueCount(channelId: string) {
    let n = 0;
    for (const st of FAKE_POSTS.values()) if (st.channelId === channelId && !st.deleted && !st.fail && st.reads === 0) n++;
    return n;
  }
  async readSentPosts(args: ReadSentPostsArgs): Promise<SentPostsRead> {
    const limits = { ...fakeSentReads.limits };
    const k = this.key ?? "";
    const fail = !k || k.startsWith("bad") ? "bad_key" : k.includes("insights-missing") ? "no_access" : k.includes("rate-limited") ? "rate_limited" : k.includes("buffer-down") ? "unavailable" : null;
    const all = [...FAKE_SENT.entries()].filter(([, v]) => args.channelIds.includes(v.channelId));
    const posts: SentPostRead[] = [];
    let pages = 0;
    for (let at = 0; ; at += fakeSentReads.pageSize) {
      if (pages >= args.maxPages) return { ok: true, posts, pages, complete: false, limits };
      pages++;
      fakeSentReads.n++; // one request per page, as the real client sends
      bufferRequests.n++;
      if (fail) return { ok: false, kind: fail, limits };
      for (const [id, v] of all.slice(at, at + fakeSentReads.pageSize)) posts.push({ id, ...v });
      if (at + fakeSentReads.pageSize >= all.length) return { ok: true, posts, pages, complete: true, limits };
      if ([...args.wanted].every((w) => posts.some((p) => p.id === w))) return { ok: true, posts, pages, complete: false, limits };
    }
  }
}

// ---- real: GraphQL at https://api.buffer.com with the personal key (Bearer).
// Shapes CONFIRMED against a live key on 25 Sep 2026 (coordinator probe): account →
// organizations; channels(input:{organizationId}) with service / isDisconnected /
// isQueuePaused; createPost(input: CreatePostInput!) with mode customScheduled + dueAt +
// schedulingType automatic + needsApproval false; post(input:{id}) status enum
// (draft | error | needs_approval | scheduled | sending | sent); deletePost(input:{id});
// the PostActionSuccess | MutationError result union.
// NOT YET PROVEN (could not be introspected without the key): the AssetInput shape for a
// video by URL (VIDEO_ASSET below), PostInputMetaData (a YouTube title may be required),
// the Service enum's exact casing (matched case-insensitively), the PostId / OrganizationId
// scalar names in variables, and the posts(...) connection shape used by queueCount.
const VIDEO_ASSET = (url: string) => ({ video: { url } });

/** The RateLimit headers: `RateLimit: "24h"; r=590; t=3600` (r = requests left, one entry per window). */
export function parseRateLimit(header: string | null): BufferLimits {
  const left = (w: string) => {
    const m = new RegExp(`"${w}";\\s*r=(\\d+)`).exec(header ?? "");
    return m ? Number(m[1]) : null;
  };
  return { r15m: left("15m"), r24h: left("24h"), r30d: left("30d") };
}

/**
 * Why a read of numbers failed, from the HTTP status and Buffer's error entries. Buffer's docs name
 * UNAUTHORIZED (401), FORBIDDEN (a valid key without permission) and RATE_LIMIT_EXCEEDED (429); how a
 * key WITHOUT the insights scope is refused is not documented, so FORBIDDEN or an error naming insights
 * means no access, and anything unrecognised is "unavailable": a failure of either kind is "could not
 * check", never a zero.
 */
export function classifyBufferFailure(status: number, errors: { message?: string; extensions?: { code?: string } }[] | undefined): BufferFailKind {
  const codes = (errors ?? []).map((e) => String(e.extensions?.code ?? "").toUpperCase());
  const text = (errors ?? []).map((e) => String(e.message ?? "")).join(" ");
  if (status === 401 || codes.some((c) => c === "UNAUTHORIZED" || c === "UNAUTHENTICATED")) return "bad_key";
  if (status === 429 || codes.includes("RATE_LIMIT_EXCEEDED")) return "rate_limited";
  if (status === 403 || codes.includes("FORBIDDEN") || /insights?/i.test(text)) return "no_access";
  return "unavailable";
}

/** A live studio with no key (Buffer disconnected) cannot know what Buffer still holds: no delete is
 * confirmed and no read is an answer, so a post keeps its Buffer id until Buffer is connected again. */
class DisconnectedBuffer extends FakeBuffer {
  async findPosts() {
    return null;
  }
  async deletePost() {
    return false;
  }
  async getPost(id: string): Promise<BufferPostStatus> {
    return { id, status: "unknown", url: null, error: "Buffer is not connected." };
  }
}
/** HTTP requests sent to Buffer by this isolate (the free plan's budget counts requests, not method calls). */
export const bufferRequests = { n: 0 };

class RealBuffer implements BufferClient {
  private orgId: string | null = null;
  constructor(private key: string, private category: string = YOUTUBE_CATEGORY_ID) {}
  /** Buffer said we asked too often: nothing more is asked through this client (one cron run). */
  private limited = false;
  private async gql<T>(query: string, variables: Record<string, unknown> = {}): Promise<T> {
    const tooOften = "Buffer says we asked too often. We will try again next hour.";
    const refused = (message: string, code?: string) => Object.assign(new Error(message), { answered: true, code });
    if (this.limited) throw refused(tooOften);
    bufferRequests.n++;
    const res = await fetch("https://api.buffer.com/", {
      method: "POST",
      headers: { Authorization: `Bearer ${this.key}`, "Content-Type": "application/json" },
      body: JSON.stringify({ query, variables }),
    });
    if (res.status === 401) throw refused("Buffer says this key is not valid.");
    if (res.status === 429) {
      this.limited = true;
      throw refused(tooOften);
    }
    if (!res.ok) throw res.status < 500 ? refused(`Buffer answered ${res.status}`) : new Error(`Buffer answered ${res.status}`);
    const data = (await res.json()) as { data?: T; errors?: { message: string; extensions?: { code?: string } }[] };
    if (data.errors?.length) {
      const e = data.errors[0];
      if (e.extensions?.code === "RATE_LIMIT_EXCEEDED") this.limited = true;
      const code = e.extensions?.code;
      if (code === "UNAUTHENTICATED") throw refused("Buffer says this key is not valid.", code);
      // UNEXPECTED is Buffer's own server error: the post may have been made.
      if (!code || code === "UNEXPECTED") throw Object.assign(new Error(e.message.slice(0, 120)), { code });
      throw refused(e.message.slice(0, 120), code);
    }
    return data.data as T;
  }
  private async organization(): Promise<string> {
    if (this.orgId) return this.orgId;
    const data = await this.gql<{ account: { id: string; organizations: { id: string; name: string }[] } }>(`query { account { id organizations { id name } } }`);
    const org = data.account.organizations[0]?.id;
    if (!org) throw new Error("Buffer shows no organization on this account.");
    this.orgId = org;
    return org;
  }
  /**
   * The plan's limits (one request, own try: a failure here never fails the key check; null = the
   * caller uses the free-plan limit and logs it). Fields CONFIRMED by introspection and on three live
   * free keys 11 Dec 2026: Organization.limits.scheduledPosts = 10, Channel.weeklyPostingLimit = null.
   */
  private async plan(org: string): Promise<BufferPlanRead | null> {
    try {
      const data = await this.gql<{ account: { organizations: { id: string; limits: { scheduledPosts: number } | null }[] }; channels: { service: string; weeklyPostingLimit: { limit: number } | null }[] }>(
        `query { account { organizations { id limits { scheduledPosts } } } channels(input: { organizationId: ${JSON.stringify(org)} }) { service weeklyPostingLimit { limit } } }`,
      );
      const limits = data.account.organizations.find((o) => o.id === org)?.limits;
      if (!limits || typeof limits.scheduledPosts !== "number") return null;
      const weekly: Partial<Record<string, number>> = {};
      for (const ch of data.channels) {
        const name = ch.service.toLowerCase() === "facebook" ? "facebook" : platformOf(ch.service);
        if (name && ch.weeklyPostingLimit && typeof ch.weeklyPostingLimit.limit === "number") weekly[name] = Math.min(weekly[name] ?? Infinity, ch.weeklyPostingLimit.limit);
      }
      return { postsPerChannel: limits.scheduledPosts, weekly, read_at: new Date().toISOString() };
    } catch (e) {
      log.warn("buffer_plan_unread", { error: e instanceof Error ? e.message.slice(0, 120) : "unknown" });
      return null;
    }
  }
  async checkKey(opts: { plan?: boolean } = {}) {
    try {
      const org = await this.organization();
      // serviceId / externalLink CONFIRMED on a live key 25 Sep 2026: YouTube's serviceId is the
      // UC… channel id the Stats screen reads public numbers with (no Google sign-in).
      const data = await this.gql<{ channels: { id: string; name: string; service: string; displayName: string | null; isDisconnected: boolean; isQueuePaused: boolean; serviceId: string | null; externalLink: string | null }[] }>(
        `query { channels(input: { organizationId: ${JSON.stringify(org)} }) { id name service displayName isDisconnected isQueuePaused serviceId externalLink } }`,
      );
      const channels: BufferChannel[] = [];
      let facebook: BufferFacebookPage | null = null;
      for (const ch of data.channels) {
        if (ch.service.toLowerCase() === "facebook" && !facebook) facebook = { id: ch.id, handle: ch.displayName || ch.name, connected: !ch.isDisconnected, paused: ch.isQueuePaused };
        const platform = platformOf(ch.service);
        if (!platform || channels.some((c) => c.platform === platform)) continue;
        channels.push({ id: ch.id, platform, handle: ch.displayName || ch.name, connected: !ch.isDisconnected, paused: ch.isQueuePaused, service_id: ch.serviceId ?? null, link: ch.externalLink ?? null });
      }
      return { ok: true, channels, error: null, organizationId: org, facebook, ...(opts.plan === false ? {} : { plan: await this.plan(org) }) };
    } catch (e) {
      return { ok: false, channels: [], error: e instanceof Error ? e.message : "Buffer did not answer." };
    }
  }
  async createPost(input: CreatePostArgs) {
    try {
      const metadata = postMetadata(input.platform, input.title, !!input.aiGenerated, input.privacy, input.imageUrls?.length ?? 0, this.category);
      const data = await this.gql<{ createPost: { __typename?: string; post?: { id: string }; message?: string } }>(
        `mutation($input: CreatePostInput!) { createPost(input: $input) { __typename ... on PostActionSuccess { post { id } } ... on MutationError { message } } }`,
        {
          input: {
            channelId: input.channelId,
            text: input.text,
            assets: postAssets(input),
            mode: "customScheduled",
            schedulingType: "automatic",
            needsApproval: false,
            dueAt: input.scheduledAt,
            ...(metadata ? { metadata } : {}),
          },
        },
      );
      if (data.createPost.post) return { ok: true, id: data.createPost.post.id, error: null };
      const unanswered = data.createPost.__typename === "UnexpectedError" || data.createPost.__typename === "RestProxyError";
      return { ok: false, id: null, error: data.createPost.message ?? "Buffer did not accept the post.", ...(unanswered ? { unanswered } : {}) };
    } catch (e) {
      return { ok: false, id: null, error: e instanceof Error ? e.message : "Buffer did not answer.", ...((e as { answered?: boolean } | null)?.answered ? {} : { unanswered: true }) };
    }
  }
  async getPost(id: string): Promise<BufferPostStatus> {
    try {
      const data = await this.gql<{ post: { id: string; status: string; error: { message?: string | null } | null; externalLink: string | null } | null }>(
        // `error` is an object (PostPublishingError): selecting it bare made Buffer refuse the whole
        // query, so every read came back "unknown" and no post was ever marked posted (live test).
        `query($id: PostId!) { post(input: { id: $id }) { id status error { message supportUrl } externalLink sentAt dueAt } }`,
        { id },
      );
      if (!data.post) return { id, status: "failed", url: null, error: "Buffer no longer has this post.", gone: true };
      const s = data.post.status.toLowerCase();
      const err = data.post.error ? (data.post.error.message?.slice(0, 200) || "Buffer reported a problem with this post.") : null;
      return { id, status: s === "sent" ? "posted" : s === "error" ? "failed" : "queued", url: data.post.externalLink, error: err };
    } catch (e) {
      // A read that did not get through says nothing about the post: never count it as a failure.
      return { id, status: "unknown", url: null, error: e instanceof Error ? e.message : "Buffer did not answer.", ...(notFound(e) && { gone: true }) };
    }
  }
  /** True only when Buffer confirms the post is gone: it deleted it now, or it no longer has it. A
   * refusal, a limit or an outage is false, and the caller keeps the post's id and asks again. */
  async deletePost(id: string) {
    try {
      const data = await this.gql<{ deletePost: { __typename: string; message?: string } }>(
        `mutation($id: PostId!) { deletePost(input: { id: $id }) { __typename ... on MutationError { message } } }`,
        { id },
      );
      if (data.deletePost.__typename === "DeletePostSuccess") return true;
      return !!(await this.getPost(id)).gone;
    } catch (e) {
      return notFound(e);
    }
  }
  async findPosts(args: FindPostsArgs) {
    try {
      const org = await this.organization();
      // Only the posts due in that minute (docs: developers.buffer.com/reference.html, PostsFiltersInput
      // dueAt), every status: a copy that already went out counts too, however many newer posts the
      // channel has had since.
      const at = Date.parse(args.due);
      const dueAt = `{ start: ${JSON.stringify(new Date(at - 60_000).toISOString())}, end: ${JSON.stringify(new Date(at + 60_000).toISOString())} }`;
      const posts: { id: string; text: string | null; dueAt: string | null }[] = [];
      let after: string | null = null;
      for (let page = 0; page < FIND_MAX_PAGES; page++) {
        const data: { posts: { edges: { node: (typeof posts)[number] }[]; pageInfo?: { endCursor?: string | null; hasNextPage?: boolean } } } = await this.gql(
          `query($channelId: ChannelId!, $after: String) { posts(first: 100, after: $after, input: { organizationId: ${JSON.stringify(org)}, filter: { channelIds: [$channelId], dueAt: ${dueAt} } }) { edges { node { id text dueAt } } pageInfo { endCursor hasNextPage } } }`,
          { channelId: args.channelId, after },
        );
        posts.push(...data.posts.edges.map((e) => e.node));
        const info = data.posts.pageInfo;
        if (info?.hasNextPage === false) return atThatMinute(posts, args);
        // Half a list is no answer: a copy could be on the page we never read.
        if (!info?.endCursor) return null;
        after = info.endCursor;
      }
      return null;
    } catch {
      return null;
    }
  }
  async queueCount(channelId: string) {
    try {
      const org = await this.organization();
      const data = await this.gql<{ posts: { edges: { node: { id: string } }[] } }>(
        `query($channelId: ChannelId!) { posts(first: 100, input: { organizationId: ${JSON.stringify(org)}, filter: { channelIds: [$channelId], status: [scheduled] } }) { edges { node { id } } } }`,
        { channelId },
      );
      return data.posts.edges.length;
    } catch {
      return -1; // unknown: the sync falls back to its own count
    }
  }
  /**
   * Sent posts with their numbers, newest first, a page of 50 at a time (docs: developers.buffer.com
   * examples/get-posts-with-metrics). One GraphQL read per page, at most `maxPages`, stopping early
   * once every wanted id has come back. Never throws: a failure is a kind, and the caller keeps what it
   * knew.
   */
  async readSentPosts(args: ReadSentPostsArgs): Promise<SentPostsRead> {
    const posts: SentPostRead[] = [];
    let limits: BufferLimits = { r15m: null, r24h: null, r30d: null };
    let after: string | null = null;
    let pages = 0;
    try {
      for (;;) {
        if (pages >= args.maxPages) return { ok: true, posts, pages, complete: false, limits };
        pages++;
        bufferRequests.n++;
        const res: Response = await fetch("https://api.buffer.com/", {
          method: "POST",
          headers: { Authorization: `Bearer ${this.key}`, "Content-Type": "application/json" },
          body: JSON.stringify({
            query: `query($after: String) { posts(first: ${SENT_PAGE_SIZE}, after: $after, input: { organizationId: ${JSON.stringify(args.organizationId)}, filter: { status: [sent], channelIds: ${JSON.stringify(args.channelIds)}, startDate: ${JSON.stringify(args.startDate)} }, sort: [{ field: dueAt, direction: desc }] }) { edges { node { id dueAt channelId metrics { type name value unit } metricsUpdatedAt } } pageInfo { endCursor hasNextPage } } }`,
            variables: { after },
          }),
        });
        limits = parseRateLimit(res.headers.get("ratelimit"));
        let body: { data?: { posts?: { edges?: { node?: Record<string, any> }[]; pageInfo?: { endCursor?: string | null; hasNextPage?: boolean } } }; errors?: { message?: string; extensions?: { code?: string } }[] } = {};
        try {
          body = await res.json();
        } catch {
          /* an unreadable body is judged by its status below */
        }
        if (!res.ok || body.errors?.length) return { ok: false, kind: classifyBufferFailure(res.status, body.errors), limits };
        const conn = body.data?.posts;
        if (!conn || !Array.isArray(conn.edges)) return { ok: false, kind: "unavailable", limits };
        for (const e of conn.edges) {
          const n = e.node;
          if (!n || typeof n.id !== "string") continue;
          posts.push({
            id: n.id,
            channelId: typeof n.channelId === "string" ? n.channelId : null,
            dueAt: typeof n.dueAt === "string" ? n.dueAt : null,
            metrics: Array.isArray(n.metrics) ? n.metrics.filter((m: any) => m && typeof m.type === "string" && typeof m.value === "number" && Number.isFinite(m.value)) : null,
            metricsUpdatedAt: typeof n.metricsUpdatedAt === "string" ? n.metricsUpdatedAt : null,
          });
        }
        if (!conn.pageInfo?.hasNextPage || !conn.pageInfo.endCursor) return { ok: true, posts, pages, complete: true, limits };
        if ([...args.wanted].every((w) => posts.some((p) => p.id === w))) return { ok: true, posts, pages, complete: false, limits };
        after = conn.pageInfo.endCursor;
      }
    } catch {
      return { ok: false, kind: "unavailable", limits };
    }
  }
}

/** Buffer's Service enum → our platform, case-insensitively (the enum's casing is unproven). */
export function platformOf(service: string): Platform | null {
  const s = service.toLowerCase();
  if (s.includes("tiktok")) return "tiktok";
  if (s.includes("instagram")) return "instagram";
  if (s.includes("youtube")) return "youtube";
  return null;
}

export async function getBuffer(env: Env, keyOverride?: string): Promise<BufferClient> {
  const key = keyOverride ?? (await getConnectionSecret(env, "buffer"));
  // The studio's YouTube category (Settings; default 26): read once here, sent with every YouTube post.
  const category = await readYoutubeCategory(env);
  if (fakeServices(env)) return new FakeBuffer(key, category);
  if (!key) {
    log.warn("buffer.nokey");
    return new DisconnectedBuffer(null, category);
  }
  return new RealBuffer(key, category);
}
