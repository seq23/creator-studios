// Clipping (shared/clipping.ts, worker/lib/clipping.ts): the tab's data, the one-tap master switch,
// adding a campaign by hand (refused without a written rights record) and reading its rules.
import { Hono, type Context } from "hono";
import type { Env, Vars } from "../env";
import { developerEmail, requireUser } from "../lib/auth";
import { sendTestDigest } from "../lib/sentDigest";
import { fail, readJson } from "../lib/http";
import {
  addCampaign,
  approveCampaignClip,
  campaignClips,
  clippingConfig,
  clippingHome,
  clipStats,
  getCampaign,
  markRulesSeen,
  pullBack,
  setAuto,
  setSwitch,
  startCut,
  startDiscovery,
  type CampaignInput,
} from "../lib/clipping";
import { getBuffer } from "../services/buffer";
import { upgradesFor } from "../lib/upgrades";
import { addCampaignByLink, deletePayout, ledger, markSubmission, recordPayout, submissions, type PayoutInput } from "../lib/clipBusiness";
import type { Stopped } from "@shared/clipping";

/** A named stop: its code for the app and tests, its plain-words reason for her. */
const stop = (c: Context, status: 404 | 409 | 422 | 502, s: Stopped) => c.json({ error: s.reason, stop: s.stop }, status);

export const clipping = new Hono<{ Bindings: Env; Variables: Vars }>();
clipping.use("*", requireUser);

const OFF = "Clipping is not part of this studio yet. Ask your helper to switch it on.";

clipping.use("*", async (c, next) => {
  if (!clippingConfig(c.env).on) return fail(c, 404, OFF);
  await next();
});

clipping.get("/", async (c) => c.json(await clippingHome(c.env)));

clipping.post("/switch", async (c) => {
  const body = await readJson<{ on?: unknown }>(c);
  if (!body || typeof body.on !== "boolean") return fail(c, 400, "Say on or off.");
  return c.json({ running: await setSwitch(c.env, body.on) });
});

clipping.post("/campaigns", async (c) => {
  const body = await readJson<CampaignInput>(c);
  if (!body) return fail(c, 400, "Send the campaign card.");
  const r = await addCampaign(c.env, body);
  if (!r.ok) return fail(c, 422, r.reason);
  return c.json({ id: r.id });
});

// Clipping as a business (rebuild phase 5, upgrade clipBusiness): a campaign by its link from any
// marketplace, her own mark that a posted clip was submitted, and the earnings ledger. 404 without
// the upgrade, so a studio that does not have it sees nothing new.
const BUSINESS_OFF = "This studio does not have campaign links, submissions or the earnings ledger yet.";
const business = async (c: Context<{ Bindings: Env; Variables: Vars }>, next: () => Promise<void>) => {
  if (!upgradesFor(c.env).clipBusiness) return fail(c, 404, BUSINESS_OFF);
  await next();
};

clipping.post("/campaigns/link", business, async (c) => {
  const body = await readJson<CampaignInput>(c);
  if (!body) return fail(c, 400, "Send the campaign's link.");
  const r = await addCampaignByLink(c.env, body);
  if (!r.ok) return fail(c, 422, r.reason);
  return c.json({ id: r.id, marketplace: r.marketplace });
});

clipping.get("/submissions", business, async (c) => c.json(await submissions(c.env)));

clipping.post("/submissions/:postId", business, async (c) => {
  const body = await readJson<{ status?: unknown }>(c);
  const r = await markSubmission(c.env, c.req.param("postId") ?? "", body?.status);
  if (!r.ok) return fail(c, r.code, r.reason);
  return c.json({ status: r.status });
});

clipping.get("/ledger", business, async (c) => c.json(await ledger(c.env)));

clipping.post("/payouts", business, async (c) => {
  const body = await readJson<PayoutInput>(c);
  if (!body) return fail(c, 400, "Send the payout.");
  const r = await recordPayout(c.env, body);
  if (!r.ok) return fail(c, 422, r.reason);
  return c.json({ id: r.id });
});

clipping.delete("/payouts/:id", business, async (c) => {
  if (!(await deletePayout(c.env, c.req.param("id") ?? ""))) return fail(c, 404, "That payout is gone.");
  return c.json({ ok: true });
});

/** The rules are shown before any clipping: opening them records that they were read. */
clipping.post("/campaigns/:id/rules-read", async (c) => {
  const row = await getCampaign(c.env, c.req.param("id"));
  if (!row) return fail(c, 404, "That campaign is gone.");
  await markRulesSeen(c.env, row.id);
  return c.json({ ok: true, rules_text: row.rules_text, rights_text: row.rights_text, rights_url: row.rights_url, disclosure: row.disclosure });
});

/** The Refresh button: find campaigns now (one run at a time; never while switched off). */
clipping.post("/refresh", async (c) => {
  const r = await startDiscovery(c.env);
  if (!r.ok) return fail(c, 409, r.reason);
  return c.json(r);
});

/** Clip it: cut this campaign's video into clips (one campaign at a time; only with written rights). */
clipping.post("/campaigns/:id/cut", async (c) => {
  const r = await startCut(c.env, c.req.param("id"));
  if (!r.ok) return stop(c, r.stop === "CLIP_GONE" ? 404 : r.stop === "CUT_NOT_STARTED" ? 502 : 409, r);
  return c.json({ ok: true, job_id: r.jobId });
});

/** Do it for me: the one-tap switch on the Clipping tab. On by default; nothing runs while Clipping is off. */
clipping.post("/do-it-for-me", async (c) => {
  const body = await readJson<{ on?: unknown }>(c);
  if (!body || typeof body.on !== "boolean") return fail(c, 400, "Say on or off.");
  return c.json({ doItForMe: await setAuto(c.env, body.on) });
});

/** Campaign clips (kept out of normal Review): waiting, approved, and what Do it for me did. */
clipping.get("/clips", async (c) => c.json({ clips: await campaignClips(c.env) }));

/** Views per clip and money owed per campaign (an estimate from the campaign's rate). */
clipping.get("/stats", async (c) => c.json(await clipStats(c.env)));

/** Approve a campaign clip: rights and disclosure checked again, then it goes to Buffer. */
clipping.post("/clips/:id/approve", async (c) => {
  const body = await readJson<{ platforms?: unknown }>(c);
  const r = await approveCampaignClip(c.env, c.req.param("id"), c.get("user").email, body?.platforms ?? null);
  if (!r.ok) return stop(c, r.status, r);
  return c.json(r);
});

/** Pull a campaign clip back before it goes out. */
clipping.post("/clips/:id/pull-back", async (c) => {
  const r = await pullBack(c.env, c.req.param("id"), await getBuffer(c.env), c.get("user").email);
  if (!r.ok) return stop(c, r.status, r);
  return c.json(r);
});

/**
 * Developer only: a TEST sent-out email from the newest auto-posted clips, to the host developer's own
 * address (DEVELOPER_EMAIL), never the owner's. Proves the email end to end; marks nothing.
 */
clipping.post("/digest-test", async (c) => {
  const dev = developerEmail(c.env);
  if (!dev || (c.get("user").email ?? "").trim().toLowerCase() !== dev) return fail(c, 403, "Only the studio's developer login can send a test sent-out email.");
  const r = await sendTestDigest(c.env);
  return c.json(r, r.ok ? 200 : 409);
});
