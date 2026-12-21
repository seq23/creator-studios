// Cron lanes (wrangler.jsonc triggers). Each lane is its own file; this switch is the
// only place a cron string is interpreted. The section 6 brief crons ride the existing three
// expressions rather than adding a fourth: the monthly refresh is a daily check that acts on
// the 1st (retrying the 2nd and 3rd), its "draft ready" email goes out on the next hourly run
// after the research job lands, and the weekly adjustment runs in the Monday lane. Rule 0: a lane never exits having done nothing
// silently. Each lane records a health row so Settings shows "last run".
import { reapStuckJobs } from "./reapJobs";
import type { Env } from "../env";
import { setHealth } from "../lib/db";
import { readSettings } from "../routes/settings";
import { log, safeError } from "../lib/log";
import { bufferSync } from "./buffer-sync";
import { dailyMaintenance } from "./daily";
import { weekly } from "./weekly";
import { briefInUseNotice, monthlyBriefRefresh, weeklyBriefAdjust } from "./brief";
import { monthlyNicheRefresh } from "../lib/niche";
import { pollEditorJobs } from "../lib/editorJobs";
import { dailyBrandRefresh } from "./deals";
import { dailyClipping, retryUnreadDiscovery } from "../lib/clipping";
import { readPostViews } from "../lib/postViews";
import { refreshPublicStats } from "../lib/publicStats";
import { youtubeDirectSync } from "../lib/youtubeDirect";
import { photoPostsTick, photoStopLights } from "../lib/photoPosts";
import { wordsPass } from "../lib/wordsPass";
import { finishPendingCuts, retryWaitingCuts } from "../jobs/cut";
import { ensureFirstResearch } from "../lib/setupWait";
import { sendIdleDumps, sendWaitingDumps } from "../routes/dumps";
import { autoRedoSweep } from "../lib/autoRedo";
import { redoBadVoiceOvers } from "../lib/autoVoice";
import { sentDigestTick } from "../lib/sentDigest";
import { digestTick } from "../lib/digest";

/**
 * The "Last <lane> run" note: "OK · Wed, Oct 7, 1:00 PM" in her audience time zone, the same parts
 * the app's fmtDateTime shows (7 Oct 2026: it showed a raw "Wed, 07 Oct 2026 17:00:00 GMT"). Pure.
 */
