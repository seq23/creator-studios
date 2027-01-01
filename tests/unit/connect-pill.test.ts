// The dot beside "Connected · checked N ago" on Connect follows the Health lights' rule (1 Jan 2027):
// green only for a recent real check; a pasted key last checked over 7 days ago is grey and says when
// it worked. Timed checks and rows with no check time are left as they were. Rendered on the server.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createElement } from "react";
import { renderToString } from "react-dom/server";
import { STALE_AFTER_MS } from "@shared/health";
import type { ConnectionView } from "@shared/types";

vi.mock("../../app/state", () => ({ useApp: () => ({}) }));
vi.mock("../../app/lib/api", () => ({ get: async () => ({}), post: async () => ({}), ApiFailure: class extends Error {} }));

const NOW = Date.parse("2026-11-30T18:00:00.000Z");
const pill = async (service: ConnectionView["service"], age: number | null, extra: Partial<ConnectionView> = {}) => {
  // @ts-expect-error the app's .tsx is typechecked by tsconfig.json (DOM + JSX), not this worker-typed test config
  const { StatusPill } = (await import("../../app/pages/Connect")) as { StatusPill: (p: { conn: ConnectionView }) => null };
  const conn: ConnectionView = { service, status: "ok", meta: {}, last_ok_at: age === null ? null : new Date(NOW - age).toISOString(), last_error: null, ...extra };
  return renderToString(createElement(StatusPill, { conn })).replaceAll("<!-- -->", "");
};

describe("the Connect card's dot", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    vi.stubGlobal("window", { location: { hash: "", pathname: "/" }, addEventListener() {}, removeEventListener() {} });
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("a pasted key checked over 7 days ago is grey and says when it worked, not Working", async () => {
    for (const service of ["openrouter", "firecrawl", "hunter", "opusclip", "vizard", "klap", "submagic", "descript"] as const) {
      const h = await pill(service, STALE_AFTER_MS + 1);
      expect(h, service).toContain('data-light="grey"');
      expect(h, service).toContain('aria-label="Worked when last checked"');
      expect(h, service).toContain("Connected · Worked when last checked · Nov 23. Press “Check again”.");
      expect(h, service).not.toContain("Working");
    }
    expect(await pill("openrouter", STALE_AFTER_MS + 1, { meta: { host: true } })).toContain("Connected for you · Worked when last checked");
  });

  it("is green at 7 days, for timed checks, and where there is no check time", async () => {
    const at7 = await pill("openrouter", STALE_AFTER_MS);
    expect(at7).toContain('data-light="green"');
    expect(at7).toContain("Connected · checked 7 days ago");
    for (const service of ["buffer", "elevenlabs"] as const) expect(await pill(service, 60 * 86_400_000), service).toContain('data-light="green"');
    expect(await pill("openrouter", null, { meta: { host: true } })).toContain('data-light="green"');
  });

  it("leaves a fault red with its reason", async () => {
    const h = await pill("openrouter", 60 * 86_400_000, { status: "error", last_error: "That key was refused." });
    expect(h).toContain('data-light="red"');
    expect(h).toContain("That key was refused.");
    expect(h).not.toContain("Worked when last checked");
  });
});
