// Clipping cuts on the Worker side (worker/jobs/clip_cut.ts): the job only ever gets a campaign whose
// written rights pass, and its result is trusted for nothing: another campaign's answer, a campaign
// whose rights went away, another job's files, files not in storage and banned words are refused or
// held; the disclosure leads every caption from the campaign row; clips land as drafts, never posted.
import { beforeEach, describe, expect, it } from "vitest";
import type { Env } from "@worker/env";
import { sqliteD1 } from "./helpers/sqlite-d1";
import { memoryR2 } from "./helpers/r2-memory";
import { clipCutJob, cleanCut, CUT_LIGHT } from "@worker/jobs/clip_cut";
import { CONTENT_REWARDS, hasDisclosure } from "@shared/clipping";
import { NO_RULES, parseRules } from "@shared/contentRules";

let env: Env;
let raw: ReturnType<typeof sqliteD1>["raw"];
const JOB = "job_cut1";
const ID = (n: number) => `clp_${String(n).padStart(16, "0")}`;

function makeEnv(rules = ""): Env {
  const d = sqliteD1();
  raw = d.raw;
  return { DB: d.DB, FILES: memoryR2().FILES, CONTENT_RULES: rules, STUDIO_SLUG: "sample3", FAKE_SERVICES: "1" } as unknown as Env;
}

function campaign(over: Record<string, unknown> = {}) {
  const c = {
    id: "cmp_1",
    name: "TEST Good Show",
    source_url: "https://archive.org/details/test-video",
    rules_text: "TEST rules",
    rights_kind: "campaign_grant",
    rights_text: CONTENT_REWARDS.grant,
    rights_url: CONTENT_REWARDS.termsUrl,
    disclosure: "#ad",
    status: "found",
    ...over,
  };
  raw.prepare(
    "INSERT INTO clip_campaigns (id, name, source_url, rules_text, rights_kind, rights_text, rights_url, disclosure, status, is_test) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 1)",
  ).run(c.id, c.name, c.source_url, c.rules_text, c.rights_kind, c.rights_text, c.rights_url, c.disclosure, c.status);
}

const clip = (n: number, over: Record<string, unknown> = {}) => ({
  id: ID(n),
  start_s: 10 * n,
  end_s: 10 * n + 30,
  duration: 30,
  hook: `TEST hook ${n}`,
  caption: `TEST caption ${n}`,
  layout: "face",
  subtitles: "burned",
  score: 0.8,
  r2_key: `jobs/${JOB}/${ID(n)}.mp4`,
  cover_r2_key: `jobs/${JOB}/${ID(n)}.jpg`,
  hidden: false,
  hidden_reason: null,
  ...over,
});

async function stored(...ns: number[]) {
  for (const n of ns) {
    await env.FILES.put(`jobs/${JOB}/${ID(n)}.mp4`, "mp4");
    await env.FILES.put(`jobs/${JOB}/${ID(n)}.jpg`, "jpg");
  }
}

const apply = (result: unknown, ref = "cmp_1") => clipCutJob.applyResult(env, JOB, ref, result);
const clips = () =>
  raw.prepare("SELECT caption, hidden, hidden_reason, status, campaign_id, r2_key FROM clips ORDER BY r2_key").all() as {
    caption: string;
    hidden: number;
    hidden_reason: string | null;
    status: string;
    campaign_id: string;
    r2_key: string;
  }[];
const light = () => raw.prepare("SELECT light, note FROM health WHERE name = ?").get(CUT_LIGHT) as { light: string; note: string } | undefined;
const guide = () => (raw.prepare("SELECT fix_guide FROM health WHERE name = ?").get(CUT_LIGHT) as { fix_guide: string | null } | undefined)?.fix_guide;

beforeEach(() => {
  env = makeEnv();
});

describe("the job only gets a campaign that may be cut", () => {
  it("gives the campaign, its rules and the studio's content rules to the job", async () => {
    campaign();
    const spec = (await clipCutJob.buildSpec(env, JOB, "cmp_1")) as Record<string, unknown>;
    expect(spec.type).toBe("clip_cut");
    expect(spec.campaign).toMatchObject({ id: "cmp_1", source_url: "https://archive.org/details/test-video", rules_text: "TEST rules" });
    expect(spec.content_rules).toEqual(NO_RULES);
    expect(spec.clip_target).toBeGreaterThanOrEqual(5);
  });

  it("refuses a campaign with no written rights, a closed one, an http link, or none at all", async () => {
    campaign({ id: "no_rights", rights_kind: null, rights_text: "" });
    campaign({ id: "dead", status: "dead" });
    campaign({ id: "http", source_url: "http://archive.org/details/x" });
    for (const id of ["no_rights", "dead", "http", "missing"]) await expect(clipCutJob.buildSpec(env, JOB, id)).rejects.toThrow();
  });
});

