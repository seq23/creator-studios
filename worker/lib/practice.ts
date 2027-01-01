// Practice mode, per service (studio brief §3). A studio's keys are read from encrypted storage
// FIRST (Setup → pasted, AES-GCM in D1 connections.secret_enc), then from Worker secrets (how a
// studio the host runs on the host's own accounts gets them). A service with neither runs in
// practice mode: clearly labelled in the app (Shell banner + Setup), never an error.
//
// hydrate() runs once per request and per cron tick (worker/index.ts): it overlays the stored keys
// onto the env names the rest of the Worker already reads (RESEND_API_KEY, YOUTUBE_API_KEY,
// GOOGLE_CLIENT_*, META_APP_*, GITHUB_DISPATCH_TOKEN + GITHUB_REPO, OPENROUTER_ / FIRECRAWL_ / HUNTER_API_KEY) and lists the services still in
// practice in env.PRACTICE. Nothing here logs a key.
import { filesFor, ownStorageConfig, S3Files, StudioFiles, type OwnStorageFields } from "../services/s3files";
import { hostCapBytes } from "../domain/tidy";
import { parsePhotoPosts } from "@shared/photoPosts";
import type { Env } from "../env";
import { fakeServices } from "../env";
import { decryptSecret } from "./crypto";
import { hostBase, hostFirst } from "./hostKeys";
import { parseJson } from "./db";
import { log } from "./log";
import { SETUP_STEPS, type SetupServiceId } from "@shared/setup";

type Row = { service: string; status: string; secret_enc: string | null; meta: string | null };

/** Stored value of a multi-field step (JSON) or a bare key. */
function fieldsOf(raw: string): Record<string, string> {
  const t = raw.trim();
  if (t.startsWith("{")) return parseJson<Record<string, string>>(t, {});
  return { key: t };
}

/** The env overlay a stored value gives, by service. Pure. */
export function overlayFor(service: SetupServiceId, raw: string): Partial<Env> {
  const f = fieldsOf(raw);
  switch (service) {
    case "resend":
      // Her own Resend replaces the host's whole sender: her From (or Resend's test sender), no host reply-to.
      return { RESEND_API_KEY: f.key, RESEND_FROM: f.from || undefined, RESEND_REPLY_TO: undefined };
    case "openrouter":
      return { OPENROUTER_API_KEY: f.key };
    case "firecrawl":
      return { FIRECRAWL_API_KEY: f.key };
    case "hunter":
      return { HUNTER_API_KEY: f.key };
    case "youtube_api":
      return { YOUTUBE_API_KEY: f.key };
    case "google_app":
      return f.client_id && f.client_secret ? { GOOGLE_CLIENT_ID: f.client_id, GOOGLE_CLIENT_SECRET: f.client_secret } : {};
    case "meta_app":
      return f.app_id && f.app_secret ? { META_APP_ID: f.app_id, META_APP_SECRET: f.app_secret } : {};
    case "github":
      return f.token && f.repo ? { GITHUB_DISPATCH_TOKEN: f.token, GITHUB_REPO: f.repo } : {};
    case "facebook":
      return f.page_id && f.page_token ? { FACEBOOK_PAGE_ID: f.page_id, FACEBOOK_PAGE_TOKEN: f.page_token } : {};
    case "pinterest":
      return f.token && f.board_id ? { PINTEREST_ACCESS_TOKEN: f.token, PINTEREST_BOARD_ID: f.board_id } : {};
    case "huggingface":
      return { HF_TOKEN: f.key };
    case "higgsfield":
      return f.key_id && f.secret ? { HIGGSFIELD_KEY_ID: f.key_id, HIGGSFIELD_KEY_SECRET: f.secret } : {};
    default:
      return {};
  }
}

