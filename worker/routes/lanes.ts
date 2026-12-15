// Lanes (Creator Studio rebuild, phase 2; per-studio switch "lanes", shared/lanes.ts): one row per
// content type with its queue, next post, stats and rules. Only the owner changes a lane's rules;
// a studio without the switch answers 404 here and its posting is exactly as before.
import { Hono } from "hono";
import type { Env, Vars } from "../env";
import { requireOwner, requireUser } from "../lib/auth";
import { recordEvent, setSetting } from "../lib/db";
import { fail, readJson } from "../lib/http";
import { upgradesFor } from "../lib/upgrades";
import { laneSummaries, LANE_RULES_KEY, readLaneRules } from "../lib/lanes";
import { cleanLaneRules, isLaneKey, laneInfo } from "@shared/lanes";

export const lanes = new Hono<{ Bindings: Env; Variables: Vars }>();
lanes.use("*", requireUser);
lanes.use("*", async (c, next) => {
  if (!upgradesFor(c.env).lanes) return fail(c, 404, "This studio does not have lanes yet.");
  await next();
});

lanes.get("/", async (c) => c.json({ lanes: await laneSummaries(c.env) }));

/** Change one lane's rules (any field left out keeps what she had). */
lanes.patch("/:key", requireOwner, async (c) => {
  const key = c.req.param("key");
  if (!isLaneKey(key)) return fail(c, 404, "That lane doesn't exist.");
  const body = await readJson<Record<string, unknown>>(c);
  if (!body || typeof body !== "object") return fail(c, 400, "Nothing to save.");
  const all = await readLaneRules(c.env);
  const info = laneInfo(key);
  if (body.max_seconds === null && info.platform_max_seconds !== null) return fail(c, 422, `${info.label} has a longest clip of ${info.platform_max_seconds} seconds, so it needs a limit.`);
  if (key === "clipping" && body.auto !== undefined) return fail(c, 422, "Clipping posts on its own switch on the Clipping screen.");
  const next = cleanLaneRules(key, { ...all[key], ...body });
  await setSetting(c.env.DB, LANE_RULES_KEY, { ...all, [key]: next });
  await recordEvent(c.env.DB, "lane.rules_changed", key, { fields: Object.keys(body).filter((k) => k in next).length }, c.get("user").email);
  return c.json({ lane: key, rules: next });
});
