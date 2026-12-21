"""Creator Studio rebuild phase 6: one named $0 model per job (upgrade pinnedModels, shared/models.json).
A studio without the upgrade keeps the old ladder exactly. With it: Gemini Flash first only when the
studio has its own key, then the pinned OpenRouter models (never openrouter/free), then the pinned
Workers AI model; frames go as separate pictures; her Brand examples reach the caption prompt."""
from __future__ import annotations

import io
import json
import sys
import tempfile
import unittest
import urllib.error
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

import ai as A  # noqa: E402
import common as C  # noqa: E402
import plan as P  # noqa: E402
import see as S  # noqa: E402

TABLE = json.loads((Path(__file__).resolve().parents[2] / "shared" / "models.json").read_text())


def payload(model: str) -> dict:
    return {"model": model, "messages": [{"role": "user", "content": "hi"}], "max_tokens": 50, "provider": {"sort": "price"}}


def http_error(code: int) -> urllib.error.HTTPError:
    return urllib.error.HTTPError("https://x", code, "x", {}, io.BytesIO(b"{}"))  # type: ignore[arg-type]


class Recorder:
    def __init__(self, answers):
        self.models: list[str] = []
        self.answers = list(answers)

    def __call__(self, key, body, timeout=0, usable=None):
        self.models.append(body["model"])
        a = self.answers.pop(0) if self.answers else None
        if isinstance(a, Exception):
            raise a
        return a, {}


class PinnedBase(unittest.TestCase):
    def setUp(self) -> None:
        A.reset()
        C.set_ai_models(None)

    def tearDown(self) -> None:
        C.set_ai_models(None)
        A.reset()


class SpecTest(PinnedBase):
    def test_only_a_literal_pinned_true_turns_it_on_and_the_key_needs_it(self):
        for spec in (None, {}, {"ai_models": "yes"}, {"ai_models": {"pinned": "true"}}, {"gemini_key": "k"}):
            C.set_ai_models(spec)
            self.assertFalse(A.pinned(), spec)
            self.assertIsNone(C.AI_MODELS["gemini_key"], spec)
        C.set_ai_models({"ai_models": {"pinned": True}, "gemini_key": "   "})
        self.assertTrue(A.pinned())
        self.assertIsNone(C.AI_MODELS["gemini_key"])
        C.set_ai_models({"ai_models": {"pinned": True}, "gemini_key": "AIza-test"})
        self.assertEqual(C.AI_MODELS["gemini_key"], "AIza-test")

    def test_the_jobs_read_the_same_table_as_the_worker(self):
        self.assertEqual(A.MODELS, TABLE)
        self.assertEqual(A.job_of("vision"), "frames")
        self.assertEqual(A.job_of("text"), "words")
        self.assertEqual(A.job_of("something_new"), "words")


class OffTest(PinnedBase):
    def test_every_studio_asks_the_named_models_never_the_typed_one(self):
        """21 Dec 2026: the 'openrouter/free' router was answered by a 1.7B model with no JSON. Whatever
        list a caller still types, the shared table decides, for a studio with or without the upgrade."""
        rec = Recorder([None] * 20)
        cloud_args = []
        gem = []
        A.time.sleep = lambda s: None  # type: ignore[attr-defined]
        out = A.ask_openrouter("k", payload, ["openrouter/free"], "text", usable=lambda s: bool(s), ask=rec, cloud=lambda *a: cloud_args.append(a) or ('{"a":1}', ""), gemini=lambda *a, **k: gem.append(a) or "{}")
        self.assertEqual(rec.models, TABLE["openrouter"]["words"])
        self.assertNotIn("openrouter/free", rec.models)
        self.assertEqual(gem, [])
        self.assertEqual(cloud_args[0][3], "@cf/openai/gpt-oss-120b")  # the Workers AI model is named for every studio too
        self.assertEqual(out, ('{"a":1}', "cloudflare:gpt-oss-120b"))
        self.assertEqual(A.CALLS_BY["gemini"], 0)

    def test_a_gemini_key_without_the_upgrade_is_never_used(self):
        C.set_ai_models({"gemini_key": "AIza-test"})
        gem = []
        A.ask_openrouter("k", payload, ["m"], "text", usable=None, ask=lambda *a, **k: ("{}", {}), gemini=lambda *a, **k: gem.append(a) or "{}")
        self.assertEqual(gem, [])


