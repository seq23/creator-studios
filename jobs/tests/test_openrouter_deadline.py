"""Wall-clock deadline on OpenRouter calls (13 Dec 2026: job-clip_discover #49115703308).

Why: urllib's `timeout` is a per-packet socket inactivity timeout. OpenRouter drips keep-alive
whitespace while a slow free reasoning model thinks, so a single `timeout=150` call sat for
566 seconds across `llm.more_room` retries until GitHub killed the 10-minute runner without a
callback. Both `_post_openrouter` (per-chunk wall-clock read) and `openrouter_content` (one
shared deadline across `llm.more_room` retries) must enforce the caller's deadline so the ladder
falls through to Cloudflare Workers AI or a clean MODEL_UNAVAILABLE stop instead of hanging.
"""
from __future__ import annotations

import http.server
import io
import urllib.error
import json
import sys
import threading
import time
import unittest
from pathlib import Path
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

import ai as A  # noqa: E402
import common as C  # noqa: E402


class _TrickleHandler(http.server.BaseHTTPRequestHandler):
    """Sends chunked keep-alive spaces every 50ms for 1.5s before finishing with JSON."""

    protocol_version = "HTTP/1.1"
    client_disconnected: threading.Event

    def do_POST(self) -> None:  # noqa: N802
        length = int(self.headers.get("Content-Length") or 0)
        if length:
            self.rfile.read(length)
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.send_header("Transfer-Encoding", "chunked")
        self.end_headers()
        try:
            for _ in range(30):
                self.wfile.write(b"1\r\n \r\n")
                self.wfile.flush()
                time.sleep(0.05)
            body = json.dumps({"choices": [{"message": {"content": '{"ok":1}'}, "finish_reason": "stop"}]}).encode()
            self.wfile.write(f"{len(body):x}\r\n".encode() + body + b"\r\n0\r\n\r\n")
            self.wfile.flush()
        except (BrokenPipeError, ConnectionResetError):
            self.client_disconnected.set()

    def log_message(self, format: str, *args: object) -> None:  # noqa: A002
        return


class OpenRouterDeadlineTest(unittest.TestCase):
    def setUp(self) -> None:
        A.reset()
        C.set_openrouter_fallback(None)

    def tearDown(self) -> None:
        A.reset()
        C.set_openrouter_fallback(None)

    def test_provider_metadata_preserves_server_error_fallback(self) -> None:
        error = urllib.error.HTTPError(
            "https://example.invalid", 503, "Unavailable", None,
            io.BytesIO(b'{"error":{"metadata":{"provider_name":"Upstream"}}}'),
        )
        ask = mock.Mock(side_effect=[error, ('{"ok":1}', {})])
        with mock.patch.object(A, "log") as log:
            result = A._ask_openrouter_only(
                "fixture-key", lambda model: {"model": model},
                ["vendor/first", "vendor/second"], "vision", ask=ask,
            )
        self.assertEqual(result, ('{"ok":1}', "vendor/second"))
        self.assertEqual(ask.call_count, 2)
        log.assert_any_call(
            "ai.call", provider="openrouter", kind="vision", ok=False,
            code=503, model="first", why="server", upstream_provider="Upstream",
        )

    def test_trickling_keepalive_response_aborts_at_wall_clock_deadline(self) -> None:
        class Handler(_TrickleHandler):
            client_disconnected = threading.Event()
        server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        try:
            url = f"http://127.0.0.1:{server.server_port}/v1/chat/completions"
            t0 = time.monotonic()
            with mock.patch.object(C, "OPENROUTER_URL", url):
                with self.assertRaises(TimeoutError):
                    C._post_openrouter("sk-test", {"model": "openrouter/free", "messages": []}, timeout=0.25)
            elapsed = time.monotonic() - t0
            self.assertLess(elapsed, 0.9, f"trickling keep-alive bypassed deadline ({elapsed:.2f}s)")
            self.assertTrue(Handler.client_disconnected.wait(1), "deadline must close the trickling connection")
        finally:
            server.shutdown()
            server.server_close()

    def test_more_room_retries_share_one_total_deadline(self) -> None:
        budgets: list[float] = []

        def slow_truncated(key: str, body: dict, timeout: float) -> dict:
            budgets.append(timeout)
            time.sleep(0.18)
            return {"choices": [{"message": {"content": '{"cut":'}, "finish_reason": "length"}]}

        with mock.patch.object(C, "_post_openrouter", side_effect=slow_truncated):
            with self.assertRaises(TimeoutError):
                C.openrouter_content(
                    "sk-test",
                    {"model": "openrouter/free", "messages": [], "max_tokens": 1000},
                    timeout=0.30,
                    usable=C.json_object_in,
                )
        self.assertGreaterEqual(len(budgets), 1)
        self.assertLessEqual(len(budgets), 2, "must not start a third attempt after total deadline expired")
        if len(budgets) == 2:
            self.assertLess(budgets[1], budgets[0], "second attempt must only receive remaining wall-clock budget")

    def test_timeout_falls_through_to_cloudflare_instead_of_hanging(self) -> None:
        cloud_calls: list[tuple] = []

        def fake_cloud(messages, max_tokens, kind, model):
            cloud_calls.append((kind, max_tokens))
            return '{"campaigns":[]}', ""

        with mock.patch.object(C, "_post_openrouter", side_effect=TimeoutError("wall-clock deadline")):
            with mock.patch.object(A.time, "sleep", lambda *_: None):
                text, model = A.ask_openrouter(
                    "sk-test",
                    lambda m: {"model": m, "messages": [{"role": "user", "content": "hi"}], "max_tokens": 2400},
                    ["openrouter/free"],
                    "clip_discover",
                    timeout=0.2,
                    cloud=fake_cloud,
                )
        self.assertEqual((text, model), ('{"campaigns":[]}', "cloudflare:gpt-oss-120b"))
        self.assertEqual(cloud_calls, [("clip_discover", 2400)])


if __name__ == "__main__":
    unittest.main()
