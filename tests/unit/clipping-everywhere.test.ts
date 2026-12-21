// Clipping is in every studio and its button is in every studio's main nav (owner, 21 Dec 2026).
// Guard: scripts/validators/clipping-everywhere.mjs. Proven both ways: the real repo passes, and each
// way a new studio could ship without it goes red.
import { readdirSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
// @ts-expect-error plain .mjs module
import { checkClipping } from "../../scripts/validators/clipping-everywhere.mjs";
// @ts-expect-error plain .mjs module
import { envBlock, loadRegistry } from "../../scripts/studio.mjs";
import { parseClipping } from "@shared/clipping";
import { parseUpgrades } from "@shared/upgrades";

const shell = readFileSync("app/components/Shell.tsx", "utf8");
const real = readdirSync("studios")
  .filter((f) => f.endsWith(".json") && f !== "themes.json")
  .map((f) => ({ slug: f.replace(/\.json$/, ""), json: JSON.parse(readFileSync(`studios/${f}`, "utf8")) }));
const problems = (studios = real, src = shell) => (checkClipping(studios, src) as { problems: string[] }).problems;

describe("every studio has Clipping and the campaign tools, and the nav button shows in all of them", () => {
  it("the real registry and Shell pass, over all seven studios", () => {
    expect(real.map((s) => s.slug).sort()).toEqual(["ashly", "clips", "hadiyah", "mercedes", "sample1", "sample3", "sheila"]);
    expect(problems()).toEqual([]);
  });

  it("each studio's deployed config has Clipping on and the business tools on", () => {
    const { studios, themes } = loadRegistry();
    for (const s of studios as { slug: string }[]) {
      const vars = (envBlock(s, themes) as { vars: Record<string, string> }).vars;
      expect(parseClipping(vars.CLIPPING).on, s.slug).toBe(true);
      expect(parseUpgrades(vars.UPGRADES).clipBusiness, s.slug).toBe(true);
    }
  });

  it("the studios that were added with Clipping approve every clip; Porch & Party is paused; the ones that had it are untouched", () => {
    const { studios, themes } = loadRegistry();
    const cfg = (slug: string) => parseClipping((envBlock(studios.find((s: { slug: string }) => s.slug === slug), themes) as { vars: Record<string, string> }).vars.CLIPPING);
    for (const slug of ["sheila", "mercedes", "sample1"]) expect(cfg(slug).doItForMe, slug).toBe(false);
    expect(cfg("sample1").running).toBe(false);
    expect(cfg("sheila").running).toBe(true);
    // The studios that already had Clipping keep what they had.
    expect(cfg("clips")).toMatchObject({ running: false, doItForMe: true });
    for (const slug of ["ashly", "hadiyah", "sample3"]) expect(cfg(slug)).toMatchObject({ running: true, doItForMe: false });
  });

  it("a new studio with no Clipping, or without the business tools, is refused", () => {
    const base = real.find((s) => s.slug === "sheila")!;
    const noClip = { slug: "newone", json: { ...base.json, clipping: undefined } };
    expect(problems([...real, noClip]).join("\n")).toMatch(/newone.json: clipping.on must be true/);
    const off = { slug: "newtwo", json: { ...base.json, clipping: { on: false } } };
    expect(problems([...real, off]).join("\n")).toMatch(/newtwo.json: clipping.on must be true/);
    const noBiz = { slug: "newthree", json: { ...base.json, upgrades: { ...base.json.upgrades, clipBusiness: undefined } } };
    expect(problems([...real, noBiz]).join("\n")).toMatch(/newthree.json: upgrades.clipBusiness must be true/);
  });

  it("an empty registry cannot pass by seeing nothing", () => {
    expect(problems([]).join("\n")).toMatch(/no studios found/);
  });

  it("a nav item that hides Clipping (needs), a missing item, or Clipping only under More is refused", () => {
    expect(problems(real, shell.replace(/(\{ to: "\/clipping"[^\n]*group: "daily")( \})/, '$1, needs: "clipping"$2')).join("\n")).toMatch(/has `needs`/);
    expect(problems(real, shell.replace(/\{ to: "\/clipping"[^\n]*\n/, "")).join("\n")).toMatch(/exactly one \/clipping item \(has 0\)/);
    expect(problems(real, shell.replace('"/calendar", "/clipping"]', '"/calendar"]')).join("\n")).toMatch(/TABS .* must list "\/clipping"/);
  });
});
