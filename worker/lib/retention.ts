// File retention for her originals (owner, 20 Nov 2026), run once a day by the daily lane
// (worker/crons/daily.ts). The rule is pure in worker/domain/retention.ts; this file reads D1, sends
// the creator's emails through the studio's own sender, clears the files and reports.
//
//   14 days before: "Your originals clear in 14 days" with Download all / Keep them (/originals/<token>)
//   3 days before:  the same, "in 3 days"
//   when cleared:   "Your originals were cleared" (her clips, covers and posts are untouched)
//
// Never cleared: anything on her own storage while Keep my originals is on (Settings, on by default; 21 Dec 2026),
// a dump she kept (dumps.originals_kept), a dump still being cut or with a cut job
// queued or running, or anything whose warning did not go out. NAMED STOP: when the studio's email
// is not set up (practice mode) no warning can reach her, so nothing is cleared and the "File
// clean-up" light says so (fix guide setup-email). One OUTPUT line per run.
//
// That is the rule for HER OWN storage. On the host's shared storage (owner, 21 Nov 2026) originals
// clear 7 days after their clips or 14 days after upload, whichever comes first, with one heads-up 3
// days before when the studio has email; no studio email does not pause it (the host's storage must
// rotate). With her own storage every file is decided by where its verified copy lives, never by its
// upload date: a dump is warned about or cleared under her rule only when her bucket holds every file
// of it, checked. Until then nothing of it is cleared. The one thing that goes on the shared timing is
// OUR host copy of a file Move my files verified into her bucket (same size). A studio with no storage at all (Hadiyah before she adds hers) clears
// nothing here: the host empties that bucket by hand, and measureStorage stops counting what is gone.
import type { Env } from "../env";
import { fakeServices } from "../env";
import { setHealth, setSetting } from "./db";
import { newId } from "./ids";
import { log } from "./log";
import { practice } from "./practice";
import { readSettings } from "../routes/settings";
import { readKeepOriginals } from "./creatorSettings";
import { emailFrame, sendEmail } from "../services/email";
import { originalsToken, retentionStep, type RetentionDump, type RetentionRule } from "../domain/retention";
import { filesPlace, HOST_STORAGE } from "../domain/tidy";
import { clearVerifiedHostCopies, mayClear, STORAGE_UNSURE_WORDS } from "../services/s3files";
import { gbWords } from "@shared/bytes";
import { RAW_RETENTION_DAYS } from "@shared/constants";

export const RETENTION_LIGHT = "File clean-up";

interface DumpFacts extends RetentionDump {
  created_at: string;
  files: number;
  bytes: number;
}

const DUMPS_SQL = `SELECT d.id, d.status, d.ready_at, d.created_at, d.originals_kept AS kept,
  EXISTS (SELECT 1 FROM jobs j WHERE j.ref_id = d.id AND j.status IN ('queued','dispatched','running')) AS open_job,
  (SELECT sent_at FROM file_notices n WHERE n.dump_id = d.id AND n.stage = '14') AS sent14,
  (SELECT sent_at FROM file_notices n WHERE n.dump_id = d.id AND n.stage = '3') AS sent3,
  COUNT(a.id) AS files, COALESCE(SUM(a.size_bytes), 0) AS bytes, MAX(a.created_at) AS uploaded_at
  FROM dumps d JOIN assets a ON a.dump_id = d.id AND a.upload_status = 'uploaded' AND a.raw_deleted_at IS NULL
  GROUP BY d.id ORDER BY d.created_at LIMIT 500`;

const dayWords = (iso: string, tz: string) => new Date(iso).toLocaleDateString("en-US", { weekday: "short", month: "short", day: "numeric", timeZone: tz });
const dumpWords = (d: DumpFacts, tz: string) => `Your dump from ${new Date(d.created_at.endsWith("Z") ? d.created_at : `${d.created_at}Z`).toLocaleDateString("en-US", { month: "short", day: "numeric", timeZone: tz })}: ${d.files} ${d.files === 1 ? "file" : "files"}, ${gbWords(d.bytes)}`;

