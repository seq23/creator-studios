"""Long-form YouTube editing (jobs/longedit.py, Creator Studio rebuild phase 4): the plan (long
pauses shortened, retakes and filler lines cut, a short teaser), the thumbnail scoring, and a real
render with ffmpeg on synthetic TEST footage that keeps the same size and shape (never cropped or
made 9:16) and drops only what the plan drops. Storage is stubbed.
Run: python3 -m unittest discover -s jobs/tests
"""
from __future__ import annotations

import os
import shutil
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import longedit as LE  # noqa: E402

FFMPEG = shutil.which("ffmpeg")


def seg(s: float, e: float, text: str) -> dict:
    return {"start": s, "end": e, "text": text}


class Retakes(unittest.TestCase):
    def test_a_line_said_again_is_a_retake(self) -> None:
        self.assertTrue(LE.is_retake("So the first thing you want to do is", "So the first thing you want to do is grab the tape"))
        self.assertTrue(LE.is_retake("Um so the first thing", "so the first thing you do"))

    def test_lines_that_only_start_alike_are_not(self) -> None:
        self.assertFalse(LE.is_retake("So yeah", "So yeah that's it"))
        self.assertFalse(LE.is_retake("I love this part of the setup", "I hate when the wind comes up"))
        self.assertFalse(LE.is_retake("", "anything at all here"))

    def test_filler_only(self) -> None:
        self.assertTrue(LE.filler_only("Um, uh..."))
        self.assertFalse(LE.filler_only("Um, here we go"))
        self.assertFalse(LE.filler_only(""))


class Silences(unittest.TestCase):
    def test_parses_ffmpeg_lines_and_an_open_silence(self) -> None:
        log = "[silencedetect @ 0x1] silence_start: 3.5\n[silencedetect @ 0x1] silence_end: 6.25 | silence_duration: 2.75\nnoise\n[silencedetect @ 0x1] silence_start: 58\n"
        self.assertEqual(LE.parse_silences(log, 60.0), [(3.5, 6.25), (58.0, 60.0)])

    def test_negative_start_is_clamped(self) -> None:
        self.assertEqual(LE.parse_silences("silence_start: -0.02\nsilence_end: 1.5", 10.0), [(0.0, 1.5)])


class Plan(unittest.TestCase):
    def lines(self, n: int, gap: float = 0.3, length: float = 4.0) -> list[dict]:
        out, t = [], 0.0
        for i in range(n):
            out.append(seg(t, t + length, f"Line number {i} about the setup today"))
            t += length + gap
        return out

    def test_long_pauses_are_shortened_not_removed(self) -> None:
        silences = [(10.0, 15.0), (30.0, 36.0)]
        plan = LE.plan_keeps(self.lines(20), silences, 90.0)
        assert plan is not None
        self.assertEqual(plan["reasons"]["silence"], 2)
        self.assertAlmostEqual(plan["removed_s"], (5 - 0.6) + (6 - 0.6), places=2)
        # half a pause stays on each side of each cut
        self.assertIn([0.0, 10.3], plan["keeps"])

    def test_a_retake_keeps_the_later_take(self) -> None:
        segs = [seg(0, 4, "Welcome back to the channel everybody"), seg(5, 8, "So the first thing you want to do"), seg(8.5, 14, "So the first thing you want to do is grab the tape"), seg(15, 60, "and then we keep going with the rest of it")]
        plan = LE.plan_keeps(segs, [(60.0, 70.0)], 70.0)
        assert plan is not None
        self.assertEqual(plan["reasons"]["retake"], 1)
        kept_starts = [k[0] for k in plan["keeps"]]
        # the false start at 5 s is gone; the take at 8.5 s plays
        self.assertFalse(any(k[0] <= 6.0 < k[1] for k in plan["keeps"]))
        self.assertTrue(any(k[0] <= 9.0 < k[1] for k in plan["keeps"]))
        self.assertEqual(kept_starts[0], 0.0)

    def test_filler_lines_go(self) -> None:
        segs = [seg(0, 10, "Here is how the whole day went for us"), seg(10.2, 11.0, "um"), seg(11.2, 12.0, "uh"), seg(12.1, 30, "So we started with the tables")]
        plan = LE.plan_keeps(segs, [(30.0, 40.0)], 40.0)
        assert plan is not None
        self.assertEqual(plan["reasons"]["filler"], 2)

    def test_too_little_to_cut_stays_whole(self) -> None:
        self.assertIsNone(LE.plan_keeps(self.lines(10), [(5.0, 6.0)], 45.0))

    def test_cutting_more_than_half_stays_whole(self) -> None:
        self.assertIsNone(LE.plan_keeps([seg(0, 5, "Hello there this is it")], [(5.0, 60.0)], 60.0))

    def test_no_length_no_plan(self) -> None:
        self.assertIsNone(LE.plan_keeps([], [], 0))


