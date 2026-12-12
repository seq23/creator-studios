"""Clipping cutter (jobs/clipping.py): the link is opened only as media through yt-dlp, moments are
whole sentences (never mid-word), framing follows the face or stacks two speakers, a model outage
makes no clip, and a clip that fails the critic is re-cut a bounded number of times, then hidden."""
import json
import sys
import unittest
from pathlib import Path
from tempfile import TemporaryDirectory

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

import clipping as CL  # noqa: E402
import cut as K  # noqa: E402
import looks as L  # noqa: E402
import protect as PR  # noqa: E402

W = L.Word


def talk(texts, gap=0.2, word_s=0.4):
    """Words for sentences, back to back: each word 0.4 s, gap between words."""
    out, t = [], 0.0
    for sent in texts:
        for w in sent.split():
            out.append(W(round(t, 3), round(t + word_s, 3), w))
            t += word_s + gap
    return out


def long_talk(n=40, words_each=12):
    return talk([" ".join(f"w{i}x{k}" for k in range(words_each - 1)) + f" end{i}." for i in range(n)])


def asker(answer):
    calls = []

    def ask(key, payload_for, models, kind, **_):
        calls.append(payload_for(models[0]))
        return (json.dumps(answer) if answer is not None else None), "test"

    ask.calls = calls
    return ask


OK_TEXT = lambda t: True  # noqa: E731


class LinkTest(unittest.TestCase):
    def test_only_public_https_links(self):
        for bad in ["http://archive.org/x", "https://localhost/x", "https://127.0.0.1/x", "https://10.0.0.4/v", "https://user:pw" + "@archive.org/x", "-o/tmp/x", "https://intranet/x", "file:///etc/passwd", ""]:
            self.assertIsNotNone(CL.link_problem(bad), bad)
        self.assertIsNone(CL.link_problem("https://archive.org/details/x"))

    def test_command_runs_nothing_from_the_link_or_machine(self):
        cmd = CL.intake_command("https://archive.org/details/x", Path("/w"))
        for flag in ["--ignore-config", "--no-plugin-dirs", "--no-playlist", "--no-exec"]:
            self.assertIn(flag, cmd)
        self.assertEqual(cmd[-2:], ["--", "https://archive.org/details/x"])
        self.assertIn("!is_live", cmd[cmd.index("--match-filter") + 1])
        self.assertEqual(cmd[cmd.index("--max-filesize") + 1], str(CL.MAX_SOURCE_BYTES))

    def test_refused_link_never_runs_ytdlp(self):
        ran = []
        with TemporaryDirectory() as d, self.assertRaises(CL.Stop) as e:
            CL.intake("http://example.com/v", Path(d), sh=lambda *a, **k: ran.append(a))
        self.assertEqual(e.exception.code, "LINK_REFUSED")
        self.assertEqual(ran, [])

    def test_failed_download_and_filtered_video_are_stops(self):
        def boom(*_a, **_k):
            raise RuntimeError("network")

        with TemporaryDirectory() as d:
            with self.assertRaises(CL.Stop) as e:
                CL.intake("https://archive.org/details/x", Path(d), sh=boom)
            self.assertEqual(e.exception.code, "DOWNLOAD_FAILED")
            # yt-dlp's match filter skips a live or too-long video with exit 0 and no file
            with self.assertRaises(CL.Stop) as e:
                CL.intake("https://archive.org/details/x", Path(d), sh=lambda *a, **k: None)
            self.assertEqual(e.exception.code, "TOO_LONG")


class SentenceTest(unittest.TestCase):
    def test_punctuation_and_pauses_end_sentences(self):
        words = [W(0, 0.3, "Hello"), W(0.4, 0.7, "there."), W(0.8, 1.0, "Big"), W(1.1, 1.3, "news"), W(2.5, 2.8, "really?")]
        s = CL.sentences(words)
        self.assertEqual([x.text for x in s], ["Hello there.", "Big news", "really?"])
        self.assertEqual((s[1].w0, s[1].w1), (2, 3))


