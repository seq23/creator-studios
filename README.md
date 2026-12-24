# Creator Studios

One codebase, deployed as **separate creator studios**. Each studio is a full creator dashboard:
she dumps footage, it cuts vertical clips, she approves them, they post through Buffer to TikTok,
Instagram and YouTube on a researched schedule, and Deals finds brands and drafts pitches she sends
herself. Nothing posts unless she approves it.

Copied from `sheila-creator-dashboard` at `9b3841492a0dbf85b62ea959b9b6a5660d9b1ecb` (code only, no
git history). That repo and its deployments are never changed from here.

## The studios

Each studio has its **own Worker, its own D1 and its own R2** (full data isolation), configured by one
entry in the registry, `studios/<slug>.json`. `wrangler.jsonc` is generated from the registry.

| Studio | Slug | URL | Kind | Owner login |
| --- | --- | --- | --- | --- |
| Hadiyah Studio | `hadiyah` | https://hadiyah-studio.spryexecutiveos.com | host-accounts | deploy-time `OWNER_EMAIL` (see "Owner email") |
| Porch & Party Studio (was Sample 1) | `sample1` | https://pnpstudio.spryexecutiveos.com (old sample1-studio address 301s here) | client | deploy-time `OWNER_EMAIL` (see "Owner email") |
| Ashly Studio (was Sample 2) | `ashly` | https://ashly-studio.spryexecutiveos.com (old sample2-studio address 301s here) | host-accounts (like Hadiyah, owner decision 2 Nov 2026) | deploy-time `OWNER_EMAIL` + a first-login link |
| Sample 3 Studio | `sample3` | https://sample3-studio.spryexecutiveos.com | client | claimed with its first-login link |
| Clips Studio (the host's own clipping studio) | `clips` | https://clips-studio.spryexecutiveos.com (once `npm run studio:create clips` has run) | host-accounts (AI writing, studio email, job runner) | deploy-time `OWNER_EMAIL` (see "Owner email") |

**Domains.** Each studio answers on its own `hostname` (a field in its registry entry), attached to
its Worker as a **Workers Custom Domain** on the host's Cloudflare zone `spryexecutiveos.com`
(generated `routes: [{ pattern, custom_domain: true }]`; Cloudflare makes the DNS record and the
certificate). `PUBLIC_BASE_URL` (links in emails, the session cookie's host, every OAuth redirect URI)
is `https://<hostname>`, derived, never typed. The old `https://<worker>.seq-taylor.workers.dev`
addresses stay on and **301 to the hostname** for every page (`worker/lib/canonical-host.ts`; one
address means one login cookie and one OAuth redirect URI); `/api/*` on the old address is still
answered, never redirected, so a job dispatched before a move still calls back. `studio:deploy`'s
smoke proves the 301. Nothing else on the zone is touched (the apex site and the
`mail.spryexecutiveos.com` email records belong to other things).

- **Hadiyah Studio** has exactly Sheila Studio's features, on exactly Sheila's split of accounts
  (next section), with her own theme ("hadiyah" in `studios/themes.json`: malachite green and
  saffron on bone, Young Serif headings and wordmark, Hanken Grotesk text).
  **Owner email:** never in this public repo; see "Owner email" below.
- **Sample 1/2/3** carry **none of the host's software**: no host API keys, data, emails or links.
  Every service is the client's own, pasted on **Setup** (below). Samples 2 and 3 wear the neutral
  "slate" theme. **Sample 1 is Porch & Party Studio** (renamed in place 22 Oct 2026, owner's word):
  theme `porchandparty` matched to porchandparty901.com, its owner set from
  `<secrets dir>/sample1/OWNER_EMAIL`, practice mode until she connects her own accounts on Setup.

**Ashly Studio** (slug `ashly`, 2 Nov 2026) took over Sample 2's Worker, D1 and R2 (their sample2 names
kept, so nothing is orphaned) and runs exactly Hadiyah's split: the host's OpenRouter, Resend, Firecrawl,
Hunter and job runner, everything else her own on Setup. Free: a favour, no revenue.

## Hadiyah: whose account runs what

Set up like Sheila Studio: **only** the services where the host gave Sheila the HOST's own
account are the host's here, plus the four the owner moved to the host's personal accounts on
7 Oct 2026 (studio email, OpenRouter, Firecrawl, Hunter: Worker secrets read by
`worker/lib/hostKeys.ts` on a host-accounts studio only; a client studio never reads them, validator
`host-keys-host-only`). Setup shows those four as "Provided by your studio host". Everything Sheila connected or holds in her own name is Hadiyah's own,
through the same Setup screen the samples use (stored encrypted, practice mode until connected).
Evidence was read from the Sheila repo's docs, the secret NAMES bound on the `sheilastudio` Worker
(`wrangler secret list`, names only) and the services connected in Sheila's app (her D1
`connections` table, service and status only).

| Service | Hadiyah | Evidence from Sheila Studio |
| --- | --- | --- |
| Hosting: Worker, D1 | Host's Cloudflare account | `sheilastudio` runs on the host's account; studio brief: hosted on the owner's Cloudflare |
| Files | **Her own storage (owner, 21 Nov 2026: "i dont want her stuff stored there")**: registry `hostStorageGb: 0`, so until she adds her own bucket on Settings → Storage → Use your own storage, every upload and new file is refused with a pointer there and nothing is written to the host (`HostReadOnly`, worker/services/s3files.ts). The old bucket `creator-studios-hadiyah-files` on the host's second Cloudflare account (`r2.s3`, keys from the 0600 files `<secrets dir>/hadiyah/FILES_S3_*`) is only read, and the host empties it by hand. | Moved 20 Nov 2026 to the second account; host storage ended 21 Nov 2026 |
| Job runner: GitHub Actions + `GITHUB_DISPATCH_TOKEN` | Host's | Worker secret on `sheilastudio`; Sheila RUNBOOK: "GITHUB_DISPATCH_TOKEN … is Sequoia's own GitHub token"; jobs run in the host's repo |
| YouTube numbers key `YOUTUBE_API_KEY` | Host's (Sheila's key, same key; secret file `YOUTUBE_API_KEY`) | Worker secret on `sheilastudio`; Sheila `docs/YOUTUBE.md`: the Google project is "registered under the owner's account … the owner chose to keep it there" |
| Google sign-in app `GOOGLE_CLIENT_ID` / `GOOGLE_CLIENT_SECRET` | Host's Google project, a web client of Hadiyah's own Worker | Worker secrets on `sheilastudio`; Sheila RUNBOOK: each Worker has its own web client in the owner's project. Not yet created for Hadiyah: a NAMED STOP (RUNBOOK) |
| Login codes | Platform sender (host's Resend) | Studio brief §4 (the one shared piece) |
| Studio email (alerts, recaps) `RESEND_API_KEY` + `STUDIO_EMAIL_FROM` | **Host's (owner decision 7 Oct 2026)**: the host's personal Resend, sending-only key restricted to `mail.spryexecutiveos.com`, from the studio sender `Hadiyah Studio` on `mail.spryexecutiveos.com` (the address lives in the 0600 file, not here), replies to the host developer; a key she saves on Setup → Email replaces it | Owner decision 7 Oct 2026 (supersedes Sheila's split: there it was Sheila's own Resend) |
| Buffer (posting) | **Hadiyah's own** | Connected in Sheila's app (`connections.buffer` ok); Sheila BUILD_PLAN 4b: "She connects everything herself"; named by the host |
| OpenRouter (AI writing) `OPENROUTER_API_KEY` | **Host's (owner decision 7 Oct 2026)**: the host's personal OpenRouter, key `creator-studios-hadiyah` with a $10 credit limit; a key she saves on Setup replaces it | Owner decision 7 Oct 2026. Jobs get it in their signed spec (`getConnectionSecret` falls back to it on a host-accounts studio only) |
| Firecrawl (web research) `FIRECRAWL_API_KEY` | **Host's (owner decision 7 Oct 2026)**: the host's personal Firecrawl; a key she saves on Setup replaces it | Owner decision 7 Oct 2026 |
| Hunter (brand contacts) `HUNTER_API_KEY` | **Host's (owner decision 7 Oct 2026)**: the host's personal Hunter; a key she saves on Setup replaces it | Owner decision 7 Oct 2026 |
| YouTube channel (Connect YouTube, full videos) | **Hadiyah's own** | Sheila signs in with her own Google account in the app; named by the host |
| ElevenLabs, connected editors | **Hadiyah's own** | Pasted in Sheila's app (Settings → Connect accounts) |
| Instagram sign-in app (`META_APP_*`) | Not set (as Sheila); Setup if she wants it | No `META_APP_*` secret on `sheilastudio` |

## Storage: every studio connects its own (owner, 21 Dec 2026)

Owner, 21 Dec 2026: "all studios should have to connect their own storage too. i dont want them on my
storage cloudflare anymore". One exception: **Porch & Party Studio** (`sample1`), the owner's own
business, has `hostStorageGb: 1` (the owner's yes, 24 Dec 2026); its new files go to the host until it connects storage of its own, and
the normal clear-out is unchanged. Every other registry entry has `hostStorageGb: 0`, so none of them writes
a new file to the host's storage. Until the owner connects hers (**Settings → Storage**, free Backblaze B2, no
card; numbered steps on the screen and in `help/guides/own-storage.md`), anything that would make a file
is refused or held with one plain line pointing there: uploads, clips and cuts, voice overs (including the
premium voice, before any paid call), photo posts, thumbnails, media kit, briefs and brand documents
(`OwnStorageNeeded` → 409 `own-storage`; job dispatch in `worker/services/github.ts` `FILE_JOBS`; the
holds in `worker/lib/storage.ts` `storageHold`). Home shows one calm "Connect your storage" step until
done. Files already on the host stay readable (own, then host, then older buckets), the normal clear-out
is no faster, and nothing is deleted when storage is connected or disconnected. **Move my files**
(`worker/lib/moveFiles.ts`, table `file_moves`, routes `/api/archive/storage/move*`) copies each old file
to hers in steps, reads every part back and compares its SHA-256 before it counts as moved, and never
deletes the old copy (that is a separate, later decision). The text below is the older shared-share design,
which still applies to any studio given a share above 0.

## Storage: the host's shared share, or the creator's own

Owner, 21 Nov 2026: "keep my storage way below free max" and "it needs to rotate out often". Each
registry entry has `hostStorageGb` (var `HOST_STORAGE_GB`): its share of the host's R2, at most 1.5 GB,
all studios together under 4 GB (`tests/unit/host-storage.test.ts`); 0 = none (Hadiyah). On the host's
storage, originals clear 7 days after their clips are made or 14 days after upload, whichever comes
first (one heads-up email 3 days before when the studio has email), and an upload past the share is
refused with a pointer to **Settings → Storage → Use your own storage**. There a creator pastes her
own S3-compatible bucket (Cloudflare R2, free to 10 GB; account id or S3 address, bucket, access key,
secret). **Test connection** writes, reads and deletes a probe; **Save** checks again and stores it
encrypted in the Setup key store (connection `storage`). `hydrate()` then sends every new file there
(`StudioFiles`: writes to hers, reads and deletes still reach what is left on the host's; in her bucket
only `raw/` and `clips/` are ever counted or deleted; a bucket she switched from or removed stays
readable and is never written or cleared), and her originals follow the 30-day, two-email, Keep rule.
The share holds: the size declared at upload start is signed (a ticket every part and the finish carry),
parts are held to that size and to the part size, a file that comes out bigger is deleted, and job
outputs count at once (a job may not start writing once the share is full). A dump kept before the
shared rule clears only after its 3-day email has stood; with no studio email it stays (Storage light).
Settings we cannot read are "unknown": nothing is marked gone. Jobs still reach storage only through the Worker.
Code: `worker/domain/tidy.ts` (HOST_STORAGE), `worker/lib/storage.ts`, `worker/lib/retention.ts`,
`worker/services/s3files.ts`, `app/components/StorageSection.tsx`; guide `help/guides/own-storage.md`.

## Platform sender (the only shared piece)

A new studio has no email service, yet its owner must get her login code. So **login codes, and only
login codes**, go through the PLATFORM sender: the host's own Resend account, sending from
**`Studio sign-in <login@mail.spryexecutiveos.com>`** (domain `mail.spryexecutiveos.com`, verified in
that Resend account; the name is neutral because every studio, client or not, sends through it;
`PLATFORM_FROM` in `scripts/studio.mjs`, the one place it is written). Worker secrets
`PLATFORM_RESEND_API_KEY` + `PLATFORM_EMAIL_FROM` on every studio (`worker/services/email.ts`
`senderFor`). Every other email a studio sends uses **that studio's own Resend** (Setup → Email);
until it has one, those emails are listed on its health board, never sent (practice mode). Nothing
else is shared between studios. Guard: `tests/unit/login.test.ts`.

To change the sender (a new key in the 0600 file `PLATFORM_RESEND_API_KEY`, or a new address in
`PLATFORM_FROM`): `node scripts/studio.mjs secrets --all --refresh --only=PLATFORM_RESEND_API_KEY,PLATFORM_EMAIL_FROM` re-puts both on every studio
(without `--only`, every secret with a source on this machine; generated ones such as `SECRETS_KEY`
are never rotated, and one with no source here is kept as the Worker has it).

## Owner email

The owner's login email is **never committed** (this repo is public): it is a deploy-time Worker
secret `OWNER_EMAIL`, set by `npm run studio:secrets <slug>` from the 0600 file
`~/.config/creator-studios/secrets/<slug>/OWNER_EMAIL` (or the env var `OWNER_EMAIL_<SLUG>`). A
host-run studio (Hadiyah) needs it: without the file, `studio:secrets`/`studio:create` stop, naming
the file. A client studio normally has none: its owner claims it with the first-login link (the
claimed address, in its D1, wins over `OWNER_EMAIL`). To change an owner email: write the file, then
`node scripts/studio.mjs secrets <slug> --refresh`; deleting a client's file and refreshing removes
the secret. Guard: validator `registry-no-emails` fails on any email address in `studios/*.json`
other than the placeholder `owner@studio.example` (used only by local dev), and on an `ownerEmail`
field; `tests/unit/studios.test.ts` proves it negatively. Validator `no-personal-emails` fails on a
real person's email address anywhere in the tracked files (only reserved example domains and a short
list of sender/placeholder addresses pass) and, on this machine, on the value of any local
`*EMAIL` secret file (`DEVELOPER_EMAIL`, `<slug>/OWNER_EMAIL`).

