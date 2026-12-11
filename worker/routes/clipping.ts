// Clipping (shared/clipping.ts, worker/lib/clipping.ts): the tab's data, the one-tap master switch,
// adding a campaign by hand (refused without a written rights record) and reading its rules.
import { Hono } from "hono";
import type { Env, Vars } from "../env";
import { requireUser } from "../lib/auth";
import { fail, readJson } from "../lib/http";
import { addCampaign, clippingConfig, clippingHome, getCampaign, markRulesSeen, setSwitch, startDiscovery, type CampaignInput } from "../lib/clipping";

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
