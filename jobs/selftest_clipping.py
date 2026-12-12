"""Self-test of the clipping cutter (jobs/clipping.py) on real media, no secrets, never the Worker.

Default: TEST footage made here (a spoken TEST script over a 1280x720 card) is served on 127.0.0.1 and
taken in through yt-dlp, then cut for real: whisper words, sentence edges, framing, karaoke captions
burned with libass, the rules critic. Moments come from a STAND-IN picker (whole sentences, ~25 s),
because a pull request has no model key; the model's own reading is pinned by
jobs/tests/test_clipping.py. A second run with no model must make no clip (MODEL_UNAVAILABLE).

--sample URL: the same on a public-domain video (a marked TEST run), its clips kept in --out, and at
least one must be framed on a face (face track or two-speaker stack): the face path proven on real people.

Exit 1 with the failed checks listed; never exit 0 having checked nothing.
"""
from __future__ import annotations

import argparse
import functools
import http.server
import json
import shutil
import subprocess
import sys
import threading
from pathlib import Path
from tempfile import TemporaryDirectory

sys.path.insert(0, str(Path(__file__).resolve().parent))
import clipping as CL  # noqa: E402
import cut as K  # noqa: E402
import looks as L  # noqa: E402
from common import log  # noqa: E402

SCRIPT = (
    "This is a TEST video for the clipping self test. Nobody here is real and nothing here is for sale. "
    "Here is the first idea. Short clips win when the first two seconds grab you. "
    "Most people scroll past a slow start. So every clip should open on its strongest line. "
    "Here is the second idea. Captions matter because most people watch with the sound off. "
    "Word by word captions keep the eye on the screen. They should never cover the speaker's face. "
    "Here is the third idea. A clip must never stop in the middle of a word. "
    "Cutting on a full sentence sounds natural. Cutting mid word sounds broken. "
    "Here is the fourth idea. The frame should follow the person who is talking. "
    "A wide shot shows the whole picture when nobody is on camera. "
    "Here is the fifth idea. A clip that fails a check is cut again. "
    "If it still fails, it is held back with the reason in plain words. "
    "Here is the sixth idea. Five good clips from one long video is the goal. "
    "Each one stands on its own and ends on a complete thought. "
    "Here is the seventh idea. Every clip is a draft until a person approves it. "
    "Nothing is ever posted by itself. This is the end of the TEST video. Thank you for watching this TEST."
)


