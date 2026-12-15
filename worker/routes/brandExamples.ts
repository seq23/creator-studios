// Brand examples (Creator Studio rebuild, phase 3; per-studio switch "brandExamples";
// shared/brandExamples.ts): links to videos she likes and what she likes about each. The moment
// picker and the caption writer read them on every cut and words pass (lib/steering.ts). Only the
// owner changes the list; a studio without the switch answers 404 here and its cuts are as before.
import { Hono } from "hono";
import type { Env, Vars } from "../env";
import { requireOwner, requireUser } from "../lib/auth";
import { recordEvent, setSetting } from "../lib/db";
import { fail, readJson } from "../lib/http";
import { upgradesFor } from "../lib/upgrades";
import { BRAND_EXAMPLES_KEY, readBrandExamples } from "../lib/steering";
import { cleanBrandExamples, MAX_BRAND_EXAMPLES, MAX_LIKES_CHARS } from "@shared/brandExamples";

export const brandExamples = new Hono<{ Bindings: Env; Variables: Vars }>();
brandExamples.use("*", requireUser);
brandExamples.use("*", async (c, next) => {
  if (!upgradesFor(c.env).brandExamples) return fail(c, 404, "This studio does not have Brand examples yet.");
  await next();
});

brandExamples.get("/", async (c) => c.json({ examples: await readBrandExamples(c.env), max: MAX_BRAND_EXAMPLES, max_likes: MAX_LIKES_CHARS }));

/** Save her whole list (in her order). A line that is not a link is left out and counted. */
brandExamples.put("/", requireOwner, async (c) => {
  const body = await readJson<{ examples?: unknown }>(c);
  if (!body || !Array.isArray(body.examples)) return fail(c, 400, "Nothing to save.", "upload-brand-docs");
  if (body.examples.length > MAX_BRAND_EXAMPLES) return fail(c, 422, `Keep it to ${MAX_BRAND_EXAMPLES} examples. Take one out, then save.`, "upload-brand-docs");
  const { examples, dropped } = cleanBrandExamples(body.examples);
  if (dropped) return fail(c, 422, dropped === 1 ? "One of those is not a link to a video. Paste the full link, or take it out." : `${dropped} of those are not links to videos. Paste the full links, or take them out.`, "upload-brand-docs");
  await setSetting(c.env.DB, BRAND_EXAMPLES_KEY, examples);
  await recordEvent(c.env.DB, "brand.examples_saved", null, { count: examples.length }, c.get("user").email);
  return c.json({ examples });
});
