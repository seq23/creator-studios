"""What plays under a voice over she chose (owner, 15 Dec 2026: "camera sound should be default off for
voiceovers"): music instead of the camera's sound unless she keeps it. jobs/voice.py under_music and
mix_command; the Worker side is pinned in tests/unit/camera-under-voice.test.ts.
Run: python3 -m unittest discover -s jobs/tests
"""
from __future__ import annotations

import shutil
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import voice  # noqa: E402

P = Path("/tmp/x")


def graph(cmd: list[str]) -> str:
    return cmd[cmd.index("-filter_complex") + 1]


class UnderMusicTest(unittest.TestCase):
    def test_keep_or_an_older_spec_keeps_the_clip_sound(self) -> None:
        self.assertEqual(voice.under_music({"under": "keep", "music_key": "library/big-reveal"}, P, "t"), (False, None))
        self.assertEqual(voice.under_music({}, P, "t"), (False, None))

    def test_a_built_in_track_comes_from_jobs_music(self) -> None:
        drop, music = voice.under_music({"under": "music", "music_key": "library/big-reveal"}, P, "t")
        self.assertTrue(drop)
        self.assertEqual(music, voice.MUSIC_DIR / "big-reveal.mp3")
        self.assertTrue(music.exists())

    def test_a_path_in_the_key_never_leaves_jobs_music(self) -> None:
        drop, music = voice.under_music({"under": "music", "music_key": "library/../../etc/passwd"}, P, "t")
        self.assertTrue(drop)
        self.assertIsNone(music)

    def test_her_song_is_downloaded_and_a_missing_one_leaves_the_voice_alone(self) -> None:
        with mock.patch.object(voice, "download_input", return_value=P / "song.mp3") as dl:
            self.assertEqual(voice.under_music({"under": "music", "music_key": "music/upl_1.mp3"}, P, "n1"), (True, P / "song.mp3"))
            dl.assert_called_once_with("music/upl_1.mp3", P / "n1_music.mp3")
        with mock.patch.object(voice, "download_input", side_effect=RuntimeError("gone")):
            self.assertEqual(voice.under_music({"under": "music", "music_key": "music/upl_1.mp3"}, P, "n1"), (True, None))
        # an unknown key is never fetched
        self.assertEqual(voice.under_music({"under": "music", "music_key": "clips/x.mp4"}, P, "n1"), (True, None))


class MixCommandTest(unittest.TestCase):
    def test_music_under_the_voice_drops_the_camera_sound(self) -> None:
        cmd = voice.mix_command(P / "c.mp4", P / "v.mp3", P / "o.mp4", True, None, P / "m.mp3", True)
        self.assertIn("[2:a]volume=0.25[bg]", graph(cmd))
        self.assertNotIn("[0:a]", graph(cmd))
        self.assertEqual(cmd[cmd.index("-stream_loop") + 1], "-1")
        self.assertIn("-shortest", cmd)

    def test_camera_off_with_no_music_is_the_voice_alone(self) -> None:
        cmd = voice.mix_command(P / "c.mp4", P / "v.mp3", P / "o.mp4", True, None, None, True)
        self.assertEqual(graph(cmd), "[1:a]apad[a]")
        self.assertNotIn("[0:a]", graph(cmd))

    def test_kept_camera_sound_is_mixed_as_before(self) -> None:
        cmd = voice.mix_command(P / "c.mp4", P / "v.mp3", P / "o.mp4", True)
        self.assertTrue(graph(cmd).startswith("[0:a]volume=0.25[bg]"))
        self.assertNotIn("-stream_loop", cmd)


class RealMixTest(unittest.TestCase):
    """For real where ffmpeg is installed (CI has it): music under the voice, the clip keeps its length."""

    def test_music_bed_mix_keeps_the_clip_length(self) -> None:
        if not shutil.which("ffmpeg"):
            self.skipTest("no ffmpeg here (CI has one)")
        with tempfile.TemporaryDirectory() as d:
            w = Path(d)
            clip, vo, out = w / "clip.mp4", w / "vo.mp3", w / "out.mp4"
            subprocess.run(["ffmpeg", "-y", "-loglevel", "error", "-f", "lavfi", "-i", "color=c=gray:s=320x568:d=6:r=30", "-f", "lavfi", "-i", "sine=f=900:d=6", "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", str(clip)], check=True)
            subprocess.run(["ffmpeg", "-y", "-loglevel", "error", "-f", "lavfi", "-i", "sine=f=220:d=3", str(vo)], check=True)
            drop, music = voice.under_music({"under": "music", "music_key": "library/big-reveal"}, w, "t")
            subprocess.run(voice.mix_command(clip, vo, out, True, None, music, drop), check=True)
            self.assertAlmostEqual(voice.duration_of(out), 6.0, delta=0.3)


if __name__ == "__main__":
    unittest.main()
