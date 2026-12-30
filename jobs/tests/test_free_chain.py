"""Root fix B (21 Dec 2026): the free AI chain answers for every studio. Named OpenRouter free models
(one list, shared/models.json) -> Workers AI -> an open model on the runner's CPU. Reasoning models are
told not to think (or given room to), a dead model is skipped for the job, a refusal says why, and the
chain ends in the local floor, never in a guess."""
from __future__ import annotations

import io
import json
import sys
import unittest
import urllib.error
from pathlib import Path
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

import ai as A  # noqa: E402
import common as C  # noqa: E402

WORDS = A.MODELS["openrouter"]["words"]


def payload(model: str) -> dict:
    return {"model": model, "messages": [{"role": "user", "content": "hi"}], "max_tokens": 200}


def http(code: int, body: str = "{}") -> urllib.error.HTTPError:
    return urllib.error.HTTPError("https://x", code, "x", {}, io.BytesIO(body.encode()))  # type: ignore[arg-type]


class Base(unittest.TestCase):
    def setUp(self) -> None:
        A.reset()
        C.set_ai_models(None)
        self.addCleanup(A.reset)
        mock.patch.object(A.time, "sleep", lambda *_: None).start()
        self.addCleanup(mock.patch.stopall)


class TableTest(Base):
    def test_no_typed_model_is_in_the_table_or_the_free_router(self):
        for job in ("words", "frames"):
            self.assertGreaterEqual(len(A.MODELS["openrouter"][job]), 3, job)
            for m in A.MODELS["openrouter"][job]:
                self.assertTrue(m.endswith(":free"), m)
                self.assertNotEqual(m, "openrouter/free")
        self.assertEqual(A.models_for("text", ["openrouter/free"]), WORDS)

    def test_a_dead_model_is_not_in_the_table(self):
        # nemotron-3-ultra answered 404 (function gone) on 21 Dec 2026
        self.assertFalse([m for m in WORDS if "ultra" in m])


class TuneTest(Base):
    def test_a_model_that_can_stop_thinking_is_told_to(self):
        body = A.tuned(WORDS[0], payload(WORDS[0]))
        self.assertEqual(body["reasoning"], {"effort": "none"})
        self.assertEqual(body["max_tokens"], 200)

    def test_a_model_that_must_think_gets_room_and_no_effort_none(self):
        m = A.MODELS["reasoning"]["mandatory"][0]
        body = A.tuned(m, {**payload(m), "reasoning": {"effort": "none"}})
        self.assertGreaterEqual(body["max_tokens"], A.MODELS["reasoning"]["mandatoryTokenFloor"])
        self.assertNotIn("reasoning", body)

    def test_the_callers_payload_is_not_changed(self):
        p = payload(WORDS[0])
        A.tuned(WORDS[0], p)
        self.assertNotIn("reasoning", p)

    def test_every_mandatory_model_is_in_the_table_or_harmless(self):
        for m in A.MODELS["reasoning"]["mandatory"]:
            self.assertTrue(m.endswith(":free"), m)


class WhyTest(Base):
    def test_a_400_says_what_the_provider_said_and_never_a_key(self):
        why = A.provider_why(400, json.dumps({"error": {"message": "Bad param sk-or-v1-abcdef123456 here", "metadata": {"provider_name": "Venice"}}}))
        self.assertEqual(why["why"], "bad_request")
        self.assertEqual(why["upstream_provider"], "Venice")
        self.assertNotIn("sk-or", why["detail"])

    def test_a_body_that_is_not_json_still_gives_a_class(self):
        self.assertEqual(A.provider_why(500, "<html>")["why"], "server")
        self.assertEqual(A.provider_why(404, "")["why"], "model_gone")
        self.assertEqual(A.provider_why("timeout", "")["why"], "failed")


