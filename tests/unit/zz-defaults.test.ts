// @ts-nocheck
// Throwaway proof (never merged): with no new knob set and a picture cropped in the middle 40%, every
// format draws byte-identical markup from main's engine/src (engine/src-main) and this branch's.
import { describe, expect, it, vi } from "vitest";

const stage = vi.hoisted(() => ({ frame: 0, config: { width: 1080, height: 1920, fps: 30, durationInFrames: 300, props: {} as Record<string, unknown> } }));

vi.mock("../../engine/node_modules/remotion", async (importOriginal) => {
  const real = await importOriginal();
  const React = (await import("../../engine/node_modules/react")).default;
  const Offset = React.createContext(0);
  const Sequence = ({ from = 0, durationInFrames = Infinity, children }) => {
    const start = React.useContext(Offset) + from;
    if (stage.frame < start || stage.frame >= start + durationInFrames) return null;
    return React.createElement(Offset.Provider, { value: start }, children);
  };
  return {
    ...real,
    Sequence,
    useCurrentFrame: () => stage.frame - React.useContext(Offset),
    useVideoConfig: () => stage.config,
    Img: ({ src, style }) => React.createElement("img", { src, style }),
    Audio: () => null,
    staticFile: (s) => `/${s}`,
    delayRender: () => 1,
    continueRender: vi.fn(),
    cancelRender: vi.fn(),
  };
});

describe("defaults: main's look and this branch's look", () => {
  it("every format, size, frame and slide draws the same markup", async () => {
    vi.stubGlobal("FontFace", class { load() { return new Promise(() => {}); } });
    vi.stubGlobal("document", { fonts: { add: () => {} } });
    const React = (await import("../../engine/node_modules/react")).default;
    const { renderToStaticMarkup } = await import("../../engine/node_modules/react-dom/server");
    const [mainDir, newDir] = ["../../engine/src-main", "../../engine/src"];
    const was = await import(/* @vite-ignore */ `${mainDir}/formats.tsx`);
    const now = await import(/* @vite-ignore */ `${newDir}/formats.tsx`);
    const { FORMATS } = await import("../../engine/src/library");
    const { SIZES } = await import("../../engine/src/brand");
    let compared = 0;
    const seen = new Set();
    for (const f of FORMATS) {
      for (const fx of [undefined, 0.3, 0.5, 0.7]) {
        const n = f.id === "this-or-that" ? 2 : f.pics[1] > 6 ? 4 : f.pics[1];
        const pics = Array.from({ length: Math.max(f.pics[0], n) }, (_, i) => ({ src: `in/p${i}.jpg`, w: 1200, h: 1600, fx, label: i % 2 ? `Label ${i}` : undefined }));
        const p = {
          brand: "pnp", format: f.id, size: f.kind === "carousel" ? "feed" : "reel", bpm: 100, music: null, pics,
          hook: "Hook words that run on to a second line",
          lines: Array.from({ length: Math.max(f.lines[0], Math.min(f.lines[1], 3)) }, (_, i) => `Line ${i}`),
          count: 7,
          spots: [{ fx: 0.3, fy: 0.3, label: "Spot one" }, { fx: 0.6, fy: 0.6, label: "Spot two" }, { fx: 0.5, fy: 0.4, label: "Spot three" }],
        };
        const carousel = f.kind === "carousel";
        const total = carousel ? 1 : now.durationFrames(p);
        if (!carousel) expect(was.durationFrames(p), f.id).toBe(total);
        for (const size of carousel ? ["feed"] : ["reel", "feed", "pin"]) {
          const frames = carousel ? [0] : Array.from({ length: Math.ceil(total / 4) }, (_, i) => i * 4).concat(total - 1);
          const slides = carousel ? Array.from({ length: now.carouselSlides(p) }, (_, i) => i) : [undefined];
          for (const frame of frames) {
            for (const slide of slides) {
              stage.frame = frame;
              stage.config = { ...stage.config, ...SIZES[size], durationInFrames: total, props: { ...p, size } };
              const a = renderToStaticMarkup(React.createElement(was.Piece, { ...p, size, slide }));
              const b = renderToStaticMarkup(React.createElement(now.Piece, { ...p, size, slide }));
              expect(a.length).toBeGreaterThan(100);
              expect(b, `${f.id} ${size} frame ${frame} slide ${slide} fx ${fx}`).toBe(a);
              compared++;
              seen.add(f.id);
            }
          }
        }
      }
    }
    expect(seen.size).toBe(FORMATS.length);
    console.log(`DEFAULTS IDENTICAL: ${compared} drawings of ${seen.size} formats`);
  });
});
