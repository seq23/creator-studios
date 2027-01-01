import type { Env } from "../env";
import { decryptSecret, encryptSecret } from "./crypto";
import { nowIso } from "./ids";
import { parseJson } from "./db";
import { HOST_KEY_SERVICES, hostFirst, hostKeyFor } from "./hostKeys";
import type { ConnectionView } from "@shared/types";

export type Service = ConnectionView["service"];
/** What the key store keeps: every connection, plus her own storage (Settings → Storage; worker/lib/practice.ts placeFiles). */
export type StoredService = Service | "storage";

/** Her own key saved on Setup for this service, or null (none stored, or disconnected). Never logged. */
async function storedSecret(env: Env, service: Service): Promise<string | null> {
  const row = await env.DB.prepare("SELECT secret_enc, status FROM connections WHERE service = ?").bind(service).first<{ secret_enc: string | null; status: string }>();
  if (!row?.secret_enc || row.status === "disconnected") return null;
  return decryptSecret(env.SECRETS_KEY, row.secret_enc);
}

/**
 * Read a vendor key. Returns null when not connected. Never logged. A host-accounts studio
 * with no OpenRouter / Firecrawl / Hunter key saved gets the host's (worker/lib/hostKeys.ts), so
 * every job's signed spec and every vendor call carries it; a client studio never does. On a
 * host-first studio (hostFirst) the host's OpenRouter key comes first even when she saved her own;
 * hers is then the backup (getOpenRouterFallback).
 */
export async function getConnectionSecret(env: Env, service: Service): Promise<string | null> {
  const host = hostKeyFor(env, service);
  if (host && hostFirst(env, service)) return host;
  return (await storedSecret(env, service)) ?? host;
}

/**
 * The backup OpenRouter key: on a host-first studio, her own pasted key (tried when the host's is
 * refused, limited or gets no answer); null everywhere else, and when it is the same key.
 */
export async function getOpenRouterFallback(env: Env): Promise<string | null> {
  if (!hostFirst(env, "openrouter")) return null;
  const hers = await storedSecret(env, "openrouter");
  return hers && hers !== hostKeyFor(env, "openrouter") ? hers : null;
}

export async function saveConnection(env: Env, service: StoredService, secret: string | null, status: ConnectionView["status"], meta: Record<string, unknown>, lastError: string | null = null) {
  const enc = secret ? await encryptSecret(env.SECRETS_KEY, secret) : null;
  await env.DB.prepare(
    `INSERT INTO connections (service, status, secret_enc, meta, last_ok_at, last_error, updated_at)
     VALUES (?1, ?2, ?3, ?4, CASE WHEN ?2 = 'ok' THEN ?5 ELSE NULL END, ?6, ?5)
     ON CONFLICT(service) DO UPDATE SET
       status = excluded.status,
       secret_enc = COALESCE(excluded.secret_enc, connections.secret_enc),
       meta = excluded.meta,
       last_ok_at = CASE WHEN excluded.status = 'ok' THEN excluded.updated_at ELSE connections.last_ok_at END,
       last_error = excluded.last_error,
       updated_at = excluded.updated_at`,
  )
    .bind(service, status, enc, JSON.stringify(meta), nowIso(), lastError)
    .run();
}

export async function markConnection(env: Env, service: Service, status: ConnectionView["status"], lastError: string | null, metaPatch: Record<string, unknown> = {}) {
  const row = await env.DB.prepare("SELECT meta FROM connections WHERE service = ?").bind(service).first<{ meta: string }>();
  const meta = { ...parseJson<Record<string, unknown>>(row?.meta, {}), ...metaPatch };
  await env.DB.prepare(
    `INSERT INTO connections (service, status, meta, last_ok_at, last_error, updated_at)
     VALUES (?1, ?2, ?3, CASE WHEN ?2 = 'ok' THEN ?4 ELSE NULL END, ?5, ?4)
     ON CONFLICT(service) DO UPDATE SET
       status = excluded.status, meta = excluded.meta,
       last_ok_at = CASE WHEN excluded.status = 'ok' THEN excluded.updated_at ELSE connections.last_ok_at END,
       last_error = excluded.last_error, updated_at = excluded.updated_at`,
  )
    .bind(service, status, JSON.stringify(meta), nowIso(), lastError)
    .run();
}

export async function disconnect(env: Env, service: StoredService) {
  await env.DB.prepare("UPDATE connections SET status = 'disconnected', secret_enc = NULL, updated_at = ? WHERE service = ?").bind(nowIso(), service).run();
}

/**
 * Every connection row. On a host-accounts studio, a service the host's key runs (no key of her
 * own stored) reads as connected with meta.host true, so Connect, Deals and the brand finder treat
 * it as live; a row a check marked "error" keeps its error. Once she disconnects her own key, its
 * check date and credit count go with it: the host's key reads as one never checked here.
 */
export async function listConnections(env: Env): Promise<ConnectionView[]> {
  const { results } = await env.DB.prepare("SELECT service, status, meta, last_ok_at, last_error, secret_enc IS NOT NULL AS has_key FROM connections").all<{
    service: Service;
    status: ConnectionView["status"];
    meta: string;
    last_ok_at: string | null;
    last_error: string | null;
    has_key: number;
  }>();
  const out: ConnectionView[] = results.map(({ has_key, ...r }) => {
    const v = { ...r, meta: parseJson<Record<string, unknown>>(r.meta, {}) };
    if (has_key || r.status === "error" || !hostKeyFor(env, r.service)) return v;
    if (r.status === "disconnected") return { ...v, status: "ok", meta: { host: true }, last_ok_at: null, last_error: null };
    return { ...v, status: "ok", meta: { ...v.meta, host: true } };
  });
  for (const service of Object.keys(HOST_KEY_SERVICES) as Service[]) {
    if (!out.some((r) => r.service === service) && hostKeyFor(env, service)) out.push({ service, status: "ok", meta: { host: true }, last_ok_at: null, last_error: null });
  }
  return out;
}