class MomentTest(unittest.TestCase):
    def setUp(self):
        self.words = long_talk()
        self.sents = CL.sentences(self.words)  # 40 sentences of 7.2 s

    def test_no_model_is_none_never_a_guess(self):
        self.assertIsNone(CL.find_moments({}, self.sents, 15, 60, 6, OK_TEXT, asker(None)))
        self.assertIsNone(CL.find_moments({}, self.sents, 15, 60, 6, OK_TEXT, asker({"nope": 1})))

    def test_numbers_checked_lengths_fitted_overlaps_dropped(self):
        raw = {"clips": [
            {"from": 0, "to": 2, "hook": "First #viral \"one\"", "caption": "c1", "strength": 9},
            {"from": 1, "to": 3, "hook": "overlaps", "caption": "c2", "strength": 8},
            {"from": 10, "to": 30, "hook": "too long", "caption": "c3", "strength": 7},
            {"from": 39, "to": 39, "hook": "too short at the end", "caption": "c4", "strength": 6},
            {"from": 5, "to": 99, "hook": "bad number", "strength": 10},
            {"from": "a", "to": 3, "hook": "not a number", "strength": 10},
        ]}
        clips = CL.find_moments({}, self.sents, 15, 60, 6, OK_TEXT, asker(raw))
        self.assertEqual([(c.s0, c.s1) for c in clips], [(0, 2), (10, 17)])
        self.assertEqual(clips[0].hook, "First one")
        for c in clips:
            d = self.sents[c.s1].end - self.sents[c.s0].start
            self.assertTrue(15 <= d <= 60, d)

    def test_short_moment_grows_by_whole_sentences(self):
        clips = CL.find_moments({}, self.sents, 15, 60, 6, OK_TEXT, asker({"clips": [{"from": 4, "to": 4, "hook": "h", "strength": 5}]}))
        self.assertEqual((clips[0].s0, clips[0].s1), (4, 6))

    def test_banned_words_never_reach_the_hook(self):
        rules = PR.rules_from({"content_rules": {"banWords": ["secret"]}})
        clips = CL.find_moments({}, self.sents, 15, 60, 6, lambda t: not PR.text_problems(t, rules), asker({"clips": [{"from": 0, "to": 2, "hook": "the secret plan", "caption": "a secret", "strength": 5}]}))
        self.assertEqual((clips[0].hook, clips[0].caption), ("", ""))

    def test_campaign_rules_reach_the_model(self):
        ask = asker({"clips": []})
        CL.find_moments({"campaign": {"rules_text": "No clips about TEST-RULE-42."}}, self.sents, 15, 60, 6, OK_TEXT, ask)
        self.assertIn("TEST-RULE-42", ask.calls[0]["messages"][1]["content"])

    def test_owner_notes_reach_the_model(self):
        ask = asker({"clips": []})
        notes = "The studio owner said NEVER do these again (a clip that does any of them fails):\n- TEST-NOTE-7 no clips that open on a laugh"
        CL.find_moments({"campaign": {"rules_text": "r"}, "owner_notes": notes}, self.sents, 15, 60, 6, OK_TEXT, ask)
        self.assertIn("TEST-NOTE-7", ask.calls[0]["messages"][1]["content"])
        ask2 = asker({"clips": []})
        CL.find_moments({"campaign": {"rules_text": "r"}}, self.sents, 15, 60, 6, OK_TEXT, ask2)
        self.assertNotIn("NEVER do these again", ask2.calls[0]["messages"][1]["content"])


