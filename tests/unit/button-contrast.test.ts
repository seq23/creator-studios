// The dark button, the picked and ticked states, the alarm red and the gold glyphs must read and show,
// in every studio theme, light and dark. --espresso, --gold-deep and --danger do not brighten in dark
// mode, so what they drew vanished into the card.
// Reads the real CSS and the real themes; cascade order is the one worker/routes/studio.ts builds:
// tokens < tokens dark < theme light < theme dark. Dark is reached two ways (the switch, and the
// phone's own setting), each with its own block in tokens.css, so both are read.
import { describe, expect, it } from "vitest";
import { readdirSync, readFileSync } from "node:fs";

type Vars = Record<string, string>;
type Rgb = [number, number, number];

const read = (p: string) => readFileSync(p, "utf8").replace(/\/\*[\s\S]*?\*\//g, "");
const tokens = read("app/styles/tokens.css");
const global = read("app/styles/global.css");
const sheets = Object.fromEntries(readdirSync("app/styles").filter((f) => f.endsWith(".css")).map((f) => [f, read(`app/styles/${f}`)]));
const themes = JSON.parse(readFileSync("studios/themes.json", "utf8")) as Record<string, { light?: Vars; dark?: Vars }>;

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

// `under` is what shows through a see-through colour
function colour(v: string, under?: Rgb): Rgb {
  if (v === "white") return [255, 255, 255];
  const hex = v.match(/^#([0-9a-f]{6})$/i);
  if (hex) return [0, 2, 4].map((i) => parseInt(hex[1]!.slice(i, i + 2), 16)) as Rgb;
  const soft = v.match(/^rgba\((\d+), (\d+), (\d+), ([\d.]+)\)$/);
  if (soft && under) {
    const a = Number(soft[4]);
    return under.map((n, i) => Number(soft[i + 1]) * a + n * (1 - a)) as Rgb;
  }
  const mix = v.match(/^color-mix\(in srgb, (.+) (\d+)%, (#[0-9a-f]{6}|white)\)$/i);
  if (mix) {
    const [a, b, p] = [colour(mix[1]!, under), colour(mix[3]!), Number(mix[2]) / 100];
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
const DARK_BLOCKS = { dark: ':root[data-theme="dark"]', "system-dark": '  :root:not([data-theme="light"])' };
type Mode = "light" | keyof typeof DARK_BLOCKS;
const cases = names.flatMap((name) => (["light", "dark", "system-dark"] as const).map((mode) => ({ name, mode })));

function palette(name: string, mode: Mode): Vars {
  const t = themes[name]!;
  return {
    ...rule(tokens, ":root"),
    ...(mode === "light" ? {} : rule(tokens, DARK_BLOCKS[mode])),
    ...t.light,
    ...(mode === "light" ? {} : t.dark),
  };
}

describe("the dark button, every studio theme", () => {
  it("has the themes to check", () => {
    expect(names.length).toBeGreaterThanOrEqual(6);
  });

  it.each(cases)("$name, $mode: the words read at 4.5:1 and the button shows at 3:1", ({ name, mode }) => {
    const vars = palette(name, mode);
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

// [stylesheet, selector, the declaration that draws it]: must show at 3:1 on the page and both cards
const MARKS: [string, string, string][] = [
  ["global.css", '.chip-filter[aria-pressed="true"]', "background"],
  ["global.css", ".check input", "accent-color"],
  ["review.css", ".clip-select input", "accent-color"],
  ["sponsored.css", ".sp-todo input", "accent-color"],
  ["voice.css", ".consent input", "accent-color"],
  ["looks.css", ".editing-look input", "accent-color"],
  ["global.css", ".door.on", "border-color"],
  ["global.css", ".door.on", "outline-color"],
  ["global.css", "  .more-sheet a.active", "border-color"],
  ["dump.css", ".door-card.on", "border-color"],
  ["steer.css", ".steer-chip.on", "border-color"],
  ["global.css", ".dot.red", "background"],
  ["global.css", ".dot.green", "background"],
  ["global.css", ".meter.ok > span", "background"],
  ["calendar.css", ".taste-row .btn.on", "border-color"],
  ["deals.css", ".verdict.reply", "border-left-color"],
  ["global.css", ".meter.bad > span", "background"],
];

describe("picked, ticked, alarm and gold marks, every studio theme", () => {
  it.each(cases)("$name, $mode", ({ name, mode }) => {
    const vars = palette(name, mode);
    const value = (file: string, selector: string, prop: string) => {
      const v = rule(sheets[file]!, selector)[prop];
      if (!v) throw new Error(`${selector} has no ${prop}`);
      return resolve(v, vars);
    };
    const grounds = ["--bg", "--surface", "--surface-2"].map((g) => [g, colour(resolve(vars[g]!, vars))] as const);
    for (const [g, ground] of grounds) {
      for (const [file, selector, prop] of MARKS) {
        expect.soft(contrast(colour(value(file, selector, prop)), ground), `${selector} ${prop} on ${g}`).toBeGreaterThanOrEqual(3);
      }
      // green words: the Health page's "Working" on the card, and on the soft green pill
      expect.soft(contrast(colour(value("settings.css", ".light-word.green", "color")), ground), `.light-word.green on ${g}`).toBeGreaterThanOrEqual(4.5);
      const pillFill = colour(value("global.css", ".pill.ok", "background"), ground);
      expect.soft(contrast(colour(value("global.css", ".pill.ok", "color")), pillFill), `.pill.ok on ${g}`).toBeGreaterThanOrEqual(4.5);
      // red words: on the card, on the soft red pill, and on the red button while it is pressed
      const red = colour(value("global.css", ".btn.danger", "color"));
      expect.soft(contrast(red, ground), `.btn.danger on ${g}`).toBeGreaterThanOrEqual(4.5);
      for (const [selector, words] of [[".btn.danger:hover", red], [".pill.bad", colour(value("global.css", ".pill.bad", "color"))]] as const) {
        expect.soft(contrast(words, colour(value("global.css", selector, "background"), ground)), `${selector} on ${g}`).toBeGreaterThanOrEqual(4.5);
      }
    }
    // words on their own fill; a link has none of its own, so it is read on the box it sits in
    for (const [file, selector, box] of [
      ["global.css", '.chip-filter[aria-pressed="true"]'],
      ["global.css", ".help-btn"],
      ["global.css", ".step-num"],
      ["global.css", ".toast a", ".toast"],
      ["dump.css", ".door-card.on .door-icon"],
    ] as [string, string, string?][]) {
      const words = colour(value(file, selector, "color"));
      expect.soft(contrast(words, colour(value(file, box ?? selector, "background"))), `${selector} words`).toBeGreaterThanOrEqual(4.5);
    }
  });

  it("no stylesheet draws a word, border or tick in a colour that stays dark in dark mode", () => {
    const bad = Object.entries(sheets).flatMap(([file, css]) =>
      // any border or outline declaration, shorthand included; ticks; red words
      (css.match(/(?<![\w-])(?:(?:border|outline)[a-z-]*:[^;{}]*var\(--(?:danger|espresso)\)|accent-color: var\(--(?:danger|espresso|gold-deep)\)|color: var\(--danger\))/g) ?? []).map((d) => `${file} ${d}`),
    );
    expect(bad).toEqual([]);
  });
});

// --success stays the deep fill: drawn as words or a glyph it vanishes into a dark card.
it("no stylesheet writes words in the deep success fill", () => {
  const deep = Object.keys(sheets).filter((f) => /(^|[;{\s])color:\s*var\(--success\)/.test(sheets[f]!));
  expect(deep).toEqual([]);
});