class ChainTest(Base):
    def run_chain(self, ask, kind="text", **kw):
        return A.ask_openrouter("k", payload, ["openrouter/free"], kind, usable=lambda s: s.startswith("{"), ask=ask, **kw)

    def test_a_gone_model_is_asked_once_for_the_job_then_skipped(self):
        seen = []

        def ask(key, body, timeout=0, usable=None):
            seen.append(body["model"])
            if body["model"] == WORDS[0]:
                raise http(404)
            return '{"a":1}', {}

        self.assertEqual(self.run_chain(ask), ('{"a":1}', WORDS[1]))
        self.assertEqual(self.run_chain(ask), ('{"a":1}', WORDS[1]))
        self.assertEqual(seen.count(WORDS[0]), 1)

    def test_a_busy_model_is_asked_again_next_call(self):
        seen = []

        def ask(key, body, timeout=0, usable=None):
            seen.append(body["model"])
            if body["model"] == WORDS[0] and len(seen) == 1:
                raise http(429)
            return '{"a":1}', {}

        self.run_chain(ask)
        self.run_chain(ask)
        self.assertEqual(seen.count(WORDS[0]), 2)

    def test_every_named_model_is_tried_before_the_next_layer(self):
        seen, cloud = [], []

        def ask(key, body, timeout=0, usable=None):
            seen.append(body["model"])
            return "no json", {}

        out = self.run_chain(ask, cloud=lambda *a: cloud.append(a) or ('{"w":1}', ""))
        self.assertEqual(seen, WORDS)
        self.assertEqual(out, ('{"w":1}', "cloudflare:gpt-oss-120b"))
        self.assertEqual(cloud[0][3], "@cf/openai/gpt-oss-120b")

    def test_the_model_asked_is_reasoning_off(self):
        bodies = []

        def ask(key, body, timeout=0, usable=None):
            bodies.append(body)
            return '{"a":1}', {}

        self.run_chain(ask)
        self.assertEqual(bodies[0]["reasoning"], {"effort": "none"})

    def test_the_provider_reason_is_logged_on_a_400(self):
        lines = []
        with mock.patch.object(A, "log", lambda ev, **k: lines.append((ev, k))):
            self.run_chain(lambda key, body, timeout=0, usable=None: (_ for _ in ()).throw(http(400, json.dumps({"error": {"message": "reasoning is mandatory"}}))), cloud=lambda *a: (None, "budget_out"))
        bad = [k for ev, k in lines if ev == "ai.call" and k.get("code") == 400]
        self.assertTrue(bad)
        self.assertEqual(bad[0]["why"], "bad_request")
        self.assertIn("mandatory", bad[0]["detail"])


class LocalFloorTest(Base):
    def test_when_every_online_model_fails_the_open_model_on_the_runner_answers(self):
        asked = []
        gen = lambda messages, limit: asked.append((messages, limit)) or '{"campaigns":[]}'  # noqa: E731
        real = A.ask_local_text
        with mock.patch.object(A, "ask_local_text", lambda p, k, u=None: real(p, k, u, generate=gen)):
            out = A.ask_openrouter("k", payload, ["x"], "clip_discover", usable=C.json_object_in, ask=lambda *a, **k: ("no", {}), cloud=lambda *a: (None, "budget_out"))
        self.assertEqual(out[0], '{"campaigns":[]}')
        self.assertTrue(out[1].startswith("local:"))
        self.assertEqual(A.CALLS_BY["local_text"], 1)
        self.assertEqual(asked[0][0], [{"role": "user", "content": "hi"}])

    def test_the_local_answer_is_checked_like_any_other(self):
        out = A.ask_local_text(payload("x"), "text", usable=C.json_object_in, generate=lambda m, n: "not json")
        self.assertEqual(out, (None, ""))
        self.assertEqual(A.CALLS_BY["local_text_failed"], 1)

    def test_a_crash_in_the_open_model_is_no_answer_not_an_exception(self):
        def boom(m, n):
            raise MemoryError("x")

        self.assertEqual(A.ask_local_text(payload("x"), "text", generate=boom), (None, ""))

    def test_pictures_are_not_sent_to_the_text_model(self):
        self.assertEqual(A.ask_local_text(payload("x"), "vision", generate=lambda m, n: '{"a":1}'), (None, ""))

    def test_without_text_local_nothing_is_installed(self):
        with mock.patch.dict("os.environ", {"TEXT_LOCAL": ""}), mock.patch.object(A.subprocess, "run") as run:
            self.assertEqual(A.ask_local_text(payload("x"), "text"), (None, ""))
        run.assert_not_called()


if __name__ == "__main__":
    unittest.main()