/** Whether the env (after the overlay) can run this service for real. Pure. */
export function hasEnvKey(env: Partial<Env>, service: SetupServiceId): boolean {
  switch (service) {
    case "resend":
      return !!env.RESEND_API_KEY;
    case "openrouter":
      return !!env.OPENROUTER_API_KEY;
    case "firecrawl":
      return !!env.FIRECRAWL_API_KEY;
    case "hunter":
      return !!env.HUNTER_API_KEY;
    case "youtube_api":
      return !!env.YOUTUBE_API_KEY;
    case "google_app":
      return !!(env.GOOGLE_CLIENT_ID && env.GOOGLE_CLIENT_SECRET);
    case "meta_app":
      return !!(env.META_APP_ID && env.META_APP_SECRET);
    case "github":
      return !!(env.GITHUB_DISPATCH_TOKEN && env.GITHUB_REPO);
    case "facebook":
      return !!(env.FACEBOOK_PAGE_ID && env.FACEBOOK_PAGE_TOKEN);
    case "pinterest":
      return !!(env.PINTEREST_ACCESS_TOKEN && env.PINTEREST_BOARD_ID);
    case "huggingface":
      return !!env.HF_TOKEN;
    case "higgsfield":
      return !!(env.HIGGSFIELD_KEY_ID && env.HIGGSFIELD_KEY_SECRET);
    default:
      return false;
  }
}

/** Services whose only home is D1 (pasted keys); the rest can also come from a Worker secret. */
const ENV_BACKED = new Set<SetupServiceId>(SETUP_STEPS.filter((s) => s.secrets.length).map((s) => s.id));

/**
 * A copy of env with stored keys laid over the secrets, and PRACTICE filled. Never throws: a
 * missing table (a fresh local D1) or an unreadable row leaves that service on its secret.
 */
export async function hydrate(env: Env): Promise<Env> {
  // A client studio loses the host fallback secrets here, before anything else reads the env.
  const out: Env = hostBase(env);
  // A studio whose bucket is on another Cloudflare account reaches it over S3 (worker/services/s3files.ts).
  if (env.FILES_S3_BUCKET) out.FILES = filesFor(env);
  let rows: Row[] = [];
  try {
    rows = (await env.DB.prepare("SELECT service, status, secret_enc, meta FROM connections").all<Row>()).results ?? [];
  } catch (e) {
    rows = [];
    // A fresh local D1 has no table yet (no storage to read). Any other failure means we could not look at her saved
    // storage: unsure, never "she has none" (retention and the budget keep every file while unsure).
    if (!/no such table/i.test(e instanceof Error ? e.message : String(e))) out.FILES_UNSURE = "1";
  }
  const stored = new Map<string, Row>();
  for (const r of rows) if (r.secret_enc && r.status !== "disconnected") stored.set(r.service, r);
  // Her storage row is read even when removed: the buckets she used before stay readable.
  await placeFiles(env, out, rows.find((r) => r.service === "storage"));
  for (const s of SETUP_STEPS) {
    if (!ENV_BACKED.has(s.id)) continue;
    // Host-first (Mercedes's OpenRouter): the host's key stays on the env; her pasted key is the backup (connections.ts).
    if (hostFirst(out, s.id)) continue;
    const row = stored.get(s.id);
    if (!row?.secret_enc) continue;
    try {
      Object.assign(out, overlayFor(s.id, await decryptSecret(env.SECRETS_KEY, row.secret_enc)));
    } catch {
      log.warn("practice.decrypt_failed", { service: s.id });
    }
  }
  out.PRACTICE = practiceList(out, new Set(stored.keys()));
  out.BEFORE_STORED_KEYS = hostBase(env);
  return out;
}

/** Her storage as saved (connection "storage", encrypted): the bucket in use and the ones she used before. */
export interface OwnStorageSaved {
  current: OwnStorageFields | null;
  previous: OwnStorageFields[];
}

export function readOwnStorage(raw: string): OwnStorageSaved {
  const v = JSON.parse(raw) as Partial<OwnStorageSaved>;
  if (!("current" in v) || !Array.isArray(v.previous)) throw new Error("storage row shape");
  return { current: v.current ?? null, previous: v.previous };
}