class EdgeTest(unittest.TestCase):
    def test_window_never_reaches_into_a_neighbour_word(self):
        words = [W(0, 0.5, "a."), W(0.55, 1.0, "Start"), W(1.0, 1.5, "here."), W(1.52, 2.0, "Next.")]
        sents = CL.sentences(words)
        s, e = CL.window(CL.Clip(1, 1), sents, words, 10.0)
        self.assertGreaterEqual(s, 0.5)
        self.assertLessEqual(e, 1.52)
        self.assertFalse(CL.inside_word(s, words) or CL.inside_word(e, words))
        self.assertTrue(CL.inside_word(0.75, words))


def face(cx, w=0.12):
    return (cx - w / 2, 0.3, cx + w / 2, 0.5)


class FrameTest(unittest.TestCase):
    def test_unknown_or_few_faces_show_the_whole_frame(self):
        self.assertEqual(CL.plan_frame(None, 1920, 1080).kind, "wide")
        few = [(i * 0.5, [face(0.5)] if i < 2 else []) for i in range(20)]
        self.assertEqual(CL.plan_frame(few, 1920, 1080).kind, "wide")

    def test_two_people_apart_are_stacked(self):
        two = [(i * 0.5, [face(0.25), face(0.75)]) for i in range(20)]
        f = CL.plan_frame(two, 1920, 1080)
        self.assertEqual(f.kind, "stack")
        self.assertEqual(f.cells, (0.25, 0.75))

    def test_small_background_faces_are_never_a_stack(self):
        far = [(i * 0.5, [face(0.25, 0.04), face(0.75, 0.04)]) for i in range(20)]
        self.assertEqual(CL.plan_frame(far, 1920, 1080).kind, "face")

    def test_two_people_close_together_share_one_crop(self):
        close = [(i * 0.5, [face(0.45), face(0.55)]) for i in range(20)]
        self.assertEqual(CL.plan_frame(close, 1920, 1080).kind, "face")

    def test_the_crop_follows_a_moving_speaker(self):
        moving = [(i * 0.5, [face(0.3 if i < 10 else 0.7)]) for i in range(20)]
        f = CL.plan_frame(moving, 1920, 1080)
        self.assertEqual(f.kind, "face")
        self.assertGreaterEqual(len(f.track), 3)
        self.assertAlmostEqual(f.track[0][1], 0.3)
        self.assertAlmostEqual(f.track[-1][1], 0.7)
        self.assertLess(f.cut_share, 0.1)
        # a fixed centre would cut the face in half the samples
        self.assertGreater(CL.face_cut(moving, ((0.0, 0.3),), CL.crop_share(1920, 1080)), 0.4)

    def test_jitter_does_not_move_the_frame(self):
        jitter = [(i * 0.5, 0.5 + (0.01 if i % 2 else -0.01)) for i in range(20)]
        self.assertEqual(len(CL.smooth_track(jitter, 0.32)), 1)

    def test_track_becomes_a_crop_that_stays_in_the_picture(self):
        seg = L.Seg(Path("x.mp4"), 0, 10, 1920, 1080, None, 0.3, 1.0, ((0.0, 0.0), (4.5, 0.0), (5.0, 1.0)))
        crop = L.crop_to(seg, 1080, 1920)
        self.assertIn("if(lt(t,", crop)
        x = L.track_x(seg.track, 0, 1920, 606)
        self.assertNotIn("-", x.split("*")[0].replace("-(", "("))  # never left of the picture
        self.assertIn("1314.0", x)  # 1920 - 606: the right edge, never past it

    def test_face_center_reads_the_shared_samples(self):
        real = K.face_samples
        try:
            K.face_samples = lambda *a, **k: [(0.0, [face(0.2)]), (0.5, [face(0.6), face(0.9, 0.02)]), (1.0, [])]
            self.assertAlmostEqual(K.face_center(Path("x"), 0, 1, True), 0.6)
            K.face_samples = lambda *a, **k: None
            self.assertIsNone(K.face_center(Path("x"), 0, 1, True))
        finally:
            K.face_samples = real


