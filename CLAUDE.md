# creator-studios — working rules

Operational gotchas (free AI limits, hostnames) are in [`docs/OPERATIONS.md`](docs/OPERATIONS.md).

Read `README.md` first (what this is, the studios, adding one, deploy). `RUNBOOK.md` is the
operational reference ("runbook creator-studios" opens it).

## Company brain

Read `~/Brains/spry.md` before any work (business facts, priorities, voice, settled decisions). New business facts go to the brain via Boss OS, not into this repo or memory. Repo how-tos stay in `docs/`.

## What this repo is

- **One codebase, deployed as separate studios.** Each studio is one registry entry,
  `studios/<slug>.json`: its own Worker, its own D1, its own R2 (full data isolation), its own
  owner, its own theme, its own `hostname` (a Workers Custom Domain on `spryexecutiveos.com`; the
  old workers.dev address 301s to it). The owner's email is NEVER committed: a deploy-time secret
  from `<secrets dir>/<slug>/OWNER_EMAIL` (validator `registry-no-emails`; README "Owner email").
  The host's former business name appears nowhere (validator `no-host-brand`).
  `wrangler.jsonc` is GENERATED from the registry
  (`npm run studio:gen`; validator `studios-generated`). Never hand-edit it.
- Copied from `seq23/sheila-creator-dashboard` (no history, see README). On the owner's word 23 Oct
  2026 ("One codebase") Sheila's and Mercedes' studios joined this registry (`studios/sheila.json`,
  `studios/mercedes.json`: their own Worker, D1, R2 and data); their old repos are disabled. All
  studios ship from here, and `parity.yml` (scripts/parity-check.mjs) proves after every deploy and
  daily that each one answers /healthz on the deployed commit.
- **Public repo** (free Actions minutes for video cutting). No secrets, no client data, no host
  identifiers in anything a client studio ships (validator `sample-clean`, `scripts/bundle-scan.mjs`).