/** What is saved now (current + the buckets used before); empty when nothing is. Throws when the row cannot be read. */
export async function savedOwnStorage(env: Env): Promise<OwnStorageSaved> {
  const row = await env.DB.prepare("SELECT secret_enc FROM connections WHERE service = 'storage'").first<{ secret_enc: string | null }>();
  if (!row?.secret_enc) return { current: null, previous: [] };
  return readOwnStorage(await decryptSecret(env.SECRETS_KEY, row.secret_enc));
}

/**
 * Where this studio's files go (owner, 21 Nov 2026). Her own storage (Settings → Storage) takes every
 * new file; else the host's storage when the studio has a share of it; else (Hadiyah) nothing may be
 * written and every write is refused with the calm "use your own storage" words. Buckets she used
 * before stay readable, never written or cleared. A row that cannot be read (decrypt or shape) marks
 * the files UNSURE: nothing is ever counted as gone while we cannot see her bucket.
 */
async function placeFiles(env: Env, out: Env, row: Row | undefined): Promise<void> {
  const host = out.FILES;
  let saved: OwnStorageSaved = { current: null, previous: [] };
  if (row?.secret_enc) {
    try {
      saved = readOwnStorage(await decryptSecret(env.SECRETS_KEY, row.secret_enc));
    } catch {
      out.FILES_UNSURE = "1";
      log.warn("practice.decrypt_failed", { service: "storage" });
    }
  }
  const s3 = (f: OwnStorageFields) => {
    const p = ownStorageConfig(f);
    if (!p.ok) {
      out.FILES_UNSURE = "1";
      return null;
    }
    return new S3Files(p.cfg) as unknown as R2Bucket;
  };
  const readOnly = saved.previous.map(s3).filter((b): b is R2Bucket => !!b);
  const mine = saved.current ? s3(saved.current) : null;
  if (mine) {
    out.FILES = new StudioFiles({ write: mine, own: true, host, readOnly }) as unknown as R2Bucket;
    out.FILES_PLACE = "own";
  } else if (hostCapBytes(env) > 0) {
    if (readOnly.length) out.FILES = new StudioFiles({ write: host, own: false, host, readOnly }) as unknown as R2Bucket;
    out.FILES_PLACE = "host";
  } else {
    out.FILES = new StudioFiles({ write: null, own: false, host, readOnly }) as unknown as R2Bucket;
    out.FILES_PLACE = "none";
  }
}

/**
 * Setup services this studio never uses, so it never shows them (owner, 7 Nov 2026: Porch & Party gets
 * no Pinterest, "its too local"): Pinterest when the studio's photo posts are on and do not go to Pinterest. Display
 * only; the service still answers practice() so nothing ever calls it. Pure.
 */
export function unusedServices(env: Pick<Env, "PHOTO_POSTS">): Set<SetupServiceId> {
  const out = new Set<SetupServiceId>();
  const cfg = parsePhotoPosts(env.PHOTO_POSTS);
  // Only a studio whose photo posts are on and leave Pinterest out; every other studio is unchanged.
  if (cfg.on && !cfg.platforms.includes("pinterest")) out.add("pinterest");
  return out;
}

/** The services in practice mode, given the hydrated env and which services have a stored key. Pure. */
export function practiceList(env: Partial<Env>, storedServices: Set<string>): SetupServiceId[] {
  if (env.FAKE_SERVICES === "1") return [];
  return SETUP_STEPS.filter((s) => (ENV_BACKED.has(s.id) ? !hasEnvKey(env, s.id) : !storedServices.has(s.id))).map((s) => s.id);
}

/**
 * True when this service should use its stand-in: every service in local/e2e (FAKE_SERVICES "1"),
 * or this one in a studio until its key is set. The single question every vendor factory asks.
 */
export function practice(env: Pick<Env, "FAKE_SERVICES" | "PRACTICE">, service: SetupServiceId): boolean {
  return fakeServices(env as Env) || (env.PRACTICE ?? []).includes(service);
}

/** True only for the practice case (a real studio with no key), not for local fakes: the UI labels it. */
export function inPracticeOnly(env: Pick<Env, "FAKE_SERVICES" | "PRACTICE">, service: SetupServiceId): boolean {
  return !fakeServices(env as Env) && (env.PRACTICE ?? []).includes(service);
}