class PinnedTest(PinnedBase):
    def test_no_key_skips_gemini_and_asks_the_pinned_words_models_then_the_pinned_workers_ai_model(self):
        C.set_ai_models({"ai_models": {"pinned": True}})
        rec = Recorder([http_error(503), http_error(503)])
        gem, cloud_args = [], []
        A.time.sleep = lambda s: None  # type: ignore[attr-defined]
        out = A.ask_openrouter("k", payload, ["openrouter/free"], "text", usable=lambda s: bool(s), ask=rec, cloud=lambda *a: cloud_args.append(a) or ('{"a":1}', ""), gemini=lambda *a, **k: gem.append(a) or "{}")
        self.assertEqual(gem, [])
        self.assertEqual(rec.models, TABLE["openrouter"]["words"])
        self.assertNotIn("openrouter/free", rec.models)
        self.assertEqual(cloud_args[0][3], "@cf/openai/gpt-oss-120b")
        self.assertEqual(out, ('{"a":1}', "cloudflare:gpt-oss-120b"))

    def test_frames_use_the_frames_ladder(self):
        C.set_ai_models({"ai_models": {"pinned": True}})
        rec = Recorder(['{"shots":[]}'])
        out = A.ask_openrouter("k", payload, ["whatever:free"], "vision", ask=rec)
        self.assertEqual(rec.models, [TABLE["openrouter"]["frames"][0]])
        self.assertEqual(out[1], TABLE["openrouter"]["frames"][0])
        self.assertEqual(A.cloudflare_model("critic"), "@cf/google/gemma-4-26b-a4b-it")

    def test_with_a_key_gemini_answers_first_and_openrouter_is_not_touched(self):
        C.set_ai_models({"ai_models": {"pinned": True}, "gemini_key": "AIza-test"})
        seen = []
        rec = Recorder([])
        out = A.ask_openrouter("k", payload, ["m"], "text", ask=rec, gemini=lambda key, body, timeout=0: seen.append((key, body["model"])) or '{"hook":"x"}')
        self.assertEqual(out, ('{"hook":"x"}', "gemini:gemini-3.8-flash"))
        self.assertEqual(seen, [("AIza-test", "gemini-3.8-flash")])
        self.assertEqual(rec.models, [])
        self.assertEqual((A.CALLS_BY["gemini"], A.CALLS_BY["openrouter"]), (1, 0))

    def test_a_refused_or_limited_gemini_stops_for_the_job_and_the_ladder_carries_on(self):
        C.set_ai_models({"ai_models": {"pinned": True}, "gemini_key": "AIza-test"})
        calls = []

        def gem(key, body, timeout=0):
            calls.append(1)
            raise http_error(429)

        rec = Recorder(['{"a":1}', '{"b":2}'])
        self.assertEqual(A.ask_openrouter("k", payload, ["m"], "text", ask=rec, gemini=gem)[0], '{"a":1}')
        self.assertTrue(A.STATE["gemini_out"])
        self.assertEqual(A.ask_openrouter("k", payload, ["m"], "text", ask=rec, gemini=gem)[0], '{"b":2}')
        self.assertEqual(len(calls), 1)
        self.assertEqual(A.CALLS_BY["gemini_failed"], 1)

    def test_an_unusable_gemini_answer_falls_through_without_stopping_gemini(self):
        C.set_ai_models({"ai_models": {"pinned": True}, "gemini_key": "AIza-test"})
        rec = Recorder(['{"a":1}'])
        out = A.ask_openrouter("k", payload, ["m"], "text", ask=rec, gemini=lambda *a, **k: "no json here")
        self.assertEqual(out[0], '{"a":1}')
        self.assertFalse(A.STATE["gemini_out"])

    def test_reset_clears_the_gemini_breaker(self):
        A.STATE["gemini_out"] = True
        A.CALLS_BY["gemini"] = 3
        A.reset()
        self.assertFalse(A.STATE["gemini_out"])
        self.assertEqual(A.CALLS_BY["gemini"], 0)


