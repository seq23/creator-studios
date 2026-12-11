"""The TEST run's two refusals (jobs/clipping_test_run.py): never a live studio, never a real campaign."""
from __future__ import annotations

import os
import subprocess
import sys
import unittest
from pathlib import Path

JOBS = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(JOBS))
import clipping_test_run as T  # noqa: E402

TEST_SPEC = {"campaign": {"id": "cmp_1", "name": "TEST campaign: NASA STS-135 (public domain)", "rules_text": "TEST campaign. Clips 15 to 60 seconds."}}


class WorkerRefusal(unittest.TestCase):
    def test_only_a_worker_on_this_machine(self) -> None:
        for ok in ("http://127.0.0.1:8931", "http://localhost:8787/", "http://[::1]:8787"):
            self.assertIsNone(T.worker_refusal(ok), ok)
        for bad in ("https://clips-studio.spryexecutiveos.com", "https://hadiyahstudio.seq-taylor.workers.dev", "http://127.0.0.1.evil.example", "", None, "not a url"):
            self.assertIsNotNone(T.worker_refusal(bad), bad)

    def test_a_live_worker_is_refused_before_any_call(self) -> None:
        env = {**os.environ, "WORKER_URL": "https://clips-studio.spryexecutiveos.com", "JOB_ID": "job_x", "JOB_NONCE": "n", "JOB_SHARED_SECRET": "s"}
        r = subprocess.run([sys.executable, str(JOBS / "clipping_test_run.py")], env=env, capture_output=True, text=True, timeout=60)
        self.assertEqual(r.returncode, 2)
        self.assertIn("clipping_test_run.refused", r.stdout + r.stderr)


class CampaignRefusal(unittest.TestCase):
    def test_name_and_rules_must_both_say_test(self) -> None:
        self.assertIsNone(T.campaign_refusal(TEST_SPEC))
        no_name = {"campaign": {**TEST_SPEC["campaign"], "name": "Brand X launch"}}
        no_rules = {"campaign": {**TEST_SPEC["campaign"], "rules_text": "Clips 15 to 60 seconds. Tag @brandx."}}
        lower = {"campaign": {"name": "test campaign", "rules_text": "test rules"}}
        inside = {"campaign": {"name": "LATEST drop", "rules_text": "CONTEST rules"}}
        for spec in (no_name, no_rules, lower, inside, {}, {"campaign": None}):
            self.assertIsNotNone(T.campaign_refusal(spec), spec)

    def test_main_refuses_a_real_campaign_before_cutting(self) -> None:
        cut = []
        real = T.CL.cut_campaign
        T.CL.cut_campaign = lambda *a, **k: cut.append(1)  # type: ignore[assignment]
        try:
            with self.assertRaisesRegex(RuntimeError, "TEST_REFUSED"):
                T.main(None, {"campaign": {"name": "Brand X launch", "rules_text": "Tag @brandx."}})  # type: ignore[arg-type]
        finally:
            T.CL.cut_campaign = real  # type: ignore[assignment]
        self.assertEqual(cut, [])


if __name__ == "__main__":
    unittest.main()
