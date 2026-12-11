// The TEST run's verdict (scripts/clipping-test-run.mjs checkRun, workflow selftest-clipping.yml job "run"):
// it passes only when a marked TEST campaign went campaign → cut → gates → held or posted on the local
// Worker, and fails on a run that did nothing, an unrecorded or unexplained outcome, a caption without
// the disclosure first, or a post that reached a channel.
import { describe, expect, it } from "vitest";
// @ts-expect-error plain .mjs, no types
import { checkRun, TEST_CAMPAIGN } from "../../scripts/clipping-test-run.mjs";

const good = () => ({
  env: "dev",
  campaign: { id: "cmp_1", ...TEST_CAMPAIGN },
  job: { id: "job_1", status: "done" },
  clips: [
    { id: "clp_1", caption: "#ad Three seconds to orbit", auto: { outcome: "held", stop: "BUYER_READ_UNSURE", reason: "The AI checker did not answer, so the clip waits for you." } },
    { id: "clp_2", caption: "#ad The crew answers", auto: { outcome: "posted", stop: null, reason: null } },
  ],
  posts: [{ id: "pst_1", clip_id: "clp_2", platform: "tiktok", status: "planned", url: null }],
});

describe("the TEST run's verdict", () => {
  it("a TEST campaign cut into clips, each held with its reason or posted to the planner only, passes", () => {
    expect(checkRun(good())).toEqual([]);
    expect(TEST_CAMPAIGN.name).toMatch(/\bTEST\b/);
    expect(TEST_CAMPAIGN.rules_text).toMatch(/\bTEST\b/);
    expect(TEST_CAMPAIGN.is_test).toBe(true);
  });

  it("fails a run that did nothing: job not done, or no clip back", () => {
    expect(checkRun({ ...good(), job: { status: "failed", safe_error: "x" } }).join()).toMatch(/did not finish/);
    expect(checkRun({ ...good(), clips: [], posts: [] }).join()).toMatch(/no clip came back/);
  });

  it("fails a campaign not marked TEST, or a Worker that is not the local dev one", () => {
    expect(checkRun({ ...good(), campaign: { ...good().campaign, name: "Brand launch" } }).join()).toMatch(/not marked TEST/);
    expect(checkRun({ ...good(), campaign: { ...good().campaign, rules_text: "Tag the brand." } }).join()).toMatch(/not marked TEST/);
    expect(checkRun({ ...good(), env: "production" }).join()).toMatch(/not the local dev Worker/);
  });

  it("fails a clip with no recorded outcome, a held clip without its stop or reason, and a caption without the disclosure first", () => {
    const g = good();
    expect(checkRun({ ...g, clips: [{ ...g.clips[0], auto: null }] }).join()).toMatch(/no Do it for me outcome/);
    expect(checkRun({ ...g, clips: [{ ...g.clips[0], auto: { outcome: "held", stop: "BUYER_READ_UNSURE", reason: "" } }] }).join()).toMatch(/without its stop and reason/);
    expect(checkRun({ ...g, clips: [{ ...g.clips[0], auto: { outcome: "maybe", stop: null, reason: null } }] }).join()).toMatch(/without its stop and reason/);
    expect(checkRun({ ...g, clips: [{ ...g.clips[0], caption: "Three seconds to orbit #ad" }] }).join()).toMatch(/does not lead with #ad/);
  });

  it("fails when any post reached a channel: posted, in Buffer, or with a link", () => {
    const g = good();
    for (const p of [{ status: "posted" }, { status: "in_buffer" }, { status: "planned", url: "https://www.tiktok.com/@x/video/1" }])
      expect(checkRun({ ...g, posts: [{ ...g.posts[0], ...p }] }).join()).toMatch(/reached a channel/);
  });
});