describe("the result is re-checked here", () => {
  beforeEach(() => campaign());

  it("stores clips as drafts for their campaign, the disclosure first in every caption", async () => {
    await stored(1, 2, 3, 4, 5);
    await apply({ campaign_id: "cmp_1", clips: [1, 2, 3, 4, 5].map((n) => clip(n)), stops: [], source: { duration: 600 } });
    const rows = clips();
    expect(rows).toHaveLength(5);
    for (const r of rows) {
      expect(r.status).toBe("draft");
      expect(r.campaign_id).toBe("cmp_1");
      expect(r.hidden).toBe(0);
      expect(hasDisclosure(r.caption, "#ad")).toBe(true);
    }
    expect(light()?.light).toBe("green");
    expect(raw.prepare("SELECT status, last_cut_at IS NOT NULL AS cut FROM clip_campaigns WHERE id = 'cmp_1'").get()).toEqual({ status: "clipping", cut: 1 });
  });

  it("keeps a caption that already leads with the disclosure as it is (never twice)", () => {
    expect(cleanCut(clip(1, { caption: "#ad TEST" }), JOB, NO_RULES, "#ad")!.caption).toBe("#ad TEST");
  });

  it("refuses another job's files, a path trick, a bad id and files that are not in storage", async () => {
    await stored(1, 2);
    // the other job's file really is in storage: only the folder check can refuse it
    await env.FILES.put(`jobs/other/${ID(2)}.mp4`, "mp4");
    await apply({
      campaign_id: "cmp_1",
      clips: [
        clip(1),
        clip(2, { r2_key: `jobs/other/${ID(2)}.mp4` }),
        clip(3), // never uploaded
        clip(4, { id: "../../x", r2_key: `jobs/${JOB}/../../x.mp4` }),
      ],
      stops: [],
    });
    expect(clips().map((r) => r.r2_key)).toEqual([`jobs/${JOB}/${ID(1)}.mp4`]);
  });

  it("holds a clip the critic failed, one with no verdict, and one whose words break the studio's rules", async () => {
    env = makeEnv(JSON.stringify({ banWords: ["secretword"] }));
    campaign();
    await stored(1, 2, 3, 4);
    await apply({
      campaign_id: "cmp_1",
      clips: [clip(1, { hidden: true, hidden_reason: "the speaker's face is cut off by the vertical frame" }), clip(2, { hidden: undefined }), clip(3, { hook: "the secretword plan" }), clip(4)],
      stops: [],
    });
    const rows = clips();
    expect(rows.map((r) => r.hidden)).toEqual([1, 1, 1, 0]);
    expect(rows[0].hidden_reason).toContain("face");
    expect(rows[2].hidden_reason).toContain("content rules");
    expect(light()?.note).toMatch(/1 of 4/);
    expect(parseRules(env.CONTENT_RULES).banWords).toEqual(["secretword"]);
  });

  it("stores nothing from an answer for another campaign, or for a campaign whose rights went away", async () => {
    await stored(1);
    await apply({ campaign_id: "cmp_other", clips: [clip(1)], stops: [] });
    expect(clips()).toHaveLength(0);
    raw.prepare("UPDATE clip_campaigns SET rights_kind = NULL").run();
    await apply({ campaign_id: "cmp_1", clips: [clip(1)], stops: [] });
    expect(clips()).toHaveLength(0);
    expect(light()?.light).toBe("yellow");
  });

  it("a named stop with no clips stores nothing and says why", async () => {
    await apply({ campaign_id: "cmp_1", clips: [], stops: [{ stop: "MODEL_UNAVAILABLE", note: "No free model could pick the moments today, so no clip was made." }] });
    expect(clips()).toHaveLength(0);
    expect(light()?.light).toBe("yellow");
    expect(light()?.note).toContain("No free model could pick the moments today");
    // its fix: the guide for the AI writer, and a sentence of what to do
    expect(guide()).toBe("connect-openrouter");
    expect(light()!.note.length).toBeGreaterThan("No free model could pick the moments today, so no clip was made.".length);
  });

  it("a failed job keeps nothing and turns its light yellow", async () => {
    await clipCutJob.onFailure(env, JOB, "cmp_1", "x");
    expect(light()?.light).toBe("yellow");
    expect(guide()).toBe("setup-job-runner");
  });
});

describe("the schema", () => {
  it("accepts a clip_cut job", () => {
    raw.prepare("INSERT INTO jobs (id, type, nonce) VALUES ('j1', 'clip_cut', 'n')").run();
    expect(raw.prepare("SELECT type FROM jobs").get()).toEqual({ type: "clip_cut" });
  });
});
