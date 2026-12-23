"""Long videos (root fix E, 21 Dec 2026): the cut listens to and looks at a small copy and makes each clip's
pictures from the ORIGINAL, one short window at a time. Each test here is the way that can break, on real
ffmpeg files (skipped only where ffmpeg is missing): a variable-frame-rate or rotated phone video drifting
between the small copy and the original, HDR washed out, no sound, one failed window, a full disk, a blur
that did not get laid, and names in the log."""
from __future__ import annotations

import contextlib
import errno
import io
import shutil
import subprocess
import sys
import tempfile
import unittest
import urllib.error
from pathlib import Path
from unittest import mock

HERE = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(HERE))
import common as CM  # noqa: E402
import cut as C  # noqa: E402
import selftest_longvideo as LV  # noqa: E402

HAS_FFMPEG = shutil.which("ffmpeg") is not None and shutil.which("ffprobe") is not None


def make(dst: Path, *extra: str, source: str = "testsrc2=size=320x180:rate=30:duration=12", audio: bool = True, vf: str | None = None, post: list[str] | None = None) -> Path:
    args = ["ffmpeg", "-hide_banner", "-loglevel", "error", "-nostdin", "-y", "-f", "lavfi", "-i", source]
    if audio:
        args += ["-f", "lavfi", "-i", "sine=frequency=440:duration=12"]
    if vf:
        args += ["-vf", vf]
    args += [*extra, "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p"]
    if audio:
        args += ["-c:a", "aac", "-shortest"]
    args += [str(dst)]
    subprocess.run(args, check=True, timeout=120)
    return dst


def luma(path: Path, t: float) -> int:
    out = subprocess.run(["ffmpeg", "-hide_banner", "-loglevel", "error", "-nostdin", "-ss", f"{t:.3f}", "-i", str(path), "-frames:v", "1", "-vf", "scale=1:1,format=gray", "-f", "rawvideo", "-"], capture_output=True, timeout=60).stdout
    return out[0] if out else -1


def flip_time(path: Path, hi: float, step: float = 0.1) -> float:
    """First time (s) the picture is bright: the black-to-white switch."""
    t = 0.0
    while t < hi:
        if luma(path, t) > 128:
            return round(t, 2)
        t += step
    return -1.0


