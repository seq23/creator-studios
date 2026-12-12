"""A marked TEST run of the clipping job through the real job path (scripts/clipping-test-run.mjs drives it).

It is jobs/clipping.py's own job (Job.from_env, the signed spec from the Worker, yt-dlp intake, whisper,
framing, karaoke captions, the critic, uploads through the Worker, the signed result the Worker applies and
puts through Do it for me's gates), with ONE difference: the moments come from the self-test's stand-in
picker (jobs/selftest_clipping.py stand_in), because a pull-request runner has no model key. The model's
own picking is pinned by jobs/tests/test_clipping.py.

Two refusals, before anything is cut, so this runner can never touch a live studio or a real brand:
  - the Worker must be on this machine (127.0.0.1 or localhost): a live studio's address is refused
    before a single call is made;
  - the campaign's name AND its rules must both say TEST (a real campaign is refused, reported to the
    Worker as a failed job, and nothing is cut).
"""
from __future__ import annotations

import os
import re
import sys
from pathlib import Path
from typing import Any
from urllib.parse import urlsplit

sys.path.insert(0, str(Path(__file__).resolve().parent))
import clipping as CL  # noqa: E402
import selftest_clipping as ST  # noqa: E402
from common import WORK, Job, log, run, upload_output  # noqa: E402

LOCAL_HOSTS = {"127.0.0.1", "localhost", "::1"}
TEST_WORD = re.compile(r"\bTEST\b")  # the safety word, in capitals, as its own word (a pinned safety text)


def worker_refusal(worker_url: str | None) -> str | None:
    """Why this Worker may not be used by a TEST run (None = it may): only one on this machine."""
    try:
        host = urlsplit(str(worker_url or "")).hostname
    except ValueError:
        host = None
    return None if host in LOCAL_HOSTS else "TEST_REFUSED: the TEST run only talks to a Worker on this machine (127.0.0.1)"


def campaign_refusal(spec: dict[str, Any]) -> str | None:
    """Why this campaign may not be cut by a TEST run (None = it may): its name and its rules both say TEST."""
    camp = (spec or {}).get("campaign") or {}
    if not TEST_WORD.search(str(camp.get("name") or "")) or not TEST_WORD.search(str(camp.get("rules_text") or "")):
        return "TEST_REFUSED: the campaign's name and rules must both say TEST"
    return None


def main(job: Job, spec: dict[str, Any]) -> dict[str, Any]:
    refused = campaign_refusal(spec)
    if refused:
        raise RuntimeError(refused)  # run() reports it to the Worker as a failed job; nothing is cut
    work = WORK / "clipping-test"
    work.mkdir(parents=True, exist_ok=True)
    heavy = CL.ensure_tools()
    picked: dict[str, Any] = {}
    out = CL.cut_campaign(spec, work, fetch=CL.intake, heavy=heavy, upload=upload_output, ask=ST.stand_in(picked), vision=CL.vision_check(spec.get("llm_key"), work), progress=job.progress)
    log("clipping_test_run.done", clips=len(out["clips"]), shown=sum(1 for c in out["clips"] if not c["hidden"]), picker_asked=picked.get("asked", 0), stops=len(out["stops"]))
    return out


if __name__ == "__main__":
    why = worker_refusal(os.environ.get("WORKER_URL"))
    if why:
        log("clipping_test_run.refused", why="worker_not_local")
        sys.exit(2)
    run(main)
