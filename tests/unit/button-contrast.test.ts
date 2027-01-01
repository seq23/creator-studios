// The dark button (`.btn.dark`) must read and must show, in every studio theme, light and dark.
// It was filled with --espresso, which stays dark in dark mode: the button vanished into the card.
// Reads the real CSS and the real themes; cascade order is the one worker/routes/studio.ts builds:
// tokens < tokens dark < theme light < theme dark.
import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";

type Vars = Record<string, string>;
type Rgb = [number, number, number];

const read = (p: string) => readFileSync(new URL(`../../${p}`, import.meta.url), "utf8").replace(/\/\*[\s\S]*?\*\//g, "");
const tokens = read("app/styles/tokens.css");
const global = read("app/styles/global.css");
const themes = JSON.parse(readFileSync(new URL("../../studios/themes.json", import.meta.url), "utf8")) as Record<string, { light?: Vars; dark?: Vars }>;

function rule(css: string, selector: string): Vars {
  const at = css.indexOf(`\n${selector} {`);
  if (at < 0) throw new Error(`no rule for ${selector}`);
  const body = css.slice(css.indexOf("{", at) + 1, css.indexOf("}", at));
  return Object.fromEntries(
    body.split(";").map((d) => d.trim()).filter(Boolean).map((d) => [d.slice(0, d.indexOf(":")).trim(), d.slice(d.indexOf(":") + 1).trim()]),
  );
}

const resolve = (v: string, vars: Vars): string =>
  v.replace(/var\((--[a-z0-9-]+)\)/g, (_, name: string) => {
    if (!(name in vars)) throw new Error(`unset ${name}`);
    return resolve(vars[name]!, vars);
  });

function colour(v: string): Rgb {
  const hex = v.match(/^#([0-9a-f]{6})$/i);
  if (hex) return [0, 2, 4].map((i) => parseInt(hex[1]!.slice(i, i + 2), 16)) as Rgb;
  const mix = v.match(/^color-mix\(in srgb, (#[0-9a-f]{6}) (\d+)%, (#[0-9a-f]{6})\)$/i);
  if (mix) {
    const [a, b, p] = [colour(mix[1]!), colour(mix[3]!), Number(mix[2]) / 100];
    return a.map((n, i) => n * p + b[i]! * (1 - p)) as Rgb;
  }
  throw new Error(`a colour this test cannot read: ${v}`);
}

function contrast(a: Rgb, b: Rgb): number {
  const lum = (c: Rgb) => {
    const [r, g, bl] = c.map((n) => (n / 255 <= 0.04045 ? n / 255 / 12.92 : ((n / 255 + 0.055) / 1.055) ** 2.4));
    return 0.2126 * r! + 0.7152 * g! + 0.0722 * bl!;
  };
  const [hi, lo] = [lum(a), lum(b)].sort((x, y) => y - x);
  return (hi! + 0.05) / (lo! + 0.05);
}

const names = Object.keys(themes).filter((k) => !k.startsWith("_"));
const cases = names.flatMap((name) => (["light", "dark"] as const).map((mode) => ({ name, mode })));

describe("the dark button, every studio theme", () => {
  it("has the themes to check", () => {
    expect(names.length).toBeGreaterThanOrEqual(6);
  });

  it.each(cases)("$name, $mode: the words read at 4.5:1 and the button shows at 3:1", ({ name, mode }) => {
    const t = themes[name]!;
    const vars: Vars = {
      ...rule(tokens, ":root"),
      ...(mode === "dark" ? rule(tokens, ':root[data-theme="dark"]') : {}),
      ...t.light,
      ...(mode === "dark" ? t.dark : {}),
    };
    const rest = rule(global, ".btn.dark");
    const hover = { ...rest, ...rule(global, ".btn.dark:hover") };
    for (const style of [rest, hover]) {
      const fill = colour(resolve(style.background!, vars));
      expect(contrast(colour(resolve(style.color!, vars)), fill)).toBeGreaterThanOrEqual(4.5);
      // the page, the card and the raised card: everywhere a button sits
      for (const ground of ["--bg", "--surface", "--surface-2"]) {
        expect(contrast(fill, colour(resolve(vars[ground]!, vars))), ground).toBeGreaterThanOrEqual(3);
      }
    }
  });
});