@unittest.skipUnless(HAS_FFMPEG, "needs ffmpeg")
class SmallCopyAndOriginalAgree(unittest.TestCase):
    """A time in the small copy is the same moment in the original, so a clip cut from the original is the
    moment the cut chose (variable frame rate and rotation are what phones do)."""

    def setUp(self) -> None:
        self.tmp = Path(tempfile.mkdtemp())
        self.addCleanup(shutil.rmtree, self.tmp, True)

    def flash_file(self, name: str, *, vfr: bool = False, rotate: int = 0) -> Path:
        """Black for 5 s, then white for 5 s. `vfr`: random frames dropped, timestamps kept (a phone's variable rate)."""
        src = self.tmp / f"{name}_raw.mp4"
        subprocess.run(
            ["ffmpeg", "-hide_banner", "-loglevel", "error", "-nostdin", "-y", "-f", "lavfi", "-i", "color=c=black:size=320x180:rate=30:duration=5", "-f", "lavfi", "-i", "color=c=white:size=320x180:rate=30:duration=5",
             "-f", "lavfi", "-i", "sine=frequency=440:duration=10", "-filter_complex", "[0:v][1:v]concat=n=2:v=1:a=0" + (",select='gt(random(1),0.45)+between(t,4.8,5.2)+lt(t,0.1)'" if vfr else "") + "[v]",
             "-map", "[v]", "-map", "2:a", "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p", "-c:a", "aac", "-fps_mode", "vfr" if vfr else "cfr", str(src)], check=True, timeout=120)
        if not rotate:
            return src
        out = self.tmp / f"{name}.mp4"
        subprocess.run(["ffmpeg", "-hide_banner", "-loglevel", "error", "-nostdin", "-y", "-display_rotation", str(rotate), "-i", str(src), "-c", "copy", str(out)], check=True, timeout=60)
        return out

    def check(self, original: Path, expect_size: tuple[int, int]) -> None:
        info = C.probe(original)
        proxy = self.tmp / "proxy.mp4"
        C.normalize(original, proxy, proxy=True)
        win = self.tmp / "win.mp4"
        lo, hi = 3.0, 8.0
        got = C.normalize(original, win, (lo, hi))
        self.assertEqual(C.render_size(info), (got["width"], got["height"]), "a window is the size every box and crop was worked out in")
        self.assertEqual(expect_size, (got["width"], got["height"]))
        a, b = flip_time(proxy, 9.0), flip_time(win, hi - lo)
        self.assertAlmostEqual(5.0, a, delta=0.25, msg="the small copy flips at 5 s")
        self.assertAlmostEqual(5.0 - lo, b, delta=0.25, msg="the window flips at the same moment, 5 s of the original")

    def test_constant_rate(self) -> None:
        self.check(self.flash_file("cfr"), (320, 180))

    def test_variable_frame_rate_does_not_drift(self) -> None:
        self.check(self.flash_file("vfr", vfr=True), (320, 180))

    def test_a_rotated_phone_video_is_upright_and_in_step(self) -> None:
        self.check(self.flash_file("rot", rotate=90), (180, 320))

    def test_a_clip_cut_from_the_original_is_checked_against_it(self) -> None:
        """The harness's own sync check, on a clip that is cropped, zoomed and re-encoded (as a real clip is, so
        it is not pixel-equal): in step at its stated start, and RED when the stated start is wrong (a check that
        cannot fail proves nothing). The picture alternates between noise and still on a 0.5 s hash, so its
        rhythm is distinctive."""
        original = self.tmp / "o.mp4"
        hashed = "gt(st(0,sin(floor(T*2)*12.9898)*43758.5453)-floor(ld(0)),0.5)"
        subprocess.run(["ffmpeg", "-hide_banner", "-loglevel", "error", "-nostdin", "-y", "-f", "lavfi", "-i", f"nullsrc=size=320x180:rate=30:duration=40,geq=lum='if({hashed},random(1)*255,40)':cb=128:cr=128",
                        "-f", "lavfi", "-i", "sine=frequency=440:duration=40", "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p", "-c:a", "aac", "-shortest", str(original)], check=True, timeout=180)
        win = self.tmp / "w.mp4"
        C.normalize(original, win, (9.0, 27.0))
        clip = self.tmp / "c.mp4"
        subprocess.run(["ffmpeg", "-hide_banner", "-loglevel", "error", "-nostdin", "-y", "-ss", "1.0", "-t", "14", "-i", str(win), "-vf", "crop=iw*0.6:ih*0.7:iw*0.1:ih*0.1,scale=180:320", "-c:v", "libx264", "-preset", "ultrafast", str(clip)], check=True, timeout=60)
        good = LV.sync_check(clip, original, 10.0)
        self.assertTrue(good["ok"], good)
        for wrong in (12.0, 8.0, 13.5):
            bad = LV.sync_check(clip, original, wrong)
            self.assertFalse(bad["ok"], f"a clip said to start {wrong - 10.0:+.1f} s off must fail the check: {bad}")
            self.assertAlmostEqual(10.0 - wrong, bad["best_offset_s"], delta=0.25)
            self.assertTrue(bad["readable"], "a picture out of step still shows its rhythm somewhere, so it is a real fail, never 'too still'")

    def test_a_picture_that_never_moves_cannot_pass(self) -> None:
        still = make(self.tmp / "still.mp4", source="color=c=gray:size=320x180:rate=30:duration=30", audio=False)
        clip = self.tmp / "c.mp4"
        subprocess.run(["ffmpeg", "-hide_banner", "-loglevel", "error", "-nostdin", "-y", "-ss", "3", "-t", "14", "-i", str(still), "-c:v", "libx264", str(clip)], check=True, timeout=60)
        r = LV.sync_check(clip, still, 3.0)
        self.assertFalse(r["ok"], "nothing moves, so nothing shows it is in step")
        self.assertFalse(r["readable"], "a still picture is 'too still to read', so the harness leans on its sound")


