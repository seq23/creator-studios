// Creator basics, the screens (21 Dec 2026): Start lists YouTube, Start and the nav switch to creator
// words only when she asks, and the phone bar carries the Review tab with its count. Rendered on the
// server with the app state faked, like login-greeting.test.ts.
import { describe, expect, it, vi } from "vitest";
import { createElement } from "react";
import { renderToString } from "react-dom/server";
import { MemoryRouter } from "react-router-dom";
import { wordsFor } from "@shared/creatorSettings";

type Setup = { key: string; label: string; line: string; done: boolean; to: string; guide: string };
const step = (key: string, done: boolean): Setup => ({ key, label: key, line: key, done, to: "/", guide: "g" });
let connectDone = false;
let wording: string | undefined;
let reviewCount = 0;

vi.mock("../../app/state", () => ({
  useApp: () => ({ me: { email: "a@b.c", wording, features: {} }, counts: { reviewCount, followups: 0 }, health: [] }),
}));
vi.mock("../../app/components/ui", () => ({
  useLoad: (fn: () => unknown) => ({ data: String(fn).includes("/api/home") ? { getSetUp: [step("connect", connectDone), step("profile", false), step("videos", false)] } : [] }),
  PageHead: ({ title }: { title: unknown }) => createElement("h1", null, title as string),
  Skeleton: () => null,
  HelpButton: () => null,
}));
vi.mock("../../app/components/Tour", () => ({ Tour: () => null }));
vi.mock("../../app/components/Wordmark", () => ({ Wordmark: () => null }));
vi.mock("../../app/components/FreeAiNote", () => ({ FreeAiNote: () => null }));
vi.mock("../../app/lib/studio", () => ({ studio: () => ({ appName: "Demo" }) }));
vi.mock("../../app/lib/api", () => ({ get: async () => ({}), post: async () => ({}) }));

const html = async (which: "Start" | "Shell") => {
  vi.stubGlobal("window", { location: { hash: "", pathname: "/" }, addEventListener() {}, removeEventListener() {} });
  // @ts-expect-error the app's .tsx is typechecked by tsconfig.json (DOM + JSX), not this worker-typed test config
  const mod = which === "Start" ? await import("../../app/pages/Start") : await import("../../app/components/Shell");
  const C = which === "Start" ? (mod as { Start: never }).Start : (mod as { Shell: never }).Shell;
  return renderToString(createElement(MemoryRouter, null, createElement(C)));
};
const bar = (h: string) => h.slice(h.indexOf('class="tabbar"'));

describe("creator basics on screen", () => {
  it("Start lists YouTube beside Instagram and TikTok", async () => {
    connectDone = false; wording = undefined;
    const h = await html("Start");
    expect(h).toContain('data-place="youtube"');
    expect(h).toContain('data-place="instagram"');
    expect(h).toContain("YouTube");
  });
  it("Start says business words by default and creator words when she picks them", async () => {
    connectDone = true; wording = undefined;
    expect(await html("Start")).toContain("A few facts about your business");
    expect(await html("Start")).toContain("price list");
    wording = "creator";
    const h = await html("Start");
    expect(h).toContain("A few facts about you<");
    expect(h).not.toContain("your business");
    expect(h).toContain("rate card");
    expect(h).not.toContain("price list");
  });
  it("an odd wording value is read as business", () => {
    expect(wordsFor("pirate").facts).toBe("A few facts about your business");
    expect(wordsFor(undefined).brain).toBe("Client Brain");
    expect(wordsFor("creator").brain).toBe("Brand Brain");
  });
  it("the nav label follows the wording, and nothing else in the nav changes", async () => {
    wording = undefined;
    const a = await html("Shell");
    expect(a).toContain("Client Brain");
    wording = "creator";
    const b = await html("Shell");
    expect(b).toContain("Brand Brain");
    expect(b).not.toContain("Client Brain");
    expect(b.replaceAll("Brand Brain", "Client Brain")).toBe(a);
  });
  it("the phone bar has a Review tab with the count, and Clipping stays on the bar", async () => {
    wording = undefined; reviewCount = 3;
    const b = bar(await html("Shell"));
    expect(b).toMatch(/href="\/review"[^>]*>(?:<svg.*?<\/svg>)?Review<span class="badge" aria-label="3 waiting">3<\/span>/);
    expect(b).toContain('href="/clipping"');
    reviewCount = 0;
    expect(bar(await html("Shell"))).not.toContain('class="badge"');
  });
});
