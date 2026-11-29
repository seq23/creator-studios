// Fixtures for scripts/validators/keys-stay-on-main.mjs (copied from boss-os --self-test @ d770cbf, plus the
// reviewer's 3 cases from seq23/boss-os #624 and this repo's own shapes). Each breach must be caught.
import { describe, expect, it } from "vitest";
import path from "node:path";
// @ts-expect-error: plain .mjs validator, no types
import keysStayOnMain, { check } from "../../scripts/validators/keys-stay-on-main.mjs";

const reusable = `on:\n  workflow_call:\njobs:\n  run:\n    runs-on: ubuntu-latest\n    environment: reviewed-main\n    steps:\n      - run: x\n        env:\n          K: \${{ secrets.JOB_SHARED_SECRET_SAMPLE1 }}\n`;
const caller = `on:\n  repository_dispatch:\n  workflow_dispatch:\njobs:\n  run:\n    uses: ./.github/workflows/cloud-job.yml\n    secrets: inherit\n`;
const deploy = `name: deploy\non:\n  push:\n    branches: [main]\n  workflow_dispatch:\njobs:\n  check:\n    uses: ./.github/workflows/ci.yml\n  deploy:\n    needs: check\n    runs-on: ubuntu-latest\n    environment: reviewed-main\n    steps:\n      - run: x\n        env:\n          T: \${{ secrets.CLOUDFLARE_API_TOKEN }}\n`;
const pr = `name: check\non:\n  pull_request:\n  workflow_call:\njobs:\n  test:\n    runs-on: ubuntu-latest\n    steps:\n      - name: Self-test (no secrets)\n        run: x\n        env:\n          GH_TOKEN: \${{ secrets.GITHUB_TOKEN }}\n`;
const job = `name: job-cut\non:\n  repository_dispatch:\n    types: [cut]\njobs:\n  run:\n    environment: reviewed-main\n    runs-on: ubuntu-latest\n    steps:\n      - run: x\n        env:\n          S: \${{ secrets[format('JOB_SHARED_SECRET_{0}', github.event.client_payload.studio)] || secrets.JOB_SHARED_SECRET }}\n`;
const onRun = (src: string) => `name: after\non:\n  workflow_run:\n    workflows: [${src}]\n    branches: [main]\n    types: [completed]\njobs:\n  go:\n    runs-on: ubuntu-latest\n    environment: reviewed-main\n    steps:\n      - run: x\n        env:\n          T: \${{ secrets.CLOUDFLARE_API_TOKEN }}\n`;
const nightly = `name: nightly\non:\n  schedule:\n    - cron: "0 9 * * *"\n  workflow_dispatch:\njobs:\n  n:\n    runs-on: ubuntu-latest\n    steps:\n      - run: x\n`;
const good = { "cloud-job.yml": reusable, "job-a.yml": caller, "deploy.yml": deploy, "ci.yml": pr, "job-cut.yml": job, "nightly.yml": nightly };
const keyPr = (read: string) => ({ ...good, "ci.yml": pr.replace("secrets.GITHUB_TOKEN", read) });