def made(subs="burned", first=0.2, px=1080, kind="face", cut=0.0, dur=30.0, start=0.0, end=30.0, protected=True):
    r = L.Rendered(Path("c.mp4"), Path("c.jpg"), subs, dur)
    return CL.Made(CL.Clip(0, 3), start, end, r, CL.Frame(kind, cut_share=cut), [W(first, first + 0.3, "hi")], px, protected)


NO_RULES = PR.rules_from({})


class CriticTest(unittest.TestCase):
    def test_each_rule_names_its_reason(self):
        words = [W(0.0, 0.4, "a"), W(30.5, 31.0, "b")]
        self.assertEqual(CL.rules_verdict(made(), words, 15, 60, NO_RULES), [])
        self.assertIn("no_captions", CL.rules_verdict(made(subs="soft"), words, 15, 60, NO_RULES))
        self.assertIn("slow_open", CL.rules_verdict(made(first=1.4), words, 15, 60, NO_RULES))
        self.assertIn("low_res", CL.rules_verdict(made(px=360), words, 15, 60, NO_RULES))
        self.assertIn("framing", CL.rules_verdict(made(cut=0.5), words, 15, 60, NO_RULES))
        self.assertIn("length", CL.rules_verdict(made(dur=75), words, 15, 60, NO_RULES))
        self.assertIn("mid_word", CL.rules_verdict(made(start=0.2), words, 15, 60, NO_RULES))
        strict = PR.rules_from({"content_rules": {"blockFaces": True}})
        self.assertIn("unprotected", CL.rules_verdict(made(protected=False), words, 15, 60, strict))
        self.assertEqual(CL.rules_verdict(made(protected=False), words, 15, 60, NO_RULES), [])

    def test_layout_sharpness(self):
        self.assertLess(CL.sharp_px("face", 640, 360), CL.MIN_CROP_H)
        self.assertGreaterEqual(CL.sharp_px("face", 1280, 720), CL.MIN_CROP_H)
        self.assertGreaterEqual(CL.sharp_px("wide", 1280, 720), CL.MIN_CROP_H)

    def test_recut_moves_through_layouts_then_gives_up(self):
        c = CL.Clip(0, 3, kind="face")
        c2 = CL.recut(c, ["framing"], [], 15, 60)
        self.assertEqual(c2.kind, "stack")
        c3 = CL.recut(c2, ["framing"], [], 15, 60)
        self.assertEqual(c3.kind, "wide")
        self.assertIsNone(CL.recut(c3, ["framing"], [], 15, 60))
        self.assertIsNone(CL.recut(c, ["low_res"], [], 15, 60))
        self.assertIsNone(CL.recut(c, ["framing", "no_captions"], [], 15, 60))

    def test_slow_open_starts_one_sentence_later(self):
        sents = CL.sentences(long_talk())
        c = CL.recut(CL.Clip(0, 2), ["slow_open"], sents, 15, 60)
        self.assertEqual(c.s0, 1)
        self.assertTrue(15 <= sents[c.s1].end - sents[c.s0].start <= 60)

    def test_vision_answer_without_all_fields_is_no_answer(self):
        self.assertIsNone(CL.vision_reasons(None))
        self.assertIsNone(CL.vision_reasons({"face_cut_off": False}))
        self.assertEqual(CL.vision_reasons({"face_cut_off": True, "captions_readable": True, "opening_grabs": False, "blurry": False}), ["framing", "weak_hook"])

    def test_reasons_have_plain_words(self):
        for r in ["mid_word", "slow_open", "framing", "no_captions", "low_res", "length", "weak_hook", "unprotected"]:
            self.assertIn(r, CL.REASON_WORDS)
        self.assertEqual(CL.held_words(["framing", "length"]), CL.REASON_WORDS["framing"])


