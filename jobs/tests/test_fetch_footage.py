"""fetch-footage.sh (the long-video self-test's download): parts side by side, a quiet connection dropped and
resumed, a wrong size or a missed deadline refused with a plain line, never a silent hour of waiting.
Runs the real script against a small local server that can cut a connection or go quiet."""
from __future__ import annotations

import http.server
import os
import shutil
import subprocess
import tempfile
import threading
import time
import unittest
from pathlib import Path

SCRIPT = Path(__file__).resolve().parents[2] / ".github" / "scripts" / "fetch-footage.sh"
DATA = bytes((i * 7 + i // 251) % 256 for i in range(600_000))


class Server:
    def __init__(self, behaviour: str = "ok") -> None:
        self.behaviour, self.seen, self.faults = behaviour, {}, 0
        outer = self

        class H(http.server.BaseHTTPRequestHandler):
            def log_message(self, *a) -> None:  # noqa: D102
                pass

            def do_GET(self) -> None:  # noqa: N802
                rng = self.headers.get("Range", "bytes=0-")
                a, _, b = rng.split("=")[1].partition("-")
                a, b = int(a), int(b) if b else len(DATA) - 1
                outer.seen[a] = outer.seen.get(a, 0) + 1
                first = outer.faults < 4  # one fault for each of the four parts, then the server behaves
                if first and outer.behaviour in ("cut", "quiet"):
                    outer.faults += 1
                body = DATA[a:b + 1]
                if outer.behaviour == "norange":  # a server that ignores Range sends the whole file every time
                    self.send_response(200)
                    self.send_header("Content-Length", str(len(DATA)))
                    self.end_headers()
                    self.wfile.write(DATA)
                    return
                self.send_response(206)
                self.send_header("Content-Length", str(len(body)))
                self.send_header("Content-Range", f"bytes {a}-{b}/{len(DATA)}")
                self.end_headers()
                try:
                    if outer.behaviour == "cut" and first:  # half the part, then the connection drops
                        self.wfile.write(body[: len(body) // 2])
                        self.wfile.flush()
                        self.connection.close()
                        return
                    if outer.behaviour == "quiet" and first:  # a few bytes, then silence for a long time
                        self.wfile.write(body[:10])
                        self.wfile.flush()
                        time.sleep(30)
                        return
                    if outer.behaviour == "never":
                        time.sleep(30)
                        return
                    self.wfile.write(body)
                except OSError:
                    pass

        self.httpd = http.server.ThreadingHTTPServer(("127.0.0.1", 0), H)
        self.url = f"http://127.0.0.1:{self.httpd.server_address[1]}/f.mp4"
        threading.Thread(target=self.httpd.serve_forever, daemon=True).start()

    def close(self) -> None:
        self.httpd.shutdown()


class FetchFootage(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = Path(tempfile.mkdtemp())
        self.addCleanup(shutil.rmtree, self.tmp, True)

    def run_script(self, behaviour: str, want: int = len(DATA), **env: str) -> tuple[int, str, Path]:
        srv = Server(behaviour)
        self.addCleanup(srv.close)
        dest = self.tmp / "footage.mp4"
        p = subprocess.run(["bash", str(SCRIPT), srv.url, str(want), str(dest)], capture_output=True, text=True, timeout=120,
                           env={**os.environ, "FETCH_PARTS": "4", "FETCH_SPEED_TIME_S": "2", "FETCH_MAX_TIME_S": "20", "FETCH_BACKOFF_S": "0", **env})
        return p.returncode, p.stdout + p.stderr, dest

    def test_the_parts_come_together_as_the_exact_file(self) -> None:
        rc, out, dest = self.run_script("ok")
        self.assertEqual(0, rc, out)
        self.assertEqual(DATA, dest.read_bytes())
        self.assertTrue((self.tmp / "footage.seconds").exists())
        self.assertFalse((self.tmp / ".fetch-parts").exists(), "no part is left on the runner's disk")

    def test_a_connection_that_drops_is_resumed_not_started_over(self) -> None:
        rc, out, dest = self.run_script("cut")
        self.assertEqual(0, rc, out)
        self.assertEqual(DATA, dest.read_bytes())

    def test_a_connection_that_goes_quiet_is_dropped_and_resumed(self) -> None:
        t = time.monotonic()
        rc, out, dest = self.run_script("quiet")
        self.assertEqual(0, rc, out)
        self.assertEqual(DATA, dest.read_bytes())
        self.assertLess(time.monotonic() - t, 20, "it did not wait the quiet connection out")

    def test_a_server_that_never_answers_ends_at_the_deadline_with_a_plain_line(self) -> None:
        rc, out, _dest = self.run_script("never", FETCH_DEADLINE_S="6")
        self.assertNotEqual(0, rc, "a fetch that got nothing never reads as done")
        self.assertIn("footage.fetch_failed", out)

    def test_a_server_that_ignores_the_range_never_gives_a_file_of_the_wrong_size(self) -> None:
        rc, out, _dest = self.run_script("norange")
        self.assertNotEqual(0, rc, out)
        self.assertIn("footage.size_wrong", out)

    def test_a_file_of_the_wrong_size_is_refused(self) -> None:
        rc, out, _dest = self.run_script("ok", want=len(DATA) + 5)
        self.assertNotEqual(0, rc, out)


if __name__ == "__main__":
    unittest.main()