@unittest.skipUnless(HAS_FFMPEG, "needs ffmpeg")
class WhatAWindowAlwaysHas(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = Path(tempfile.mkdtemp())
        self.addCleanup(shutil.rmtree, self.tmp, True)

    def test_a_video_with_no_sound_gets_a_silent_track(self) -> None:
        silent = make(self.tmp / "silent.mp4", audio=False)
        self.assertFalse(C.probe(silent)["has_audio"])
        for name, kw in (("win", {"window": (2.0, 6.0)}), ("proxy", {"proxy": True}), ("whole", {})):
            out = self.tmp / f"{name}.mp4"
            got = C.normalize(silent, out, **kw)
            self.assertTrue(C.probe(out)["has_audio"], f"{name}: a clip needs a sound track to mix music under")
            self.assertFalse(got["had_audio"])

    def test_a_stretch_past_the_end_is_refused_not_handed_on_as_sound_only(self) -> None:
        short = make(self.tmp / "short.mp4", source="testsrc2=size=320x180:rate=30:duration=2", audio=False)
        out = self.tmp / "past.mp4"
        with self.assertRaises(C.NoUsableMoments):
            C.normalize(short, out, (5.0, 9.0))
        self.assertFalse(out.exists(), "no picture-less file is left behind")

    def test_a_video_with_no_picture_is_refused_by_name(self) -> None:
        wav = self.tmp / "a.wav"
        subprocess.run(["ffmpeg", "-hide_banner", "-loglevel", "error", "-nostdin", "-y", "-f", "lavfi", "-i", "sine=frequency=440:duration=3", str(wav)], check=True, timeout=30)
        with self.assertRaises(C.NoUsableMoments):
            C.normalize(wav, self.tmp / "o.mp4", proxy=True)


class HdrIsToneMapped(unittest.TestCase):
    def test_hdr_gets_a_tone_map_and_sdr_does_not(self) -> None:
        for trc in C.HDR_TRANSFERS:
            with mock.patch.object(C, "ffmpeg_has_filter", return_value=True):
                vf = C.video_filter({"color_transfer": trc, "width": 3840, "height": 2160}, 1920)
            self.assertIn("tonemap=tonemap=hable", vf, trc)
            self.assertIn(f"tin={trc}", vf)
            self.assertLess(vf.index("scale="), vf.index("tonemap"), "shrink first: the tone map costs the small frame")
        with mock.patch.object(C, "ffmpeg_has_filter", return_value=True):
            self.assertNotIn("tonemap", C.video_filter({"color_transfer": "bt709"}, 1920))
            self.assertNotIn("tonemap", C.video_filter({}, 1920))

    def test_an_ffmpeg_that_cannot_tone_map_says_so(self) -> None:
        out = io.StringIO()
        with mock.patch.object(C, "ffmpeg_has_filter", return_value=False), contextlib.redirect_stdout(out):
            vf = C.video_filter({"color_transfer": "arib-std-b67"}, 1920)
        self.assertNotIn("tonemap", vf)
        self.assertIn("cut.hdr.no_tonemap", out.getvalue())

    @unittest.skipUnless(HAS_FFMPEG and (C.ffmpeg_has_filter("zscale") if HAS_FFMPEG else False), "needs an ffmpeg with zscale (the CI static build)")
    def test_a_real_hlg_clip_comes_out_as_sdr(self) -> None:
        tmp = Path(tempfile.mkdtemp())
        self.addCleanup(shutil.rmtree, tmp, True)
        src = tmp / "hlg.mp4"
        subprocess.run(["ffmpeg", "-hide_banner", "-loglevel", "error", "-nostdin", "-y", "-f", "lavfi", "-i", "testsrc2=size=320x180:rate=30:duration=3", "-pix_fmt", "yuv420p10le", "-c:v", "libx265", "-x265-params", "log-level=none:colorprim=bt2020:transfer=arib-std-b67:colormatrix=bt2020nc",
                        "-color_primaries", "bt2020", "-color_trc", "arib-std-b67", "-colorspace", "bt2020nc", str(src)], check=True, timeout=120)
        self.assertEqual("arib-std-b67", C.probe(src)["color_transfer"])
        out = tmp / "o.mp4"
        C.normalize(src, out, (0.0, 2.0))
        self.assertNotIn(C.probe(out)["color_transfer"], C.HDR_TRANSFERS)


class TheCutterMakesWindowsSafely(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = Path(tempfile.mkdtemp())
        self.addCleanup(shutil.rmtree, self.tmp, True)
        self.info = {"duration": 60.0, "width": 320, "height": 180}

    def fake_normalize(self, calls: list):
        def f(src: Path, dst: Path, window=None, proxy=False):
            calls.append(window)
            dst.write_bytes(b"x")
            return {"width": 320, "height": 180, "duration": window[1] - window[0]}
        return f

    def test_a_window_is_the_moment_plus_a_second_each_side_and_is_reused(self) -> None:
        calls: list = []
        with mock.patch.object(C, "normalize", self.fake_normalize(calls)), mock.patch.object(C, "free_bytes", return_value=50 << 30):
            cu = C.Cutter(self.tmp / "o.mp4", self.info, self.tmp, "t")
            p, lo = cu.window(10.0, 20.0)
            p2, lo2 = cu.window(12.0, 18.0)
        self.assertEqual([(9.0, 21.0)], calls)
        self.assertEqual((p, lo), (p2, lo2))
        self.assertEqual(9.0, lo)

    def test_the_edges_of_the_video_are_not_padded_past_it(self) -> None:
        calls: list = []
        with mock.patch.object(C, "normalize", self.fake_normalize(calls)), mock.patch.object(C, "free_bytes", return_value=50 << 30):
            cu = C.Cutter(self.tmp / "o.mp4", self.info, self.tmp, "t")
            cu.window(0.0, 5.0)
            cu.window(55.0, 60.0)
        self.assertEqual([(0.0, 6.0), (54.0, 60.0)], calls)

    def test_a_low_disk_drops_the_windows_already_made_and_goes_on(self) -> None:
        calls: list = []
        free = iter([50 << 30, 10 << 20, 50 << 30])
        with mock.patch.object(C, "normalize", self.fake_normalize(calls)), mock.patch.object(C, "free_bytes", side_effect=lambda _p: next(free)):
            cu = C.Cutter(self.tmp / "o.mp4", self.info, self.tmp, "t")
            first, _ = cu.window(10.0, 12.0)
            self.assertTrue(first.exists())
            second, _ = cu.window(30.0, 32.0)
        self.assertFalse(first.exists(), "the first window is deleted so the runner's disk does not fill")
        self.assertTrue(second.exists())
        self.assertEqual(1, len(cu.windows))

    def test_a_window_of_the_wrong_size_is_refused_and_removed(self) -> None:
        def wrong(src: Path, dst: Path, window=None, proxy=False):
            dst.write_bytes(b"x")
            return {"width": 640, "height": 360, "duration": 2}
        with mock.patch.object(C, "normalize", wrong), mock.patch.object(C, "free_bytes", return_value=50 << 30):
            cu = C.Cutter(self.tmp / "o.mp4", self.info, self.tmp, "t")
            with self.assertRaises(ValueError):
                cu.window(10.0, 12.0)
        self.assertEqual([], list(self.tmp.glob("win_*")))

    def test_the_blur_is_laid_on_the_window_in_its_own_time(self) -> None:
        calls: list = []
        laid: list = []

        def blur(src, over, w, h, dst):
            laid.append(over)
            Path(dst).write_bytes(b"y")
        with mock.patch.object(C, "normalize", self.fake_normalize(calls)), mock.patch.object(C, "free_bytes", return_value=50 << 30), mock.patch.object(C.PR, "blur_video", blur):
            cu = C.Cutter(self.tmp / "o.mp4", self.info, self.tmp, "t", regions=[(10.0, 11.0, (1, 2, 30, 40)), (50.0, 51.0, (1, 2, 3, 4))])
            path, lo = cu.window(10.0, 12.0)
        self.assertEqual([[(1.0, 2.0, (1, 2, 30, 40))]], laid, "only the box inside this window, moved to the window's own clock (window starts at 9 s)")
        self.assertTrue(path.name.endswith("_safe.mp4"))
        self.assertEqual([], [p for p in self.tmp.glob("win_*") if not p.name.endswith("_safe.mp4")], "the unblurred window is not left behind")

    def test_a_blur_that_fails_never_lets_the_unblurred_window_through(self) -> None:
        calls: list = []

        def boom(*_a, **_k):
            raise subprocess.CalledProcessError(1, "ffmpeg")
        with mock.patch.object(C, "normalize", self.fake_normalize(calls)), mock.patch.object(C, "free_bytes", return_value=50 << 30), mock.patch.object(C.PR, "blur_video", boom):
            cu = C.Cutter(self.tmp / "o.mp4", self.info, self.tmp, "t", regions=[(10.0, 11.0, (1, 2, 30, 40))])
            with self.assertRaises(subprocess.CalledProcessError):
                cu.window(10.0, 12.0)
        self.assertEqual([], list(self.tmp.glob("win_*")))
        self.assertEqual([], cu.windows)

    def test_one_failed_window_loses_one_clip_not_the_rest(self) -> None:
        """Source.seg turns a failed window into a file that is not there (that clip's render fails alone, render_k
        hides it); the next moment's window is made as usual."""
        cu = C.Cutter(self.tmp / "o.mp4", self.info, self.tmp, "t")
        real = {"n": 0}

        def window(s: float, e: float):
            real["n"] += 1
            if s < 20:
                raise subprocess.CalledProcessError(1, "ffmpeg")
            f = self.tmp / "ok.mp4"
            f.write_bytes(b"x")
            return f, s - 1.0
        cu.window = window  # type: ignore[method-assign]
        src = C.Source(self.tmp / "proxy.mp4", dict(self.info, width=320, height=180), C.Transcript([], ""), [], cutter=cu)
        with mock.patch.object(C, "face_center", return_value=None):
            bad = src.seg(5.0, 9.0, False)
            good = src.seg(30.0, 34.0, False)
        self.assertFalse(bad.file.exists())
        self.assertTrue(good.file.exists())
        self.assertEqual((29.0, 30.0, 34.0), (good.offset, good.start, good.end))
        self.assertEqual(src.path, bad.path, "a clip still names the video it came from")


    def test_a_clip_that_opens_on_a_flash_is_read_where_its_story_is(self) -> None:
        """Real clips open on a 1 s flash of their payoff, then the story, then the payoff again, so parts[0] is NOT
        where the story starts (the first long-video run read it as if it were and called three good clips out of
        step). The check reads the longest part at the right place in the clip, by its sound and its picture, and
        is RED when the clip's sound is not from where it says."""
        original = self.tmp / "o.mp4"
        hashed = "gt(st(0,sin(floor(T*2)*12.9898)*43758.5453)-floor(ld(0)),0.5)"
        loud = "gt(st(0,sin(floor(t*5)*78.233)*43758.5453)-floor(ld(0)),0.5)"
        subprocess.run(["ffmpeg", "-hide_banner", "-loglevel", "error", "-nostdin", "-y", "-f", "lavfi", "-i", f"nullsrc=size=320x180:rate=30:duration=60,geq=lum='if({hashed},random(1)*255,40)':cb=128:cr=128",
                        "-f", "lavfi", "-i", f"aevalsrc='sin(2*PI*440*t)*(0.1+0.8*{loud})':d=60:s=16000", "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p", "-c:a", "aac", "-shortest", str(original)], check=True, timeout=180)
        clip = self.tmp / "c.mp4"
        parts = [[1.0, 2.2], [20.0, 36.0], [1.0, 4.0]]
        inputs: list[str] = []
        chains = []
        for i, (a, b) in enumerate(parts):
            inputs += ["-ss", str(a), "-t", str(b - a), "-i", str(original)]
            chains.append(f"[{i}:v]crop=iw*0.6:ih*0.7:iw*0.1:ih*0.1,scale=180:320,fps=30,setpts=PTS-STARTPTS[v{i}];[{i}:a]aresample=48000,asetpts=PTS-STARTPTS[a{i}]")
        graph = ";".join(chains) + ";" + "".join(f"[v{i}][a{i}]" for i in range(len(parts))) + f"concat=n={len(parts)}:v=1:a=1[v][a]"
        subprocess.run(["ffmpeg", "-hide_banner", "-loglevel", "error", "-nostdin", "-y", *inputs, "-filter_complex", graph, "-map", "[v]", "-map", "[a]", "-c:v", "libx264", "-preset", "ultrafast", "-c:a", "aac", str(clip)], check=True, timeout=120)
        clip_at, start, seconds = LV.checkable_stretch(parts)
        self.assertEqual((1.2, 20.0), (clip_at, start), "the longest part, and how far into the clip it is")
        good = LV.where_in_original(clip, original, start, seconds, clip_at=clip_at)
        self.assertAlmostEqual(20.0, good["at_s"], delta=LV.SYNC_TOLERANCE_S, msg=str(good))
        self.assertGreaterEqual(good["match"], LV.SYNC_MIN_LOUD)
        self.assertTrue(LV.sync_check(clip, original, good["at_s"], seconds, clip_at=clip_at)["ok"], "the picture is in step with that sound")
        for wrong in (23.0, 17.0, 20.6):  # said to be from somewhere else: the sound is where it is, not where it is said
            said = LV.where_in_original(clip, original, wrong, seconds, clip_at=clip_at)
            self.assertGreater(abs(said["at_s"] - wrong), LV.SYNC_TOLERANCE_S, f"a stated start {wrong - 20.0:+.1f} s off must be caught: {said}")
        far = LV.where_in_original(clip, original, 45.0, seconds, wide=True, clip_at=clip_at)  # said to be 25 s off: still found, and told how far
        self.assertAlmostEqual(20.0, far["at_s"], delta=LV.SYNC_TOLERANCE_S, msg=str(far))
        # the first run's mistake, kept red: read from the start of the clip, the flash is laid against the story's place
        old = LV.where_in_original(clip, original, 1.0, seconds)
        self.assertLess(old["match_at_near"], LV.SYNC_MIN_LOUD, "reading parts[0] as the clip's start does not match, which is why it was wrong")

    def test_a_crossfaded_clip_is_read_where_its_story_really_is(self) -> None:
        """A look that crossfades its parts (looks.FADE per join) plays each part FADE earlier than the parts add up
        to. CI run 50917266649 (21 Dec 2026): a hook-first clip, three joins, was read 0.7 s late and called out of
        step by both its sound and its picture, though it was in step. The real xfade/acrossfade clip must be read
        in step, and the old reading (no fade) must be wrong, or the test proves nothing."""
        original = self.tmp / "o2.mp4"
        hashed = "gt(st(0,sin(floor(T*2)*12.9898)*43758.5453)-floor(ld(0)),0.5)"
        loud = "gt(st(0,sin(floor(t*5)*78.233)*43758.5453)-floor(ld(0)),0.5)"
        subprocess.run(["ffmpeg", "-hide_banner", "-loglevel", "error", "-nostdin", "-y", "-f", "lavfi", "-i", f"nullsrc=size=320x180:rate=30:duration=60,geq=lum='if({hashed},random(1)*255,40)':cb=128:cr=128",
                        "-f", "lavfi", "-i", f"aevalsrc='sin(2*PI*440*t)*(0.1+0.8*{loud})':d=60:s=16000", "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p", "-c:a", "aac", "-shortest", str(original)], check=True, timeout=180)
        parts = [[1.0, 2.2], [40.0, 43.0], [20.0, 38.0], [1.0, 4.0]]
        fade = LV.LK.FADE
        inputs: list[str] = []
        chains = []
        for i, (a, b) in enumerate(parts):
            inputs += ["-ss", str(a), "-t", str(b - a), "-i", str(original)]
            chains.append(f"[{i}:v]fps=30,setpts=PTS-STARTPTS[v{i}];[{i}:a]aresample=48000,asetpts=PTS-STARTPTS[a{i}]")
        off, vprev, aprev = 0.0, "v0", "a0"
        for k in range(1, len(parts)):
            off += parts[k - 1][1] - parts[k - 1][0] - fade
            chains.append(f"[{vprev}][v{k}]xfade=transition=fade:duration={fade}:offset={off:.3f}[xv{k}]")
            chains.append(f"[{aprev}][a{k}]acrossfade=d={fade}[xa{k}]")
            vprev, aprev = f"xv{k}", f"xa{k}"
        clip = self.tmp / "c2.mp4"
        subprocess.run(["ffmpeg", "-hide_banner", "-loglevel", "error", "-nostdin", "-y", *inputs, "-filter_complex", ";".join(chains), "-map", f"[{vprev}]", "-map", f"[{aprev}]", "-c:v", "libx264", "-preset", "ultrafast", "-c:a", "aac", str(clip)], check=True, timeout=120)
        duration = float(C.probe(clip)["duration"])
        clip_at, start, seconds = LV.checkable_stretch(parts, duration)
        self.assertAlmostEqual(20.0 + fade, start, places=3, msg="the read starts after the blend")
        at = LV.where_in_original(clip, original, start, seconds, clip_at=clip_at)
        self.assertAlmostEqual(start, at["at_s"], delta=LV.SYNC_TOLERANCE_S, msg=str(at))
        self.assertGreaterEqual(at["match"], LV.SYNC_MIN_LOUD)
        self.assertTrue(LV.sync_check(clip, original, at["at_s"], seconds, clip_at=clip_at)["ok"])
        # the mistake this fixes: no clip length given, so no fade is allowed for
        c0, s0, n0 = LV.checkable_stretch(parts)
        old = LV.where_in_original(clip, original, s0, n0, clip_at=c0)
        self.assertGreater(abs(old["at_s"] - s0), LV.SYNC_TOLERANCE_S, f"reading it as a plain join must be wrong: {old}")
        # no fade when the clip is as long as its parts
        self.assertEqual(LV.checkable_stretch(parts), LV.checkable_stretch(parts, sum(b - a for a, b in parts)))

    def test_a_clip_with_no_part_long_enough_to_read_is_not_read(self) -> None:
        self.assertIsNone(LV.checkable_stretch([[1.0, 2.2], [5.0, 9.0]]))
        self.assertEqual((0.0, 5.0, 12.0), LV.checkable_stretch([[5.0, 20.0]]))


    def test_the_face_detector_is_closed_before_the_job_exits_and_a_failed_close_is_harmless(self) -> None:
        """An unclosed MediaPipe FaceDetector printed a __del__ traceback at exit on every run."""
        det = mock.Mock()
        C._close_detector(det)
        det.close.assert_called_once_with()
        C._close_detector(mock.Mock(**{"close.side_effect": RuntimeError("already closed")}))  # no raise

        calls: list[str] = []

        class Det:
            def close(self) -> None:
                calls.append("close")

            def __del__(self) -> None:  # what MediaPipe does: closes again at shutdown, where it fails
                calls.append("del-close")

        d = Det()
        C._close_detector(d)
        del d
        self.assertEqual(["close"], calls, "its own __del__ must not close it a second time")


class FailuresHaveNamesAndPlainCauses(unittest.TestCase):
    def test_a_full_disk_is_named_whatever_way_it_arrives(self) -> None:
        self.assertTrue(CM.disk_full(OSError(errno.ENOSPC, "No space left on device")))
        self.assertTrue(CM.disk_full(subprocess.CalledProcessError(1, "ffmpeg", stderr=b"... No space left on device")))
        self.assertFalse(CM.disk_full(OSError(errno.EACCES, "denied")))
        self.assertFalse(CM.disk_full(ValueError("nope")))
        self.assertEqual("DiskFull", CM.failure_fields(CM.DiskFull("1 MB free"))["error"])
        self.assertEqual("DiskFull", CM.failure_fields(OSError(errno.ENOSPC, "x"))["error"], "a bare ENOSPC from a write is still named, so the Worker says 'the disk filled'")
        self.assertEqual("DiskFull", CM.failure_fields(subprocess.CalledProcessError(1, "ffmpeg", stderr=b"No space left on device"))["error"])
        self.assertEqual("ValueError", CM.failure_fields(ValueError("other"))["error"])

    def test_ensure_disk_refuses_before_a_copy_that_cannot_fit(self) -> None:
        with mock.patch.object(C, "free_bytes", return_value=100 << 20), self.assertRaises(CM.DiskFull):
            C.ensure_disk(Path("."), 5 << 30)
        with mock.patch.object(C, "free_bytes", return_value=6 << 30):
            C.ensure_disk(Path("."), 5 << 30)

    def test_storage_that_does_not_answer_is_a_named_failure_never_a_deleted_file(self) -> None:
        job = CM.Job(id="j", nonce="n", worker_url="https://w.test", secret="s", run_id="")
        tmp = Path(tempfile.mkdtemp())
        self.addCleanup(shutil.rmtree, tmp, True)
        with mock.patch("urllib.request.urlopen", side_effect=urllib.error.URLError("down")), mock.patch.object(CM.time, "sleep"):
            with self.assertRaises(CM.DownloadFailed):
                job.download_input("raw/x.mp4", tmp / "x.mp4")
        with mock.patch("urllib.request.urlopen", side_effect=urllib.error.HTTPError("u", 503, "busy", {}, None)), mock.patch.object(CM.time, "sleep"):  # type: ignore[arg-type]
            with self.assertRaises(CM.DownloadFailed):
                job.download_input("raw/x.mp4", tmp / "x.mp4")

    def test_a_worker_that_does_not_answer_is_the_named_class_the_nineteen_old_failures_lacked(self) -> None:
        job = CM.Job(id="j", nonce="n", worker_url="https://w.test", secret="s", run_id="")
        with mock.patch("urllib.request.urlopen", side_effect=TimeoutError()), mock.patch.object(CM.time, "sleep"):
            with self.assertRaises(CM.WorkerUnreachable):
                job._call("POST", "/callback", {})


@unittest.skipUnless(HAS_FFMPEG, "needs ffmpeg")
class TheLogNamesNothing(unittest.TestCase):
    def test_log_redacts_a_sentence_and_a_long_path(self) -> None:
        out = io.StringIO()
        with contextlib.redirect_stdout(out):
            CM.log("x", file="/tmp/work/Jane_Birthday_Surprise_Plan_for_the_family_party.mp4", words="meet me at the lake house")
        self.assertNotIn("Jane", out.getvalue())
        self.assertNotIn("lake", out.getvalue())

    def test_a_failed_ffmpeg_call_logs_the_program_and_status_never_its_command_line(self) -> None:
        import subprocess
        err = subprocess.CalledProcessError(1, ["ffprobe", "-v", "error", "/tmp/x/Jane_Birthday_Surprise_Plan.mp4"])
        out = io.StringIO()
        with contextlib.redirect_stdout(out):
            CM.log("cut.failed", **CM.failure_fields(err))
        text = out.getvalue()
        self.assertNotIn("Jane", text)
        self.assertNotIn("Surprise", text)
        self.assertIn("ffprobe exited with status 1", text)

    def test_no_file_name_or_spoken_word_reaches_the_log(self) -> None:
        tmp = Path(tempfile.mkdtemp())
        self.addCleanup(shutil.rmtree, tmp, True)
        secret_name = "Jane_Birthday_Surprise_Plan.mp4"
        src = make(tmp / secret_name, audio=False)
        out = io.StringIO()
        with contextlib.redirect_stdout(out), contextlib.redirect_stderr(out):
            C.normalize(src, tmp / "p.mp4", proxy=True)
            cu = C.Cutter(src, C.probe(src), tmp, "t")
            cu.window(2.0, 5.0)
            try:
                C.normalize(tmp / "not_there_Surprise.mp4", tmp / "x.mp4")
            except Exception as e:  # noqa: BLE001
                CM.log("cut.failed", **CM.failure_fields(e))
        text = out.getvalue()
        self.assertNotIn("Jane", text)
        self.assertNotIn("Surprise", text)
        self.assertNotIn(str(tmp), text)


if __name__ == "__main__":
    unittest.main()