class Hook(unittest.TestCase):
    def test_a_teaser_from_the_middle_on_a_long_video(self) -> None:
        segs = [seg(i * 10, i * 10 + 8, "and we kept going with it") for i in range(30)]
        segs[15] = seg(150, 157, "Wait, this is the biggest mistake everyone makes!")
        hook = LE.pick_hook(segs, [(0.0, 300.0)], 300.0)
        self.assertIsNotNone(hook)
        assert hook is not None
        self.assertAlmostEqual(hook[0], 150.0)
        self.assertLessEqual(hook[1] - hook[0], LE.HOOK_MAX_S + 0.2)

    def test_no_teaser_on_a_short_video(self) -> None:
        self.assertIsNone(LE.pick_hook([seg(60, 66, "Wait, the biggest mistake!")], [(0.0, 120.0)], 120.0))

    def test_no_teaser_from_a_stretch_that_was_cut(self) -> None:
        segs = [seg(150, 157, "Wait, this is the biggest mistake everyone makes!")]
        self.assertIsNone(LE.pick_hook(segs, [(0.0, 140.0), (160.0, 300.0)], 300.0))


class Thumbs(unittest.TestCase):
    def test_a_clear_face_beats_a_blurry_empty_frame(self) -> None:
        self.assertGreater(LE.thumb_score(200, 125, 0.1), LE.thumb_score(10, 125, 0.0))
        self.assertGreater(LE.thumb_score(100, 125, 0.1), LE.thumb_score(100, 125, 0.6))  # a nose-only close-up scores less
        self.assertGreater(LE.thumb_score(100, 125, 0.0), LE.thumb_score(100, 5, 0.0))  # too dark scores less

    def test_three_picks_best_first_and_apart(self) -> None:
        scored = [(100.0, 3.0), (101.0, 2.9), (300.0, 2.0), (500.0, 1.0), (50.0, 0.5)]
        self.assertEqual(LE.pick_thumbs(scored, 600.0), [100.0, 300.0, 500.0])

    def test_too_few_far_apart_fills_from_the_rest(self) -> None:
        self.assertEqual(LE.pick_thumbs([(10.0, 2.0), (11.0, 1.0), (12.0, 0.5)], 600.0), [10.0, 11.0, 12.0])


class Commands(unittest.TestCase):
    def test_each_stretch_keeps_its_own_size(self) -> None:
        cmd = " ".join(LE.range_command(Path("a.mp4"), 1.0, 2.0, Path("b.mp4")))
        for bad in ("-vf", "-filter", "scale=", "crop", "pad=", "1080:1920", "9/16"):
            self.assertNotIn(bad, cmd)

    def test_the_join_does_not_encode_again(self) -> None:
        cmd = LE.concat_command(Path("l.txt"), Path("o.mp4"))
        self.assertEqual(cmd[cmd.index("-c") + 1], "copy")

    def test_the_join_list_names_each_piece_by_its_full_path(self) -> None:
        # FFmpeg reads a list entry relative to the list's own folder, and the work folder is relative
        # (jobs/work): a relative entry would point at jobs/work/jobs/work/... and the join would fail.
        text = LE.concat_list([Path("jobs/work/a.mp4"), Path("jobs/work/it's.mp4")])
        lines = text.splitlines()
        self.assertEqual(len(lines), 2)
        for line, name in zip(lines, ("a.mp4", "it'\\''s.mp4")):
            self.assertTrue(line.startswith("file '/"), line)
            self.assertTrue(line.endswith(f"/jobs/work/{name}'"), line)
        self.assertEqual(lines[0], f"file '{Path('jobs/work/a.mp4').resolve().as_posix()}'")

    def test_ranges_are_cleaned_in_play_order(self) -> None:
        # Play order is kept as given: the teaser comes first and repeats a later stretch.
        self.assertEqual(LE.clean_ranges([[9, 12], [0, 5], ["x", 9], [20, 10], [12, 99], [3, 3.1]], 15.0), [(9.0, 12.0), (0.0, 5.0), (12.0, 15.0)])