/** "Hi Hadiyah," when the studio knows her name (the other studio emails' frame has no greeting of its own). */
const greeting = (env: Env) => (env.OWNER_NAME?.trim() ? [`Hi ${env.OWNER_NAME.trim()},`] : []);

/** The warning email (14 or 3 days; "shared" = the host's shared storage's one heads-up). Pure apart from the token. */
export async function warningEmail(env: Env, days: 14 | 3, dumps: (DumpFacts & { clears: string })[], batchId: string, tz: string, rule: RetentionRule = "own") {
  const first = dumps.map((d) => d.clears).sort()[0];
  const url = `${env.PUBLIC_BASE_URL}/originals/${await originalsToken(env.SESSION_SECRET, batchId)}`;
  if (rule === "shared") {
    const lines = [
      ...greeting(env),
      `Your studio's storage is shared, so it clears original uploads ${HOST_STORAGE.rawAfterClipsDays} days after their clips are made, or ${HOST_STORAGE.rawAfterUploadDays} days after upload, whichever comes first.`,
      ...dumps.map((d) => `${dumpWords(d, tz)}. Clears ${dayWords(d.clears, tz)}.`),
      "Your clips stay. Only the original uploads go.",
      "Want them? Open your files to download them. To keep originals in your studio for longer, add your own storage in Settings → Storage (free Backblaze B2 holds 10 GB).",
    ];
    return { subject: `Your original files clear ${dayWords(first, tz)}`, ...emailFrame(`Your original files clear ${dayWords(first, tz)}`, lines, { label: "Open my files", url }) };
  }
  const lines = [
    ...greeting(env),
    days === 14
      ? `Original videos are big, so your studio clears the ones you upload ${RAW_RETENTION_DAYS} days after their clips are ready, and never before two emails like this one.`
      : "This is the last reminder before these original files are cleared.",
    ...dumps.map((d) => `${dumpWords(d, tz)}. Clears ${dayWords(d.clears, tz)}.`),
    "Your clips stay. Only the original uploads go.",
    "Want them? Open your files to download them, or to keep them in your studio so they are never cleared.",
  ];
  const title = `Your original files clear in ${days} days`;
  const subject = days === 14 ? `${title} (${dayWords(first, tz)})` : `Last reminder: your original files clear ${dayWords(first, tz)}`;
  return { subject, ...emailFrame(title, lines, { label: "Open my files", url }) };
}

/**
 * Which rule this studio's originals follow: the shared rule on the host's storage, her own rule with
 * her own storage (whenever they were uploaded: worker/services/s3files.ts mayClear then decides per
 * file). Null = this studio clears nothing here (no storage at all). Pure.
 */
export async function ruleFor(env: Env): Promise<((d: DumpFacts) => RetentionRule) | null> {
  const place = filesPlace(env);
  if (place === "none") return null;
  const rule: RetentionRule = place === "host" ? "shared" : "own";
  return () => rule;
}

/** A dump's originals still stored, and the ones of them the clean-up may clear. */
async function originalsOf(env: Env, dumpId: string) {
  const { results: found } = await env.DB.prepare("SELECT id, r2_key, size_bytes FROM assets WHERE dump_id = ? AND upload_status = 'uploaded' AND raw_deleted_at IS NULL").bind(dumpId).all<{ id: string; r2_key: string; size_bytes: number }>();
  const clearable: typeof found = [];
  for (const a of found) if (await mayClear(env.FILES, a.r2_key, env.DB)) clearable.push(a);
  return { found, clearable };
}

/** The note after clearing. Pure. */
export function clearedEmail(env: Env, dumps: DumpFacts[], tz: string) {
  const lines = [
    ...greeting(env),
    "After the two reminder emails, these original files were cleared today:",
    ...dumps.map((d) => `${dumpWords(d, tz)}.`),
    "Your clips, covers, captions and posts are all still there. Nothing else changed.",
  ];
  return { subject: "Your original files were cleared", ...emailFrame("Your original files were cleared", lines, { label: "Open my studio", url: env.PUBLIC_BASE_URL }) };
}

