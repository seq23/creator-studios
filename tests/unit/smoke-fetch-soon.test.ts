import { describe, expect, it } from "vitest";
// @ts-expect-error plain .mjs script
import { fetchSoon, pageSoon, run } from "../../scripts/studio.mjs";

describe("fetchSoon (studio2's first hand-over: a new hostname failed to resolve for a minute)", () => {
  it("retries while the network fails, then returns the answer", async () => {
    let n = 0;
    const fetcher = async () => {
      n++;
      if (n < 3) throw new TypeError("fetch failed");
      return new Response("ok", { status: 200 });
    };
    const r = await fetchSoon("https://x.test/", undefined, { tries: 5, waitMs: 1, fetcher });
    expect(r.status).toBe(200);
    expect(n).toBe(3);
  });
  it("returns an HTTP error at once, never retrying it away", async () => {
    let n = 0;
    const fetcher = async () => { n++; return new Response("no", { status: 500 }); };
    const r = await fetchSoon("https://x.test/", undefined, { tries: 5, waitMs: 1, fetcher });
    expect(r.status).toBe(500);
    expect(n).toBe(1);
  });
  it("gives up with a named reason when it never answers", async () => {
    const fetcher = async () => { throw new TypeError("fetch failed"); };
    await expect(fetchSoon("https://x.test/", undefined, { tries: 3, waitMs: 1, fetcher })).rejects.toThrow(/after 3 tries/);
  });
});

describe("pageSoon (studio3's first hand-over: / answered 500 seconds after deploy, 200 a minute later)", () => {
  it("reads again while the page answers 5xx, then returns the 200", async () => {
    let n = 0;
    const fetcher = async () => new Response("x", { status: ++n < 3 ? 500 : 200 });
    const res = await pageSoon("https://s.example/", { tries: 5, waitMs: 0, fetcher });
    expect(res.status).toBe(200);
    expect(n).toBe(3);
  });
  it("a 500 that lasts is still returned (judged as broken), and a 404 is returned at once", async () => {
    let n = 0;
    expect((await pageSoon("https://s.example/", { tries: 4, waitMs: 0, fetcher: async () => (n++, new Response("x", { status: 500 })) })).status).toBe(500);
    expect(n).toBe(4);
    let m = 0;
    expect((await pageSoon("https://s.example/", { tries: 4, waitMs: 0, fetcher: async () => (m++, new Response("x", { status: 404 })) })).status).toBe(404);
    expect(m).toBe(1);
  });
});

describe("a failed deploy step always shows its last lines, even when run quietly", () => {
  const capture = (fn: () => void) => {
    const out: string[] = [];
    const orig = process.stdout.write.bind(process.stdout);
    process.stdout.write = ((c: string) => (out.push(String(c)), true)) as typeof process.stdout.write;
    try {
      fn();
    } finally {
      process.stdout.write = orig;
    }
    return out.join("");
  };
  it("quiet and failing: the cause is printed, and the step still throws", () => {
    let threw = false;
    const text = capture(() => {
      try {
        run("sh", ["-c", "echo 'the real cause' >&2; exit 3"], { quiet: true });
      } catch {
        threw = true;
      }
    });
    expect(threw).toBe(true);
    expect(text).toContain("the real cause");
  });
  it("quiet and fine: nothing is printed", () => {
    expect(capture(() => run("sh", ["-c", "echo chatter"], { quiet: true }))).toBe("");
  });
});