@unittest.skipUnless(FFMPEG, "ffmpeg is installed in CI (check.yml); this runs there")
class RealRun(unittest.TestCase):
    def make(self, path: Path, w: int, h: int, seconds: int) -> Path:
        subprocess.run(
            ["ffmpeg", "-y", "-loglevel", "error", "-f", "lavfi", "-i", f"testsrc2=size={w}x{h}:rate=25:duration={seconds}", "-f", "lavfi", "-i", f"sine=frequency=440:duration={seconds}", "-c:v", "libx264", "-preset", "ultrafast", "-c:a", "aac", "-shortest", str(path)],
            check=True,
        )
        return path

    def run_main(self, work: Path, spec: dict, inputs: dict[str, Path]) -> tuple[dict, dict[str, Path]]:
        uploaded: dict[str, Path] = {}

        def upload(p: Path, key: str, ct: str) -> None:
            dest = work / "out" / key.replace("/", "_")
            dest.parent.mkdir(parents=True, exist_ok=True)
            shutil.copy(p, dest)
            uploaded[key] = dest

        def download(key: str, dest: Path) -> Path:
            shutil.copy(inputs[key], dest)
            return dest

        with mock.patch.object(LE, "WORK", work), mock.patch.object(LE, "download_input", download), mock.patch.object(LE, "upload_output", upload):
            out = LE.main(mock.Mock(), spec)
        return out, uploaded

    def test_the_edit_keeps_the_same_size_and_shape_and_drops_only_the_plan(self) -> None:
        with tempfile.TemporaryDirectory() as t:
            work = Path(t)
            src = self.make(work / "whole.mp4", 1280, 720, 12)
            spec = {"mode": "part", "source_key": "full/dmp_t/clp_tfv.mp4", "ranges": [[0, 3], [5, 9], [10, 12]], "output_key": "full/dmp_t/clp_tfv-edit.mp4"}
            out, up = self.run_main(work, spec, {"full/dmp_t/clp_tfv.mp4": src})
            v = LE.probe(up["full/dmp_t/clp_tfv-edit.mp4"])
            self.assertEqual((v["width"], v["height"]), (1280, 720))  # same size and shape: not 9:16
            self.assertAlmostEqual(v["duration"], 9.0, delta=0.5)
            self.assertEqual(out["edited"]["key"], "full/dmp_t/clp_tfv-edit.mp4")
            self.assertEqual((out["edited"]["width"], out["edited"]["height"]), (1280, 720))

    def test_parts_join_into_one(self) -> None:
        with tempfile.TemporaryDirectory() as t:
            work = Path(t)
            src = self.make(work / "whole.mp4", 640, 360, 10)
            ins = {"full/d/w.mp4": src}
            for i, rng in enumerate([[[0, 4]], [[6, 10]]]):
                _, up = self.run_main(work, {"mode": "part", "source_key": "full/d/w.mp4", "ranges": rng, "output_key": f"full/d/p{i}.mp4"}, ins)
                ins[f"full/d/p{i}.mp4"] = up[f"full/d/p{i}.mp4"]
            out, up = self.run_main(work, {"mode": "join", "part_keys": ["full/d/p0.mp4", "full/d/p1.mp4"], "output_key": "full/d/e.mp4"}, ins)
            v = LE.probe(up["full/d/e.mp4"])
            self.assertEqual((v["width"], v["height"]), (640, 360))
            self.assertAlmostEqual(v["duration"], 8.0, delta=0.5)

    def test_parts_join_from_a_relative_work_folder(self) -> None:
        # The workflow runs with the default work folder, jobs/work, which is relative.
        with tempfile.TemporaryDirectory() as t:
            here = os.getcwd()
            os.chdir(t)
            try:
                work = Path("jobs/work")
                work.mkdir(parents=True)
                src = self.make(Path(t) / "whole.mp4", 640, 360, 10)
                out, up = self.run_main(work, {"mode": "part", "source_key": "full/d/w.mp4", "ranges": [[0, 3], [5, 9]], "output_key": "full/d/e.mp4"}, {"full/d/w.mp4": src})
                v = LE.probe(up["full/d/e.mp4"])
                self.assertAlmostEqual(v["duration"], 7.0, delta=0.5)
            finally:
                os.chdir(here)

    def test_silences_are_found_in_real_audio(self) -> None:
        with tempfile.TemporaryDirectory() as t:
            work = Path(t)
            src = work / "gap.mp4"
            subprocess.run(
                ["ffmpeg", "-y", "-loglevel", "error", "-f", "lavfi", "-i", "testsrc2=size=320x240:rate=25:duration=9", "-f", "lavfi", "-i", "sine=frequency=440:duration=3", "-f", "lavfi", "-i", "anullsrc=r=44100:cl=mono:d=3", "-f", "lavfi", "-i", "sine=frequency=440:duration=3",
                 "-filter_complex", "[1:a][2:a][3:a]concat=n=3:v=0:a=1[a]", "-map", "0:v", "-map", "[a]", "-c:v", "libx264", "-preset", "ultrafast", "-c:a", "aac", "-shortest", str(src)],
                check=True,
            )
            found = LE.detect_silences(src, 9.0)
            self.assertEqual(len(found), 1)
            self.assertAlmostEqual(found[0][0], 3.0, delta=0.3)
            self.assertAlmostEqual(found[0][1], 6.0, delta=0.3)


if __name__ == "__main__":
    unittest.main()