## Login

Every studio: email one-time code (6 digits, 10 minutes), never "open" (validator
`login-never-open`). A sample studio has no owner until its **first-login link** is used:
`npm run studio:invite <slug>` mints one (single use, 14 days; only its SHA-256 is stored), and the
address typed there becomes the owner login.

**Developer login.** Every studio (claimed or not) also lets the host developer in with the same
email code, full access: the Worker secret `DEVELOPER_EMAIL`, set by `npm run studio:secrets <slug>`
from the shared 0600 file `~/.config/creator-studios/secrets/DEVELOPER_EMAIL` (a per-studio
`<slug>/DEVELOPER_EMAIL` overrides it; env `DEVELOPER_EMAIL_<SLUG>` or `DEVELOPER_EMAIL` also work),
never committed. It never claims a studio or changes its owner: on an unclaimed sample she logs in
and the first-login link stays valid for the owner (typed into the link itself, it only sends her a
code). Any other address gets the same answer as before and no code. Changed address: rewrite the
file, then `node scripts/studio.mjs secrets --all --refresh --only=DEVELOPER_EMAIL`. Guards:
`tests/unit/login.test.ts`, `tests/unit/studios.test.ts`.

## Setup and practice mode

Each studio has a **Setup** screen: one card per service (Email, Posting, AI writing, Web research,
Brand contacts, YouTube numbers, Google sign-in, Instagram sign-in, Clip cutting, Premium voice) with
where to get the key, **Test key** (one live read-only request, nothing saved) and **Save** (checked
again, then stored AES-GCM encrypted in D1 with the studio's `SECRETS_KEY`). At runtime a key is read
from encrypted storage FIRST, then from Worker secrets (`worker/lib/practice.ts`). A service with no
key runs in **practice mode**: labelled on every screen and on Setup, never an error (posting waits
safely on the Calendar, AI writes starter drafts, the practice cutter makes sample clips, emails are
listed not sent, sign-ins are practice connections, YouTube numbers wait with a named light).

## Add a studio

```bash
# 1. one registry entry (copy studios/sample1.json; kind "client" for a client)
cp studios/sample1.json studios/<slug>.json   # edit slug, worker, hostname, appName, theme; drop d1.id
# 2. one command: creates its D1 + R2, migrates, deploys (attaching its hostname), sets its
#    secrets, smokes it, and prints its URL and (for a client) its first-login link
npm run studio:create <slug>
```

A host-run studio also needs its owner email file first (see "Owner email").

### A studio's clip rules (`studioRules`)

Each registry entry carries `studioRules` (shared/studioRules.ts, var `STUDIO_RULES`): the call to
action (`cta_phrases` + one `cta_link`), when a caption says "Made with AI" (`ai_note`: `all` or
`ai_images`, a photo with no camera EXIF), how many distinct clips a dump gives (`clip_target`), the
review bar (`bar`, 0..100), local words (`place_words`), `prices`, and the end-card logo. They are
the defaults; the owner changes them in Settings → Your clips. They reach every cut as
`spec.studio_rules`, with the monthly niche research as `spec.niche_playbook`
(jobs/niche_research.py, $0) and `exif_camera` on each file. At posting, the caption's link becomes
a per-platform tracking link (utm_source = the platform, utm_medium=social, utm_campaign = the
studio slug, utm_content = the clip tag, e.g. clip-1022-5b). Guard: tests/unit/studio-rules.test.ts.

## Clipping

**What it does.** A studio with Clipping on (registry `clipping.on`) finds paid clipping campaigns
whose terms grant clip and repost rights in writing (the daily lane and Refresh, `jobs/clip_discover.py`),
ranks them by expected dollars a day, and on **Clip it** cuts the campaign's long video into 9:16
captioned clips (`jobs/clipping.py`: yt-dlp, whisper sentences, a free model's moments, face framing,
karaoke captions, the critic). Clips live on the Clipping tab, never in normal Review. One master
switch at the top of Clipping (`running`): while it is off nothing is found, cut or posted. The
host's own studio is `clips` (`studios/clips.json`): Clipping on, not running, until she taps it on.

**Do it for me** (on by default; off when the registry says `clipping.doItForMe: false` or she taps it
off): each new clip posts without an approve tap only after every gate passes, in this order
(`worker/lib/clipping.ts` `autoGates`):

1. **Rights**: Clipping is running, the campaign has its written rights record (its own rights
   sentence with the https link, or her own-content statement) and it is still open.
2. **Disclosure first**: the caption starts with the campaign's disclosure (`#ad` by default).
3. **The critic**: the finished clip passed the quality check (one the critic held stays held).
4. **The buyer read**: a model reads the campaign's rules as the paying brand would; only a clear
   yes passes. A model that is down or unsure holds the clip.
5. **The legal line**: the studio's content rules (never-list, addresses, prices).

A clip that fails any gate is held with its stop and reason; every outcome is recorded in
`clip_auto`. Posting goes through Buffer, capped by the studio's own Buffer plan.

**How to pull back**: tap **Pull back** on the clip in Clipping (every post not yet out comes off the
calendar and out of Buffer; a post already out is named, delete it on the platform). To stop all of
it: tap Do it for me off (new clips wait for her approve tap) or the master switch off (nothing posts;
at the next hourly Buffer run any campaign clip still planned comes off the calendar with its reason).

**Lights and their fixes**: Clipping discovery, Clipping cuts and Clipping posts, each with a fix
guide (`shared/clipping.ts` `CLIPPING_FIX`; RUNBOOK "Clipping").

**A TEST campaign**: `selftest-clipping.yml` job `run` (on a pull request that touches the clipping
code, or `gh workflow run selftest-clipping.yml --ref <branch>`) runs one marked TEST campaign end to
end on a local Worker with fakes (RUNBOOK "Clipping").

## Rename a studio (a sample taken by a client)

One registry change, one command. Edit `hostname` (and `appName`, `theme`, `ownerName` as wanted) in
`studios/<slug>.json`, then `npm run studio:deploy <slug>` (or merge it: green main deploys every
studio). The new hostname is attached on deploy and `PUBLIC_BASE_URL` follows it. To keep old links
working, move the old hostname into `previousHostnames` (a list): it stays attached and every page
on it 301s to the new hostname, the API never (var `PREVIOUS_HOSTNAMES`, `worker/lib/canonical-host.ts`;
the deploy smoke proves it; validator `studios-generated` keeps every hostname, current or previous,
to one studio). Without that, the old hostname, if Cloudflare still lists it (Workers → the Worker →
Settings → Domains), is removed there;
the studio's own Google/Meta sign-in clients need the new redirect URIs
`https://<hostname>/api/oauth/google/callback` and `/api/oauth/meta/callback` (Setup shows them).
The slug, Worker, D1 and R2 names never change (renaming them would orphan the data).

## Deploy

- Every PR: `check.yml` (typecheck, unit, validators, build, bundle scan; under 5 min).
- Green `main`: `deploy.yml` deploys **every studio** with `npm run deploy:all`.
- By hand: `npm run studio:deploy <slug>` or `npm run deploy:all` (build once → each studio's D1
  migrations → `wrangler deploy --env <slug>` → smoke). **Never a bare `wrangler deploy`.**
- No staging. The full browser suite (`e2e.yml`) runs post-merge when app code changes, and on dispatch.

## Secrets

Never in the repo. `npm run studio:secrets <slug>` sets what a studio is missing, values piped
straight into `wrangler secret put` on stdin, never printed and never from the macOS Keychain.
A value comes from an environment variable of the same name, else a 0600 file
`~/.config/creator-studios/secrets/<NAME>` (directory overridable with `CS_SECRETS_DIR`); a missing
one is a NAMED STOP naming the file to create. Generated secrets are made with crypto randomness and
kept in 0600 files `<secrets dir>/<slug>/<NAME>`. Files: `PLATFORM_RESEND_API_KEY` (all),
`<slug>/OWNER_EMAIL` (host-run studios; optional for a client), and for
Hadiyah `YOUTUBE_API_KEY`, `HADIYAH_GOOGLE_CLIENT_ID`, `HADIYAH_GOOGLE_CLIENT_SECRET` (optional) and
`hadiyah/OPENROUTER_API_KEY`, `hadiyah/RESEND_API_KEY`, `hadiyah/STUDIO_EMAIL_FROM`,
`hadiyah/FIRECRAWL_API_KEY`, `hadiyah/HUNTER_API_KEY` (the host's personal keys; `secretPlan`
refuses them for a client studio). Per studio: `SESSION_SECRET`, `SECRETS_KEY`, `JOB_SHARED_SECRET`
(generated), `PLATFORM_RESEND_API_KEY` + `PLATFORM_EMAIL_FROM` (platform sender), `OWNER_EMAIL`, and for
host-accounts studios the `hostSecrets` in the entry. GitHub: `CLOUDFLARE_API_TOKEN`,
`CLOUDFLARE_ACCOUNT_ID` (deploy), `JOB_SHARED_SECRET_<SLUG>` (host-run job runner).

## Guards

| Guard | Where | Negative proof |
| --- | --- | --- |
| (a) a client studio carries no host identifier (emails, names, the host's former business name, Sheila, the host's channel/account ids, host keys as secrets) | validator `sample-clean`, `scripts/bundle-scan.mjs` (built client + Worker bundle), live secret check in `studio:deploy` | `tests/unit/studios.test.ts` |
| (b) studio A's D1/R2 are never studio B's | validator `studio-isolation` | `tests/unit/studios.test.ts` |
| (c) login is never "open" | validator `login-never-open` | `tests/unit/login.test.ts` |
| (d) every feature without a key shows practice mode | `tests/unit/practice.test.ts` (an empty real studio through the real Worker: no 5xx, no vendor call) | `tests/unit/practice.test.ts` |
| the host's personal OpenRouter / Resend / Firecrawl / Hunter reach host-accounts studios only | `worker/lib/hostKeys.ts` (hydrate strips them on a client), `secretPlan` refusal, validator `host-keys-host-only` | `tests/unit/host-keys.test.ts` |
| no owner email committed in the registry | validator `registry-no-emails` | `tests/unit/studios.test.ts` |
| the host's former business name nowhere in the repo (every tracked file) | validator `no-host-brand` | `tests/unit/studios.test.ts` |
| an old workers.dev page, or a renamed studio's previous hostname, 301s to the studio's hostname; the API is never redirected | `worker/lib/canonical-host.ts`, smoke in `studio:deploy` | `tests/unit/canonical-host.test.ts` |

## Run it locally

```bash
npm ci
cp .dev.vars.example .dev.vars
npm run db:migrate:local
npm run build && npm run dev        # http://localhost:8787, fakes on, the code shows on the login screen
npm run check                       # the merge gate
npm run e2e                         # Playwright, phone + desktop, fake services
```

## Public-repo rules

Logs carry step names, counts and pass/fail only (`worker/lib/log.ts`, `jobs/common.py`). A studio's
data lives only in its own D1 and R2. Keys live only in Worker secrets, GitHub secrets and each
studio's encrypted D1. Jobs start only from a studio's Worker with a signed payload and reach storage
only through that Worker.
