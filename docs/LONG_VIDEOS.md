# Long videos: how the cut handles a 45-minute, 4 GB upload

One sentence: **the cut listens to and looks at a small copy, and each clip's pictures come from the original,
one short window at a time**, so a long upload costs the small copy plus the clips, never a re-encode of the
whole file. The original is kept whole and uncut (validator `full-video-uncut`).

## The path (jobs/cut.py)

1. `normalize(..., proxy=True)`: a 1280-wide, mono 16 kHz copy for listening and looking (`PROXY_LONG`).
2. The cut chooses moments on the small copy.
3. `Cutter.window(s, e)`: for each moment, a short file of the original (1 s either side, `PAD`), made at the
   size every box and crop was worked out in (`render_size`). A strict-privacy blur is laid on the window
   itself (`PR.blur_video`), so a blur that fails never lets the unblurred window through.
4. Below `DISK_FLOOR` (1 GiB free) the windows already made are dropped and made again if needed;
   `ensure_disk` refuses before a copy that cannot fit. Both end as the named `DiskFull`.
5. One failed window loses that clip only (`Source.seg` points it at a file that is not there; the render
   fails alone and the rest go on).

## The upload choice (app/pages/Dump.tsx, shared/longVideo.ts)

A video of 10 minutes or more shows one plain line under the upload: on the "new" door it becomes short clips
and the whole original is kept, with one tap to "Post it whole on YouTube instead"; on the YouTube door it
stays long, with one tap back. The limits line says what posts how: 3 minutes or less and vertical posts
through Buffer; longer or landscape goes through the studio's own YouTube connection, or she uploads it after
approving it (Buffer only posts Shorts to YouTube); above 15 minutes YouTube asks an unverified channel to
verify first.

## The proof (selftest-longvideo.yml, jobs/selftest_longvideo.py)

Real footage from NASA (public domain): an 11-minute video on every weekly run and on every PR that touches the
cut; the 50-minute, 4 GB, 4096x2160 "Earth in 4K" run on a PR labelled `longvideo-big` or on dispatch.
Each run records timings, peak disk, the sync check of the first three clips against the original and side-by-side
sample frames. The check reads each clip's longest part (a clip often opens on a 1 s flash of its payoff, so
`parts[0]` is not where its story starts; reading it as the start called three good clips out of step on the
first run): the clip's SOUND must be found in the original at the time the part says (within 0.2 s), and its
PICTURE's motion rhythm must agree with that sound (a picture-in-picture layout is judged by its sound alone). The big file is fetched in 8
parts side by side, a quiet connection dropped and resumed, the whole fetch ended after 90 minutes with a plain
line (.github/scripts/fetch-footage.sh; one connection took over an hour for 4 GB). Frames in the step summary and artifacts. It reads no key and
posts nothing. The Tuesday 06:17 Central run (cron `17 6 * * 2`) feeds the **Clip cutting** light
(worker/lib/cuttingProof.ts): a failed run turns it red, a run that never reached the footage (the download
failed) stays unknown, never green and never red; a pass older than 15 days is unknown.

## The 19 Porch & Party failures "RuntimeError at common.py:480"

Not readable from here (live D1 is out of bounds), so this is from the code history. On 24 Oct 2026
(commit a7932ad) line 480 of jobs/common.py was `raise RuntimeError("worker unreachable")`, the end of
`Job._call`'s retry loop (four tries, 60 s each). A cut finishing by saving its whole result to the Worker
timed out all four times, so the job died with a bare RuntimeError that said nothing. The cut itself had
succeeded; only the callback had not arrived. ae6da33 (23 Oct) made that callback fast and safe to send
again (`CALLBACK_TIMEOUT_S` 180). The same failure is now the named class `WorkerUnreachable`, and a failed
job carries a plain reason to the studio (worker/jobs/cut.ts `plainFailure`: disk filled, storage did not
answer, the video could not be read, and so on) instead of a file name and line.

## How each break is covered

| Break | Test |
|---|---|
| Runner disk fills | jobs/tests/test_long_video.py `test_a_low_disk_drops_the_windows_already_made_and_goes_on`, `test_ensure_disk_refuses_before_a_copy_that_cannot_fit` |
| Killed job stuck "cutting" | tests/unit/reap-jobs.test.ts |
| Variable frame rate or rotated video out of step | `SmallCopyAndOriginalAgree` (real ffmpeg) |
| HDR washed out | `HdrIsToneMapped` (the real HLG clip runs where ffmpeg has zscale: CI) |
| No audio track | `test_a_video_with_no_sound_gets_a_silent_track` |
| One failed clip loses the rest | `test_one_failed_window_loses_one_clip_not_the_rest`, tests/unit/cut-result.test.ts |
| Storage down read as "deleted" | `test_storage_that_does_not_answer_is_a_named_failure_never_a_deleted_file` |
| Names or words in logs | `TheLogNamesNothing` |
