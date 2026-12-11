// The help centre as a non-technical creator uses it (owner, 26 Sep 2026: "the help section has
// the same screenshot — it needs an overhaul"). Every guide in the index is a short numbered
// walk-through with one picture per step that the screenshot job can take, and search answers
// the questions she would actually type. The pictures themselves are checked by the validator
// help-pictures; the screenshot job (tests/e2e/help-screenshots.spec.ts) fails a step whose
// target is not on screen.
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { softMax, softMin } from "../soft-limit";
import index from "../../help/index.json";
import { parseGuide, SCREEN_ROUTES } from "../../app/lib/markdown";
import { STUDIO_TOKEN, fillStudio, searchGuides, visibleGuides } from "../../app/lib/guides";
import { FakeLlm } from "@worker/services/openrouter";
// @ts-expect-error plain .mjs validator, no types
import { parseJsonc } from "../../scripts/validators/studio-isolation.mjs";

const guides = (index.guides as { slug: string; screen: string; title: string; group: string }[]).map((g) => ({ ...g, parsed: parseGuide(readFileSync(path.resolve("help/guides", `${g.slug}.md`), "utf8")) }));

describe("every help guide", () => {
  // Counts and lengths of our own guides only warn (no-petty-tests); zero guides, no steps or an empty step still fail.
  it("exists (Rule 0)", () => {
    expect(guides.length).toBeGreaterThan(0);
    softMin(guides.length, 60, "help guides");
  });
  it.each(guides.map((g) => [g.slug, g] as const))("%s: a few short steps, each with its own picture of that step", (slug, g) => {
    expect(g.parsed.steps.length).toBeGreaterThan(0);
    softMin(g.parsed.steps.length, 2, `${slug} steps`);
    softMax(g.parsed.steps.length, 9, `${slug} steps`);
    expect(SCREEN_ROUTES[g.screen], `${slug}: screen`).toBeTruthy();
    expect(g.parsed.meta.last_checked).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    g.parsed.steps.forEach((s, i) => {
      const where = `${slug} step ${i + 1}`;
      const look = /^\/looks\/[a-z_]+\.webp$/.test(s.image ?? "");
      if (!look) expect(s.image, where).toBe(`/help/screenshots/${slug}-${i + 1}.png`);
      if (!look) expect(!!s.mock || !!s.target, `${where}: a target on screen or a mock frame`).toBe(true);
      expect(s.route, where).not.toBe("external");
      expect(s.blocks.length, `${where}: says what to do`).toBeGreaterThan(0);
      // plain words: one short paragraph a step
      const words = s.blocks.map((b) => (b.kind === "p" ? b.inline.map((x) => x.v).join("") : "")).join(" ").split(/\s+/).length;
      softMax(words, 65, `${where} words`);
    });
  });
});