- Two kinds of studio: **host-accounts** (Hadiyah: the services the host gave Sheila on the host's
  own accounts, plus studio email, OpenRouter, Firecrawl and Hunter on the host's personal accounts
  by owner decision 7 Oct 2026 (`worker/lib/hostKeys.ts`, validator `host-keys-host-only`); README
  "Hadiyah: whose account runs what") and **client**
  (Sample 2/3: none of the host's software, keys, data, emails or links; every service is the
  client's own, pasted on Setup). Porch & Party Studio (slug `sample1`) became host-accounts on the
  owner's word 22 Oct 2026 for studio email, AI writing and the job runner only: a host-accounts
  studio reads only the host keys its registry `hostKeys` names, and the exact list per studio is
  pinned in `scripts/validators/host-keys-host-only.mjs` (ALLOWED).

## Locked decisions you do not reopen

Real footage only (no AI video; one exception, owner's word 22 Oct 2026: a photo post's reel may get **realistic motion** from an open-source image-to-video model on a free Hugging Face Space, labelled “Made with AI”, with the slow zoom as the automatic fallback; jobs/photopack.py `realistic_clip`, Setup step `huggingface`) · two-door Dump · nothing posts without approval (one exception, owner's word 22 Oct 2026: **photo posts** auto-post with a heads-up email and a Skip, per studio `photoPosts`, shared/photoPosts.ts; a skipped post never goes out, guarded by tests/unit/photo-posts.test.ts; a second exception, owner's word 11 Dec 2026, "do it for me for clipping ... just make it go thru proper gates (multiple )": **campaign clips** post without an approve tap only while that studio's Clipping "Do it for me" is on (on by default, coordinator 11 Dec 2026, under the every-switch-defaults-ON lock; off only when the registry says `clipping.doItForMe: false` or she taps the switch on the Clipping tab; nothing runs while Clipping itself is off) and only after every gate passes in order (written rights, disclosure first, the critic, a model's buyer read, the studio's content rules); any gate that fails holds the clip with its reason, and every auto-post is recorded in `clip_auto` with a pull back (worker/lib/clipping.ts `autoPostCut`, guarded by tests/unit/clipping-post.test.ts); a day with auto-posts sends ONE sent-out email at 7 PM Central with signed, expiring Read / Pull back / Note links, a post day with no delivered email is a red named stop, and her notes feed the buyer read and the moment picker (worker/lib/sentDigest.ts, worker/routes/sentLinks.ts, guarded by tests/unit/sent-digest.test.ts)) · posts per channel per week capped by the studio's own Buffer plan, never by us (owner, 11 Dec 2026: "others should be able to do more than 10 if they pay for buffer"; shared/bufferPlan.ts reads Organization.limits.scheduledPosts and Channel.weeklyPostingLimit on the Buffer check; Buffer's free-plan 10 only while the plan cannot be read, logged; Settings pacing sits under it; the clips studio sets no pacing of its own, so only campaign rules and Buffer bound it)
posts per channel per week · Buffer free plan for posting · OpenRouter free models default ·
**nothing hidden, nothing switched off**: every Settings switch defaults ON and no switch ever
hides a screen, nav item or button · **nothing is held for an approval of the brief or profile**
(owner's word 13 Nov 2026, replacing "research brief approved before the first cut"): the studio
approves and locks its own first versions so nothing is held; both stay under the menu to read,
change or redo (worker/lib/setupWait.ts `selfSetup`, tests/unit/setup-wait.test.ts) · public business contacts only for deals, she sends every pitch herself ·
**every studio logs in with the email one-time code, never "open"** (validator
`login-never-open`) · **no staging**.

## Rules

- **Nothing waits on the owner.** A finding becomes an action with a measurement and an
  automatic fallback, never a question or a "waiting on the owner" stop. Only a secret or an
  account she alone holds may stop, and it stops as a NAMED stop (a health light + fix guide, or
  a line under "Named stops" in RUNBOOK) with the paste-ready command.
- **Clipping is in every studio, and its button is in every studio's main nav** (owner, 21 Dec 2026:
  "we can move the clipping studio and option in all of them too"). All seven studios have
  `clipping.on` and the `clipBusiness` upgrade; a new studio takes `doItForMe: false` (she approves
  every clip). The Clipping item sits in the phone's bottom bar (`TABS`) and the desktop sidebar of
  `app/components/Shell.tsx`, with no `needs`: it shows with Clipping off or no storage, and the page
  says what state it is in. Validator `clipping-everywhere`
  (tests/unit/clipping-everywhere.test.ts) fails a studio without them. Porch & Party (sample1) runs
  its own Clipping paused (`running: false`) with the `clipsLink` upgrade OFF and one small "Open your
  Clips studio" link; the `clipsLink` code stays.
- **Practice mode, never an error.** A service with no key runs on its stand-in, labelled on every
  screen (Shell banner) and on Setup. Keys are read from encrypted storage FIRST (Setup, AES-GCM
  in D1 with `SECRETS_KEY`), then Worker secrets (`worker/lib/practice.ts`). Guard:
  `tests/unit/practice.test.ts`.
- **The platform sender is the ONLY shared piece**: login codes go through the host's Resend
  (`PLATFORM_RESEND_API_KEY`, `PLATFORM_EMAIL_FROM`); every other email from a studio uses that
  studio's own Resend. Do not add a second shared piece.
- **Never call the vault or the macOS `security` command; Keychain prompts interrupt the owner.**
  Guard: `tests/unit/no-keychain.test.ts` fails on any file that does.
- **Secrets**: from an env var or a 0600 file in `~/.config/creator-studios/secrets/` (or
  `CS_SECRETS_DIR`), piped straight into `wrangler secret put` / `gh secret set` on stdin
  (`scripts/studio.mjs`, README "Secrets"). Never a value on a command line or on screen. Never rotate `SECRETS_KEY`
  on a live studio (it decrypts every pasted key).
- **Fakes first.** A vendor call goes behind `worker/services/<vendor>.ts` with a fake that
  returns the failure shapes too.
- **Never log content.** `log.*` in the Worker, `log()` in jobs (validator `no-content-in-logs`).
- **Every screen has a `?`** and every `fix_guide` slug is a guide in `help/guides/`.
- **Plain words. Phone first** for Dump and Review (44 px targets).
- **Design**: one theme per studio in `studios/themes.json`, served as `/studio-theme.css` over
  the token defaults in `app/styles/tokens.css` (the only file with raw colours). A studio's look is config, never a code fork.
- Tests: strengthen, never weaken. Guards are proven negatively (break, red, restore).

## Layout

```
studios/    the registry: <slug>.json per studio + themes.json (the one list)
app/        React + Vite (pages/ one file per screen, routed in App.tsx — the route ledger)
worker/     Hono Worker: routes/ (mounted in index.ts), domain/, services/ (real + fake per vendor),
            lib/practice.ts (stored keys first, practice mode), jobs/, crons/
shared/     constants.ts, types.ts, setup.ts (the Setup steps: one list for Worker and app)
migrations/ D1, numbered; never edit a migration that has run in a studio
jobs/       Python jobs for GitHub Actions (signed calls, safe log, storage only through the Worker)
help/       guides/*.md + index.json + screenshots/
scripts/    studio.mjs (gen / create / deploy / secrets / invite), validate.mjs + validators/,
            bundle-scan.mjs, lib/owner-identifiers.mjs
tests/      unit/ (vitest), e2e/ (Playwright, phone + desktop, local fakes)
```

Collision slots (fill a line, never restructure): `app/App.tsx` routes · `worker/index.ts`
app.route lines · `worker/jobs/registry.ts` · `scripts/validate.mjs` REGISTER ·
`help/index.json` · `migrations/00NN_*.sql` · `package.json` deps (union merge only).

## Deploy

- Merge gate: `check.yml` on every PR (typecheck, unit, validators, build, bundle scan; under 5 min).
- On green `main`: `deploy.yml` deploys **every studio in the registry** with
  `npm run deploy:all` (build once → each studio's D1 migrations → `wrangler deploy --env <slug>` →
  smoke). By hand: `npm run studio:deploy <slug>` or `npm run deploy:all`. **Never a bare
  `wrangler deploy`** (the top-level config is local dev with fakes and is never deployed).
- `e2e.yml`: the full browser suite, post-merge on a push to main that changes app code (paths
  filter; no nightly, owner 8 Nov 2026) + on dispatch, never a merge gate;
  `timeout-minutes` ~4x a normal run (a fault detector, not a budget).
- **Actions keys live only in the main-only `reviewed-main` environment**: every key-reading job
  declares it, and no workflow a pull request, comment, issue, branch push or workflow_run of a PR
  workflow can start reads a key (validator `keys-stay-on-main`; the PR self-tests are `selftest-*.yml`).
- Adding a studio: one registry entry + `npm run studio:create <slug>` (README "Add a studio").