export function laneOkNote(at: Date, timeZone: string): string {
  let when: string;
  try {
    when = at.toLocaleString("en-US", { timeZone, weekday: "short", month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
  } catch {
    when = at.toLocaleString("en-US", { timeZone: "UTC", weekday: "short", month: "short", day: "numeric", hour: "numeric", minute: "2-digit" }) + " UTC";
  }
  return `OK · ${when}`;
}

/**
 * Which lane a cron string is. The Monday lane's minute and hour differ per studio (studios/<slug>.json
 * weeklyCron, scripts/studio.mjs cronsFor: staggered 1 Nov 2026), so any "<m> <h> * * 1" is weekly. Pure.
 */
export function laneFor(cron: string): "buffer-sync" | "daily" | "weekly" | "unknown" {
  if (cron === "0 * * * *") return "buffer-sync";
  if (cron === "30 13 * * *") return "daily";
  if (/^([0-5]?\d) ([01]?\d|2[0-3]) \* \* 1$/.test(cron)) return "weekly";
  return "unknown";
}

export async function runCron(env: Env, cron: string): Promise<void> {
  const lane = laneFor(cron);
  log.info("cron.start", { lane });
  try {
    if (lane === "buffer-sync") {
      await bufferSync(env);
      const reaped = await reapStuckJobs(env);
      if (reaped) log.warn("cron.jobs_reaped", { reaped });
      // Full videos straight to her channel (Connect YouTube): uploads due, Calendar moves, read-backs.
      await youtubeDirectSync(env);
      // Photo posts (per studio, studios/<slug>.json photoPosts): heads-ups, Skip honoured, due posts out.
      await photoPostsTick(env);
      await photoStopLights(env);
      // The sent-out email: from 7 PM Central, once a day, what Do it for me posted (worker/lib/sentDigest.ts).
      await sentDigestTick(env).catch(() => log.warn("cron.sent_digest_failed"));
      // One digest (per-studio switch emailDigest): the day's one email at her hour; "Posting stopped" joins it.
      await digestTick(env).catch(() => log.warn("cron.digest_failed"));
      // Setup runs by itself and holds nothing (worker/lib/setupWait.ts): a profile with no brief on
      // the way gets one, a brief just written is put to use, and any upload still waiting goes
      // (each at most once). A brief that replaced an earlier one is told to her once.
      await ensureFirstResearch(env);
      await sendWaitingDumps(env, null);
      // A dump whose files all finished uploading is sent even if the button was never tapped; a stalled upload is flagged.
      await sendIdleDumps(env).catch(() => log.warn("cron.idle_dumps_failed"));
      await briefInUseNotice(env).catch(() => log.warn("cron.brief_notice_failed"));
      // Studio fix: clips that came back with no words of their own get them (worker/lib/wordsPass.ts).
      await wordsPass(env).catch(() => log.warn("cron.words_failed"));
      // Uploads waiting because no AI model could look at the videos are tried again (named stop, worker/jobs/cut.ts).
      await retryWaitingCuts(env).catch(() => log.warn("cron.model_wait_failed"));
      // Campaigns no free model could read yet are tried again later the same day, never dropped (worker/lib/clipping.ts).
      await retryUnreadDiscovery(env).catch(() => log.warn("cron.unread_retry_failed"));
      // A cut's follow-on (light, email, editors, voice overs) left over after its callback answered.
      await finishPendingCuts(env).catch(() => log.warn("cron.cut_follow_on_failed"));
      // Held clips are redone on their own, never asking her (owner, 23 Oct 2026; worker/lib/autoRedo.ts).
      await autoRedoSweep(env).catch(() => log.warn("cron.auto_redo_failed"));
      // Below-par voice overs (a model label, no sale) are redone on their own (worker/lib/autoVoice.ts).
      await redoBadVoiceOvers(env).catch(() => log.warn("cron.voice_redo_failed"));
      // Connected editors (docs/EDITORS.md): the screens ask while they are open; this catches the rest.
      const e = await pollEditorJobs(env);
      if (e.polled) log.info("cron.editors", e);
    } else if (lane === "daily") {
      await dailyMaintenance(env);
      await monthlyBriefRefresh(env);
      // Studio fix: what converts in this studio's niche, researched monthly (worker/lib/niche.ts).
      await monthlyNicheRefresh(env).catch(() => log.warn("cron.niche_failed"));
      // No-login stats, daily: YouTube's public numbers; Instagram's at most once a day.
      await refreshPublicStats(env);
      await dailyBrandRefresh(env);
      // Clipping: re-score by the clock and find campaigns (only while its switch is on; worker/lib/clipping.ts).
      await dailyClipping(env).catch(() => log.warn("cron.clipping_failed"));
      // View counts for what went out through Buffer, read once a day (worker/lib/postViews.ts).
      await readPostViews(env).catch(() => log.warn("cron.post_views_failed"));
    } else if (lane === "weekly") {
      await weekly(env);
      await weeklyBriefAdjust(env);
    }
    else {
      log.warn("cron.unknown");
      return;
    }
    const tz = (await readSettings(env).catch(() => null))?.audience_timezone || env.AUDIENCE_TIMEZONE || "America/New_York";
    await setHealth(env.DB, `Last ${lane} run`, "green", laneOkNote(new Date(), tz), null);
    log.info("cron.done", { lane });
  } catch (e) {
    await setHealth(env.DB, `Last ${lane} run`, "red", safeError(e), "i-didnt-get-an-email");
    log.error("cron.failed", { lane });
  }
}