describe("the guides match the product", () => {
  it("the login guide shows in code mode, the mode every studio uses", () => {
    expect(visibleGuides("code").map((g) => g.slug)).toContain("log-in");
    expect(visibleGuides("open").map((g) => g.slug)).not.toContain("log-in");
  });
  it("Getting started walks Setup right after logging in: a client studio runs on its own keys", () => {
    const list = /export const CHECKLIST = \[([^\]]*)\]/.exec(readFileSync("app/pages/Help.tsx", "utf8"))![1];
    expect(list.split(",").map((x) => x.trim().replace(/"/g, "")).slice(0, 2)).toEqual(["log-in", "setup"]);
    expect(guides.find((g) => g.slug === "setup")!.group).toBe("getting_started");
  });
  it("no guide names a studio: {{studio}} becomes this studio's own name", () => {
    const raw = (index.guides as { slug: string }[]).map((g) => [g.slug, readFileSync(path.resolve("help/guides", `${g.slug}.md`), "utf8")] as const);
    for (const [slug, r] of raw) expect(r, slug).not.toMatch(/Sample Studio|Sample \d|Sheila|Hadiyah|Mercedes/);
    const tokened = raw.filter(([, r]) => r.includes(STUDIO_TOKEN));
    expect(tokened.length).toBeGreaterThanOrEqual(9); // the connect-* key-naming steps and log-in
    for (const [slug, r] of tokened) {
      const filled = fillStudio(r, "Hadiyah Studio");
      expect(filled, slug).not.toContain("{{");
      expect(filled, slug).toContain("Hadiyah Studio");
    }
  });
  it("help pictures name no studio: the local server they are taken on is \"Your Studio\"", () => {
    // 7 Oct 2026: every studio's Help showed a "Sample Studio" login card and wordmark, because the
    // pictures are taken on the local-dev top level of wrangler.jsonc (scripts/studio.mjs).
    const dev = parseJsonc(readFileSync("wrangler.jsonc", "utf8")) as { vars: { APP_NAME: string; STUDIO_THEME: string } };
    expect(dev.vars.APP_NAME).toBe("Your Studio");
    expect((JSON.parse(dev.vars.STUDIO_THEME) as { wordmark: { name: string } }).wordmark.name).toBe("Your Studio");
    const shots = [readFileSync("tests/e2e/help-mocks.ts", "utf8"), readFileSync("tests/e2e/help-screenshots.spec.ts", "utf8"), readFileSync("tests/e2e/seed-demo.sql", "utf8"), readFileSync("tests/e2e/seed-help-extra.sql", "utf8")].join("\n");
    expect(shots).not.toMatch(/Sample Studio|Sample \d|Sheila|Hadiyah|Mercedes/);
  });
  it("every feature the dashboard has today has a guide", () => {
    const slugs = new Set(guides.map((g) => g.slug));
    for (const s of ["record-your-voice", "make-a-voice-over", "connect-elevenlabs", "read-your-stats", "update-instagram-numbers", "upload-your-tiktok-export", "looks-and-styles", "grid-looks", "edit-in-capcut", "connect-an-editor", "media-kit", "find-brands", "pitch-a-brand", "reply-to-a-brand-offer", "set-your-rates", "negotiate-a-rate", "deal-memo", "invoice-a-brand", "get-listed", "connect-firecrawl", "connect-hunter", "connect-buffer", "someone-elses-video", "how-posting-works", "move-or-remove-a-post", "review-and-approve-clips", "health-lights", "settings-and-switches", "steer-a-dump", "try-another-version"]) expect(slugs, s).toContain(s);
  });
});

describe("Help search answers the way she asks", () => {
  const top = (q: string) => searchGuides(q, "open").slice(0, 3).map((g) => g.slug);
  it.each([
    ["how do I post", "how-posting-works"],
    ["why is my light red", "health-lights"],
    ["how do I get paid by brands", "invoice-a-brand"],
    ["record my voice", "record-your-voice"],
    ["how much should I charge", "set-your-rates"],
    ["my post failed", "a-post-failed"],
    ["instagram numbers", "update-instagram-numbers"],
    ["tiktok export", "upload-your-tiktok-export"],
    ["change the look", "looks-and-styles"],
    ["capcut", "edit-in-capcut"],
    ["a brand emailed me", "reply-to-a-brand-offer"],
    ["find sponsors", "find-brands"],
    ["someone else's video", "someone-elses-video"],
    ["turn off voice overs", "settings-and-switches"],
    ["surprise me", "steer-a-dump"],
    ["change the music", "try-another-version"],
  ])("“%s” finds %s near the top", (q, slug) => {
    expect(top(q)).toContain(slug);
  });
  it("puts the best match first", () => {
    expect(searchGuides("how do I post", "open")[0].slug).toBe("how-posting-works");
    expect(searchGuides("why is my light red", "open")[0].slug).toBe("health-lights");
  });
  it("never returns nothing for a question some guide answers, and nothing for filler alone", () => {
    expect(searchGuides("please how do I upload my videos", "open").length).toBeGreaterThan(0);
    expect(searchGuides("", "open")).toEqual([]);
  });
});

describe("the AI writer's fake has the refused-key shape", () => {
  it("refuses a bad key like the real one, so the reconnect guide pictures a real refusal", async () => {
    expect(await new FakeLlm("bad-key").checkKey()).toEqual({ ok: false, error: "OpenRouter says this key is not valid." });
    expect(await new FakeLlm("good-key").checkKey()).toEqual({ ok: true, error: null });
  });
});