export interface RetentionResult {
  checked: number;
  warned14: number;
  warned3: number;
  cleared_dumps: number;
  cleared_files: number;
  cleared_bytes: number;
  paused: boolean;
  /** dumps she kept before the shared storage rotated, waiting because studio email is not set up */
  kept_waiting: number;
  /** originals left alone: her bucket has no checked copy of them, or a bucket did not answer */
  held_files: number;
  /** our host copies cleared because her bucket holds the checked one (her files stay) */
  host_copies: number;
}

export async function originalsRetention(env: Env, now = new Date()): Promise<RetentionResult> {
  // Her saved storage could not be read (worker/lib/practice.ts placeFiles): her originals may live only in a bucket we cannot
  // see, and the host copy we CAN see says nothing about them. Unsure is keep: no warning, no clear, no file marked gone.
  if (env.FILES_UNSURE === "1") {
    const out: RetentionResult = { checked: 0, warned14: 0, warned3: 0, cleared_dumps: 0, cleared_files: 0, cleared_bytes: 0, paused: false, kept_waiting: 0, held_files: 0, host_copies: 0 };
    await setHealth(env.DB, RETENTION_LIGHT, "yellow", `Nothing was cleared today: ${STORAGE_UNSURE_WORDS}`, "own-storage");
    log.warn("file_retention.unsure", { place: filesPlace(env) });
    return out;
  }
  const rule = await ruleFor(env);
  if (!rule) {
    // No storage of her own and no share of the host's: nothing of hers is kept here to clear.
    const out: RetentionResult = { checked: 0, warned14: 0, warned3: 0, cleared_dumps: 0, cleared_files: 0, cleared_bytes: 0, paused: false, kept_waiting: 0, held_files: 0, host_copies: 0 };
    await setHealth(env.DB, RETENTION_LIGHT, "green", "Your files go in your own storage once you add it (Settings → Storage). Nothing to clear here.");
    log.info("OUTPUT", { job: "file_retention", place: "none", ...out });
    return out;
  }
  const { results } = await env.DB.prepare(DUMPS_SQL).all<DumpFacts>();
  const out: RetentionResult = { checked: results.length, warned14: 0, warned3: 0, cleared_dumps: 0, cleared_files: 0, cleared_bytes: 0, paused: false, kept_waiting: 0, held_files: 0, host_copies: 0 };
  const settings = await readSettings(env);
  const tz = settings.audience_timezone || env.AUDIENCE_TIMEZONE || "America/New_York";
  // Named stop (her own storage only): with no studio email her warnings cannot reach her, so nothing of hers is cleared.
  const canTell = fakeServices(env) || !practice(env, "resend");
  // Keep my originals (on by default, Settings): on her OWN storage nothing is warned about or cleared. Shared/host storage
  // keeps its rule. Retention only ever skips deletes, so an unreadable switch reads as on.
  const keepOwn = await readKeepOriginals(env);
  const steps = results.map((d) => ({ d, r: rule(d), s: keepOwn && rule(d) === "own" ? ({ do: "none", why: "kept" } as const) : retentionStep(d, now, rule(d), canTell) }));
  // Her own rule takes a dump only when every file of it may go: its warnings must name every file they
  // will take, so a half-moved dump is neither warned about nor cleared.
  for (const x of steps) {
    if (x.r !== "own" || x.s.do === "none") continue;
    const { found, clearable } = await originalsOf(env, x.d.id);
    if (clearable.length === found.length) continue;
    out.held_files += found.length - clearable.length;
    x.s = { do: "none", why: "held" };
  }
  const ownDue = steps.filter((x) => x.r === "own" && x.s.do !== "none");
  const due = steps.filter((x) => x.s.do !== "none" && (canTell || x.r === "shared"));
  if (ownDue.length && !canTell) out.paused = true;
  const at = now.toISOString();
  for (const [days, r] of [[14, "own"], [3, "own"], [3, "shared"]] as const) {
    const batch = due.filter((x) => x.r === r && x.s.do === (days === 14 ? "warn14" : "warn3")).map((x) => ({ ...x.d, clears: (x.s as { clears: string }).clears }));
    if (!batch.length) continue;
    const batchId = newId("fnb");
    const mail = await warningEmail(env, days, batch, batchId, tz, r);
    const sent = await sendEmail(env, { kind: "heads_up", to: settings.notify_emails, subject: mail.subject, html: mail.html, text: mail.text, refId: batchId, urgent: days === 3 });
    // Only a warning that went out counts; without it nothing clears (tried again tomorrow).
    if (!sent.ok) continue;
    await env.DB.batch(batch.map((d) => env.DB.prepare("INSERT OR IGNORE INTO file_notices (dump_id, stage, batch_id, sent_at) VALUES (?, ?, ?, ?)").bind(d.id, String(days), batchId, at)));
    if (days === 14) out.warned14 += batch.length;
    else out.warned3 += batch.length;
  }
  const clear = due.filter((x) => x.s.do === "clear").map((x) => x.d);
  const cleared: DumpFacts[] = [];
  for (const d of clear) {
    // A last warning still waiting in the digest queue (its email failed) has not reached her: the files stay.
    const untold = await env.DB.prepare("SELECT 1 AS x FROM file_notices n JOIN digest_items i ON i.ref_id = n.batch_id WHERE n.dump_id = ? AND n.stage = '3' AND i.digest_id IS NULL").bind(d.id).first();
    if (untold) continue;
    // Asked again at the moment of deleting: never a file whose only good copy is not in her bucket.
    const { found, clearable: assets } = await originalsOf(env, d.id);
    out.held_files += found.length - assets.length;
    if (!assets.length) continue;
    await env.FILES.delete(assets.map((a) => a.r2_key));
    await env.DB.batch(assets.map((a) => env.DB.prepare("UPDATE assets SET raw_deleted_at = ? WHERE id = ?").bind(at, a.id)));
    cleared.push(d);
    out.cleared_dumps++;
    out.cleared_files += assets.length;
    out.cleared_bytes += assets.reduce((s, a) => s + (a.size_bytes ?? 0), 0);
  }
  if (cleared.length && canTell) {
    const batchId = newId("fnb");
    const mail = clearedEmail(env, cleared, tz);
    await sendEmail(env, { kind: "heads_up", to: settings.notify_emails, subject: mail.subject, html: mail.html, text: mail.text, refId: batchId });
    await env.DB.batch(cleared.map((d) => env.DB.prepare("INSERT OR IGNORE INTO file_notices (dump_id, stage, batch_id, sent_at) VALUES (?, 'done', ?, ?)").bind(d.id, batchId, at)));
  }
  // Our host copies of files she now holds checked, on the shared storage's timing. No notice: she loses nothing.
  if (filesPlace(env) === "own") {
    const keys: string[] = [];
    for (const d of results.filter((x) => retentionStep({ ...x, kept: 0 }, now, "shared", false).do === "clear")) keys.push(...(await originalsOf(env, d.id)).clearable.map((a) => a.r2_key));
    out.host_copies = await clearVerifiedHostCopies(env.FILES, keys, env.DB);
  }
  const kept = steps.filter((x) => x.s.do === "none" && x.s.why === "kept").length;
  // Kept dumps on the shared storage with no studio email: they stay, and the Storage light says so (storageHealth).
  out.kept_waiting = steps.filter((x) => x.s.do === "none" && x.s.why === "kept_no_email").length;
  await setSetting(env.DB, "retention_held", { kept_waiting: out.kept_waiting, at: now.toISOString() });
  if (out.paused) {
    await setHealth(env.DB, RETENTION_LIGHT, "yellow", `Paused: ${ownDue.length} ${ownDue.length === 1 ? "dump's" : "dumps'"} originals are due, but studio email is not set up, so no warning can reach you. Nothing in your own storage is cleared until it is.${out.cleared_files ? ` Cleared from shared storage today: ${out.cleared_files} ${out.cleared_files === 1 ? "file" : "files"}.` : ""}`, "setup-email");
    log.info("OUTPUT", { job: "file_retention", ...out });
    return out;
  }
  await setHealth(env.DB, RETENTION_LIGHT, "green", `${results.length} ${results.length === 1 ? "dump has" : "dumps have"} original files${kept ? ` (${kept} kept)` : ""}. Cleared today: ${out.cleared_files} ${out.cleared_files === 1 ? "file" : "files"}.`);
  log.info("OUTPUT", { job: "file_retention", ...out });
  return out;
}