const cases: [string, Record<string, string>, boolean][] = [
  ["the repo as it should be", good, false],
  ["deploy job with no environment", { ...good, "deploy.yml": deploy.replace("    environment: reviewed-main\n", "") }, true],
  ["deploy job in production instead", { ...good, "deploy.yml": deploy.replace("environment: reviewed-main", "environment: production") }, true],
  ["environment chosen by an expression", { ...good, "deploy.yml": deploy.replace("environment: reviewed-main", "environment: ${{ inputs.env }}") }, true],
  ["environment object form is fine", { ...good, "deploy.yml": deploy.replace("environment: reviewed-main", "environment:\n      name: reviewed-main") }, false],
  ["a studio job loses its environment (bracket read)", { ...good, "job-cut.yml": job.replace("    environment: reviewed-main\n", "") }, true],
  ["reusable job loses its environment", { ...good, "cloud-job.yml": reusable.replace("    environment: reviewed-main\n", "") }, true],
  ["plain secrets read in a pull_request workflow", keyPr("secrets.CLOUDFLARE_API_TOKEN"), true],
  ["PR job reads a key even inside reviewed-main", { ...good, "ci.yml": pr.replace("secrets.GITHUB_TOKEN", "secrets.JOB_SHARED_SECRET").replace("    runs-on", "    environment: reviewed-main\n    runs-on") }, true],
  ["pull_request job added to a studio job workflow", { ...good, "job-cut.yml": job.replace("on:\n", "on:\n  pull_request:\n") }, true],
  ["pull_request_target job reads a key", { ...good, "ci.yml": pr.replace("pull_request:", "pull_request_target:").replace("secrets.GITHUB_TOKEN", "secrets.JOB_SHARED_SECRET") }, true],
  ["bracket read", keyPr("secrets['JOB_SHARED_SECRET']"), true],
  ["toJSON(secrets) dump", keyPr("toJSON(secrets)"), true],
  // reviewer note 1: GitHub expressions ignore case
  ["toJson(secrets) dump, other case", keyPr("toJson(secrets)"), true],
  ["SECRETS.X, upper case", keyPr("SECRETS.CLOUDFLARE_API_TOKEN"), true],
  ["Secrets.X, title case", keyPr("Secrets.CLOUDFLARE_API_TOKEN"), true],
  ["SECRETS.GITHUB_TOKEN is still the run's own token", keyPr("SECRETS.GITHUB_TOKEN"), false],
  // reviewer note 2: a workflow_run of a PR workflow runs main's code with main's keys
  ["workflow_run of a pull_request workflow reads a key", { ...good, "after.yml": onRun("check") }, true],
  ["workflow_run of a workflow_run of a PR workflow", { ...good, "after.yml": onRun("check"), "after2.yml": onRun("after").replace("name: after", "name: after2") }, true],
  ["workflow_run of a source not in the repo", { ...good, "after.yml": onRun("gone") }, true],
  ["workflow_run of a schedule-only workflow is fine", { ...good, "after.yml": onRun("nightly") }, false],
  // reviewer note 3: issue and discussion text is anyone's
  ["issues trigger reads a key", { ...good, "job-cut.yml": job.replace("on:\n", "on:\n  issues:\n") }, true],
  ["discussion trigger reads a key", { ...good, "job-cut.yml": job.replace("on:\n", "on:\n  discussion:\n") }, true],
  ["discussion_comment trigger reads a key", { ...good, "job-cut.yml": job.replace("on:\n", "on:\n  discussion_comment:\n") }, true],
  ["workflow-level env key on a PR workflow", { ...good, "ci.yml": pr.replace("jobs:\n", "env:\n  K: ${{ secrets.JOB_SHARED_SECRET }}\njobs:\n") }, true],
  ["PR workflow calls the keyed reusable", { ...good, "job-a.yml": caller.replace("  repository_dispatch:\n", "  pull_request:\n") }, true],
  ["branch push starts a keyed job", { ...good, "deploy.yml": deploy.replace("  push:\n    branches: [main]\n", "  push:\n") }, true],
  ["push to a second branch starts a keyed job", { ...good, "deploy.yml": deploy.replace("branches: [main]", "branches: [main, dev]") }, true],
  ["caller passes keys to a reusable not in the repo", { ...good, "job-a.yml": caller.replace("cloud-job.yml", "gone.yml") }, true],
  ["a step name saying 'secrets' is not a key read", { ...good, "ci.yml": pr.replace("Self-test (no secrets)", "Uses no secrets.X at all") }, false],
  ["RULE 0: no workflows", {}, true],
  ["RULE 0: no job reads a key", { "ci.yml": pr }, true],
];

describe("keys-stay-on-main fixtures", () => {
  for (const [name, files, breach] of cases) {
    it(`${name} → ${breach ? "breach" : "clean"}`, () => {
      const { problems } = check(files);
      if (breach) expect(problems.length, "expected a breach").toBeGreaterThan(0);
      else expect(problems).toEqual([]);
    });
  }
});

describe("keys-stay-on-main on this repo", () => {
  it("every key-reading job is in reviewed-main and none can be started by a PR", async () => {
    const r = await keysStayOnMain({ root: path.resolve(__dirname, "../..") });
    expect(r.problems).toEqual([]);
    expect(r.items).toBeGreaterThanOrEqual(16); // deploy, engine-render, golden-set, pnp-ledger, 12 job-*
  });
});