def stand_in(sents_hint: dict, target_s: float = 24.0):
    """The picker a PR run uses instead of the model: runs of whole sentences of about target_s,
    spread through the video. Labelled TEST; the real picker is the model (find_moments)."""

    def ask(_key, payload_for, models, kind, **_):
        user = payload_for(models[0])["messages"][1]["content"]
        rows = []
        for line in user.split("Transcript:\n", 1)[1].splitlines():
            if line.startswith("["):
                i = int(line[1 : line.index("]")])
                t = float(line[line.index("(") + 1 : line.index(")")])
                rows.append((i, t))
        want = int(user.split("Pick up to ", 1)[1].split(" ", 1)[0])
        runs, k = [], 0
        while k < len(rows) - 1:
            j = k
            while j + 1 < len(rows) and rows[j + 1][1] - rows[k][1] < target_s:
                j += 1
            runs.append((rows[k][0], rows[j][0]))
            k = j + 1
        step = max(1, len(runs) // max(1, want))
        clips = [{"from": a, "to": b, "hook": f"TEST clip {n + 1}", "caption": "TEST clip from the self-test", "strength": 6} for n, (a, b) in enumerate(runs[::step][:want])]
        sents_hint["asked"] = sents_hint.get("asked", 0) + 1
        return json.dumps({"clips": clips}), "stand-in"

    return ask


def no_model(*_a, **_k):
    return None, ""


def make_test_video(dest: Path, work: Path) -> None:
    wav = work / "speech.wav"
    if shutil.which("say"):
        subprocess.run(["say", "-o", str(wav.with_suffix(".aiff")), SCRIPT], check=True, capture_output=True, timeout=300)
        K.ffmpeg(["-i", str(wav.with_suffix(".aiff")), "-ar", "48000", str(wav)])
    else:
        subprocess.run(["espeak-ng", "-s", "150", "-w", str(wav), SCRIPT], check=True, capture_output=True, timeout=300)
    one = work / "speech1.wav"
    wav.rename(one)
    # Three times over (about 3-6 minutes, by voice): a long video gives the picker room for 5+ clips.
    K.ffmpeg(["-stream_loop", "2", "-i", str(one), "-c", "copy", str(wav)])
    dur = K.probe(wav)["duration"]
    K.ffmpeg([
        "-f", "lavfi", "-i", f"testsrc2=s=1280x720:r=30:d={dur:.2f}", "-i", str(wav),
        "-vf", "drawbox=x=0:y=300:w=iw:h=120:color=black@0.6:t=fill",
        "-c:v", "libx264", "-preset", "veryfast", "-pix_fmt", "yuv420p", "-c:a", "aac", "-shortest", str(dest),
    ])


def serve(folder: Path) -> tuple[str, http.server.ThreadingHTTPServer]:
    handler = functools.partial(http.server.SimpleHTTPRequestHandler, directory=str(folder))
    handler.log_message = lambda *a, **k: None  # type: ignore[assignment]
    srv = http.server.ThreadingHTTPServer(("127.0.0.1", 0), handler)
    srv.handle_error = lambda *a: None  # type: ignore[method-assign]  (yt-dlp closing a probe early is not a failure)
    threading.Thread(target=srv.serve_forever, daemon=True).start()
    return f"http://127.0.0.1:{srv.server_address[1]}", srv


def check_clips(out: dict, kept: Path, words_of: dict, problems: list[str], lo: float, hi: float) -> None:
    clips = out["clips"]
    shown = [c for c in clips if not c["hidden"]]
    if len(shown) < 5:
        problems.append(f"only {len(shown)} clips passed (want 5+): {[c['hidden_reason'] for c in clips if c['hidden']]}")
    words = words_of.get("words") or []
    for c in clips:
        mp4 = kept / f"{c['id']}.mp4"
        if not mp4.exists() or not (kept / f"{c['id']}.jpg").exists():
            problems.append(f"{c['id']}: file not uploaded")
            continue
        info = K.probe(mp4)
        if (info["width"], info["height"]) != (K.OUT_W, K.OUT_H):
            problems.append(f"{c['id']}: {info['width']}x{info['height']}, not 9:16 1080x1920")
        if not (lo - 0.5 <= info["duration"] <= hi + 0.5):
            problems.append(f"{c['id']}: {info['duration']:.1f}s outside {lo}-{hi}")
        if not info["has_audio"]:
            problems.append(f"{c['id']}: no sound")
        if c["subtitles"] != "burned":
            problems.append(f"{c['id']}: captions {c['subtitles']}, not burned")
        if CL.inside_word(c["start_s"], words) or CL.inside_word(c["end_s"], words):
            problems.append(f"{c['id']}: starts or ends inside a word")


def run_once(url: str, work: Path, kept: Path, ask, allow_local: bool) -> tuple[dict, dict]:
    words_of: dict = {}
    real = K.transcribe

    def transcribe(wav, ok):
        t = real(wav, ok)
        words_of["words"] = t.words
        return t

    K.transcribe = transcribe
    heavy = CL.ensure_tools()

    def upload(src: Path, key: str, _ct: str) -> None:
        shutil.copy(src, kept / Path(key).name)

    try:
        out = CL.cut_campaign(
            {"job_id": "selftest", "campaign": {"id": "cmp_test", "source_url": url, "rules_text": "TEST campaign: clips 15 to 60 seconds."}, "clip_target": 6},
            work, fetch=lambda u, w: CL.intake(u, w, allow_local=allow_local), heavy=heavy, upload=upload, ask=ask, vision=None,
        )
    finally:
        K.transcribe = real
    return out, words_of | {"heavy": heavy}


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--sample", help="a public-domain video link (TEST run)")
    ap.add_argument("--out", default="clipping-selftest-out")
    ap.add_argument("--require-heavy", action="store_true")
    a = ap.parse_args()
    problems: list[str] = []
    kept = Path(a.out).resolve()
    kept.mkdir(parents=True, exist_ok=True)
    if not K.ffmpeg_has_filter("subtitles"):
        problems.append("this ffmpeg has no libass: captions cannot be burned")
    with TemporaryDirectory() as d:
        work = Path(d)
        srv = None
        if a.sample:
            url, local = a.sample, False
        else:
            media = work / "media"
            media.mkdir()
            make_test_video(media / "test-video.mp4", work)
            base, srv = serve(media)
            url, local = f"{base}/test-video.mp4", True
        hint: dict = {}
        out, seen = run_once(url, work / "run", kept, stand_in(hint), local)
        if a.require_heavy and not (seen["heavy"].get("whisper") and seen["heavy"].get("mediapipe")):
            problems.append(f"heavy tools missing: {seen['heavy']}")
        if out["stops"]:
            problems.append(f"stopped: {out['stops']}")
        if not hint.get("asked"):
            problems.append("the moment picker was never asked")
        check_clips(out, kept, seen, problems, 15, 60)
        layouts = sorted({c["layout"] for c in out["clips"]})
        if a.sample and not ({"face", "stack"} & set(layouts)):
            problems.append(f"no clip was framed on a face in a video of people (layouts: {layouts})")
        if not a.sample:
            # The outage: no model answering makes no clip and says why.
            dark, _ = run_once(url, work / "dark", work, no_model, local)
            if dark["clips"] or [s["stop"] for s in dark["stops"]] != ["MODEL_UNAVAILABLE"]:
                problems.append(f"no model still made clips or no MODEL_UNAVAILABLE stop: {dark['stops']}")
        if srv:
            srv.shutdown()
    summary = {
        "clips": len(out["clips"]),
        "shown": sum(1 for c in out["clips"] if not c["hidden"]),
        "layouts": [c["layout"] for c in out["clips"]],
        "recuts": [c["critic"]["recuts"] for c in out["clips"]],
        "hidden": [c["hidden_reason"] for c in out["clips"] if c["hidden"]],
        "out": str(kept),
    }
    (kept / "summary.json").write_text(json.dumps({**summary, "result": out}, indent=1))
    log("selftest.clipping", ok=not problems, **{k: v for k, v in summary.items() if k != "hidden"}, held=len(summary["hidden"]))
    for p in problems:
        log("selftest.fail", problem=p)
    return 1 if problems else 0


if __name__ == "__main__":
    sys.exit(main())