class JobTest(unittest.TestCase):
    """cut_campaign end to end with the media tools stubbed (the selftest runs them for real)."""

    def setUp(self):
        self.saved = {k: getattr(K, k) for k in ("probe", "extract_wav", "transcribe")}
        self.words = long_talk()
        K.probe = lambda p: {"duration": 300.0, "width": 1920, "height": 1080, "has_audio": True, "has_video": True}
        K.extract_wav = lambda a, b: None
        K.transcribe = lambda wav, ok: K.Transcript(words=self.words if ok else [], engine="test")
        self.render = CL.Cutter.render
        self.uploads = []

    def tearDown(self):
        for k, v in self.saved.items():
            setattr(K, k, v)
        CL.Cutter.render = self.render

    def run_job(self, ask, whisper=True, fail_first=False, slow_first=False):
        n = {"r": 0}

        def render(cutter, c):
            n["r"] += 1
            s, e = CL.window(c, cutter.sents, cutter.words, 300.0)
            bad = fail_first and c.s0 == 0
            slow = slow_first and c.s0 == 0
            return made(subs="soft" if bad else "burned", start=s, end=e, dur=round(e - s, 2), first=1.6 if slow else 0.12)

        CL.Cutter.render = render
        with TemporaryDirectory() as d:
            out = CL.cut_campaign({"job_id": "job_1", "campaign": {"id": "cmp_1", "source_url": "https://archive.org/details/x"}, "clip_target": 6}, Path(d),
                                  fetch=lambda u, w: w / "s.mp4", heavy={"whisper": whisper, "mediapipe": False}, upload=lambda p, k, t: self.uploads.append(k), ask=ask)
        return out, n["r"]

    def test_model_outage_makes_no_clip(self):
        out, renders = self.run_job(asker(None))
        self.assertEqual([s["stop"] for s in out["stops"]], ["MODEL_UNAVAILABLE"])
        self.assertEqual((out["clips"], renders, self.uploads), ([], 0, []))

    def test_no_transcript_is_a_stop(self):
        out, _ = self.run_job(asker({"clips": []}), whisper=False)
        self.assertEqual(out["stops"][0]["stop"], "NO_SPEECH")

    def test_five_plus_clips_uploaded_under_the_jobs_own_folder(self):
        raw = {"clips": [{"from": i * 6, "to": i * 6 + 2, "hook": f"Hook {i}", "caption": "c", "strength": 8} for i in range(6)]}
        out, _ = self.run_job(asker(raw))
        self.assertEqual(out["stops"], [])
        self.assertGreaterEqual(len([c for c in out["clips"] if not c["hidden"]]), 5)
        self.assertTrue(all(k.startswith("jobs/job_1/clp_") for k in self.uploads))
        self.assertEqual(len(self.uploads), 2 * len(out["clips"]))

    def test_a_clip_that_keeps_failing_is_hidden_with_its_reason(self):
        raw = {"clips": [{"from": 0, "to": 2, "hook": "h", "caption": "c", "strength": 8}, {"from": 12, "to": 14, "hook": "h2", "caption": "c", "strength": 7}]}
        out, renders = self.run_job(asker(raw), fail_first=True)
        bad = next(c for c in out["clips"] if c["start_s"] < 1)
        self.assertTrue(bad["hidden"])
        self.assertEqual(bad["hidden_reason"], "the word-by-word captions could not be burned in")
        self.assertEqual(bad["critic"]["recuts"], 0)  # unfixable: no pointless re-render
        self.assertFalse(next(c for c in out["clips"] if c is not bad)["hidden"])
        self.assertEqual(renders, 2)

    def test_a_slow_opening_is_recut_one_sentence_later_and_shown(self):
        raw = {"clips": [{"from": 0, "to": 2, "hook": "h", "caption": "c", "strength": 8}]}
        out, renders = self.run_job(asker(raw), slow_first=True)
        clip = out["clips"][0]
        self.assertFalse(clip["hidden"])
        self.assertEqual(clip["critic"]["recuts"], 1)
        self.assertGreater(clip["start_s"], 7.0)  # sentence 1 starts at 7.2 s
        self.assertEqual(renders, 2)


if __name__ == "__main__":
    unittest.main()