class GeminiCallTest(PinnedBase):
    def test_the_payload_keeps_only_chat_fields_and_the_key_goes_in_the_header(self):
        seen = {}

        class Res:
            def __init__(self, data: bytes):
                self.b = io.BytesIO(data)

            def read(self, n=-1):
                return self.b.read(n)

            def __enter__(self):
                return self

            def __exit__(self, *a):
                return False

        def urlopen(req, timeout=0):
            seen["url"] = req.full_url
            seen["auth"] = req.get_header("Authorization")
            seen["body"] = json.loads(req.data.decode())
            return Res(json.dumps({"choices": [{"message": {"content": "hello"}}]}).encode())

        real = C.urllib.request.urlopen
        C.urllib.request.urlopen = urlopen  # type: ignore[assignment]
        try:
            self.assertEqual(C.gemini_content("AIza-test", {**payload("gemini-3.8-flash"), "response_format": {"type": "json_object"}}), "hello")
        finally:
            C.urllib.request.urlopen = real  # type: ignore[assignment]
        self.assertEqual(seen["url"], "https://generativelanguage.googleapis.com/v1beta/openai/chat/completions")
        self.assertEqual(seen["auth"], "Bearer AIza-test")
        self.assertEqual(sorted(seen["body"]), ["max_tokens", "messages", "model", "response_format"])


class FramesTest(PinnedBase):
    def test_a_pinned_studio_sends_each_frame_as_its_own_picture(self):
        C.set_ai_models({"ai_models": {"pinned": True}})
        with tempfile.TemporaryDirectory() as d:
            frames = []
            for i in range(4):
                p = Path(d) / f"f_{i:03d}.jpg"
                p.write_bytes(b"\xff\xd8\xff" + bytes([i]))
                frames.append(p)
            sent = []
            real = A.ask_openrouter

            def fake(key, payload_for, models, kind, *a, **k):
                sent.append(payload_for("google/gemma-4-26b-a4b-it:free"))
                return '{"shots":[]}', "gemini:gemini-3.8-flash"

            A.ask_openrouter = fake  # type: ignore[assignment]
            try:
                answer, tag = S.ask_vision("k", S.FRAMES_SYSTEM, "q", frames, "vision", local=False)
            finally:
                A.ask_openrouter = real  # type: ignore[assignment]
        parts = sent[0]["messages"][1]["content"]
        self.assertEqual([p["type"] for p in parts], ["text"] + ["image_url"] * 4)
        self.assertEqual(answer, {"shots": []})
        self.assertEqual(tag, "gemini:gemini-3.8-flash")
        self.assertIn("one picture per frame", S.FRAMES_SYSTEM)
        self.assertNotIn("grid", S.FRAMES_SYSTEM.split(".")[0])
        self.assertEqual(S.provider_tag("nvidia/nemotron-3.5-super-vl:free"), "openrouter:nvidia/nemotron-3.5-super-vl:free")
        self.assertEqual(S.provider_tag("cloudflare:gemma-4-26b-a4b-it"), "cloudflare:gemma-4-26b-a4b-it")


class BrandExamplesTest(unittest.TestCase):
    def test_her_brand_examples_reach_the_caption_prompt_only_when_sent(self):
        withe = json.loads(P.copy_prompt([], {"voice": "warm", "brand_examples": "the slow reveal video, because it builds"}))
        self.assertEqual(withe["brand_examples_she_likes"], "the slow reveal video, because it builds")
        without = json.loads(P.copy_prompt([], {"voice": "warm"}))
        self.assertNotIn("brand_examples_she_likes", without)


if __name__ == "__main__":
    unittest.main()
