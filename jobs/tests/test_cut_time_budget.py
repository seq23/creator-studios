"""A long upload gets the runner's time, and ends as a named TooLong when it still cannot fit.

20 Nov 2026 (job-cut run 44788613531): a 5.38 GB video downloaded in 3 minutes, then normalize's
ffmpeg hit a fixed 30-minute subprocess limit and the job died as a bare TimeoutExpired with
150 minutes of the runner's 180 unused. These pin: the limit scales with the video's length, it
never runs past the time the runner has left, and running out is TooLong (worded for her by
worker/jobs/cut.ts plainFailure), never a raw timeout.
"""
from __future__ import annotations

import re
import shutil
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

HERE = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(HERE))
import common  # noqa: E402
import cut as C  # noqa: E402

HAS_FFMPEG = shutil.which("ffmpeg") is not None and shutil.which("ffprobe") is not None
PREPARE_S = C.RUNNER_LIMIT_S - C.SETUP_S - C.AFTER_PREPARE_S


class NormalizeTimeout(unittest.TestCase):
    def test_short_video_keeps_the_old_thirty_minutes(self) -> None:
        self.assertEqual(C.normalize_timeout(60, PREPARE_S), 30 * 60)

    def test_the_20_nov_video_gets_more_than_thirty_minutes(self) -> None:
        # A 15-minute 4K video (about 5 GB): the old fixed limit stopped it at 30 minutes.
        got = C.normalize_timeout(15 * 60, PREPARE_S)
        self.assertGreater(got, 30 * 60)
        self.assertEqual(got, 300 + 6 * 15 * 60)

    def test_scales_with_length(self) -> None:
        self.assertLess(C.normalize_timeout(10 * 60, 10**6), C.normalize_timeout(20 * 60, 10**6))

    def test_never_past_the_time_left(self) -> None:
        self.assertEqual(C.normalize_timeout(60 * 60, 900.0), 900)
        self.assertEqual(C.normalize_timeout(60, 600.0), 600)

    def test_no_time_left_is_too_long_before_ffmpeg_starts(self) -> None:
        self.assertEqual(C.normalize_timeout(60, 60.0), 60)
        with self.assertRaises(C.TooLong):
            C.normalize_timeout(60, 59.9)
        with self.assertRaises(C.TooLong):
            C.normalize_timeout(60, -100.0)

    def test_empty_or_bad_length_gets_the_floor(self) -> None:
        self.assertEqual(C.normalize_timeout(0, PREPARE_S), 30 * 60)
        self.assertEqual(C.normalize_timeout(-5, PREPARE_S), 30 * 60)


class PrepareBudget(unittest.TestCase):
    def test_budget_is_what_the_runner_has_left(self) -> None:
        self.assertAlmostEqual(C.prepare_budget_s(C._T0), PREPARE_S, places=6)  # floats: _T0 is the machine's uptime
        self.assertAlmostEqual(C.prepare_budget_s(C._T0 + PREPARE_S), 0, places=6)
        self.assertLess(C.prepare_budget_s(C._T0 + PREPARE_S + 1), 0)

    def test_leaves_time_for_the_rest_of_the_job(self) -> None:
        self.assertGreater(PREPARE_S, 60 * 60)
        self.assertGreater(C.AFTER_PREPARE_S, 0)

    def test_runner_limit_matches_the_workflow(self) -> None:
        yml = (HERE.parent / ".github" / "workflows" / "job-cut.yml").read_text()
        m = re.search(r"^\s+timeout-minutes:\s*(\d+)", yml, re.M)
        self.assertIsNotNone(m, "job-cut.yml has no timeout-minutes")
        self.assertEqual(int(m.group(1)) * 60, C.RUNNER_LIMIT_S)


class TooLongIsNamed(unittest.TestCase):
    def test_never_swallowed_as_an_unreadable_upload(self) -> None:
        # cut_dump skips (NoUsableMoments, CalledProcessError) uploads as "unreadable"; TooLong must reach her.
        self.assertFalse(issubclass(C.TooLong, (C.NoUsableMoments, subprocess.CalledProcessError)))

    def test_normalize_passes_the_scaled_limit_and_turns_a_timeout_into_too_long(self) -> None:
        seen: dict[str, float] = {}

        def fake_ffmpeg(args, cwd=None, timeout=1800):
            seen["timeout"] = timeout
            Path(args[-1]).write_bytes(b"partial")
            raise subprocess.TimeoutExpired(["ffmpeg"], timeout)

        info = {"has_video": True, "has_audio": True, "duration": 15 * 60.0}
        with tempfile.TemporaryDirectory() as d, mock.patch.object(C, "probe", return_value=info), \
                mock.patch.object(C, "ffmpeg", side_effect=fake_ffmpeg), \
                mock.patch.object(C, "prepare_budget_s", return_value=float(PREPARE_S)):
            dst = Path(d) / "norm_0.mp4"
            caught: BaseException | None = None
            try:  # caught by hand: assertRaises drops the traceback that run() reads "where" from
                C.normalize(Path(d) / "raw_0", dst)
            except C.TooLong as e:
                caught = e
            self.assertIsNotNone(caught, "a timeout did not become TooLong")
            self.assertFalse(dst.exists(), "a half-written normalize is left behind")
        self.assertEqual(seen["timeout"], 300 + 6 * 15 * 60)
        why = common.failure_fields(caught)
        self.assertEqual(why["error"], "TooLong")
        self.assertTrue(why["where"].startswith("cut.py:"), why["where"])

    @unittest.skipUnless(HAS_FFMPEG, "ffmpeg not installed")
    def test_real_ffmpeg_out_of_time_is_too_long(self) -> None:
        with tempfile.TemporaryDirectory() as d:
            src, dst = Path(d) / "raw_0", Path(d) / "norm_0.mp4"
            subprocess.run(["ffmpeg", "-loglevel", "error", "-nostdin", "-y", "-f", "lavfi", "-i", "testsrc2=s=1280x720:r=30:d=20",
                            "-f", "lavfi", "-i", "sine=d=20", "-c:v", "libx264", "-preset", "ultrafast", "-c:a", "aac", "-f", "mp4", str(src)],
                           check=True, timeout=120)
            with mock.patch.object(C, "normalize_timeout", return_value=0.01), self.assertRaises(C.TooLong):
                C.normalize(src, dst)
            self.assertFalse(dst.exists())
            # With the real budget the same video is prepared.
            out = C.normalize(src, dst)
            self.assertGreater(out["duration"], 19)


if __name__ == "__main__":
    unittest.main()
