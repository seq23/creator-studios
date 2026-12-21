"""A real long upload through the real cut, on real freely licensed footage, with timings.

    python3 jobs/selftest_longvideo.py --footage <file> --out <dir> [--source <url>] [--licence <text>]

Runs jobs/cut.py cut_dump on one real video the way the runner does (download -> small copy to listen
to and look at -> plan -> each clip cut from the ORIGINAL -> save), with no secrets, no model key and no
Worker. It posts nothing and uploads nowhere: `upload` copies into --out. Written for
.github/workflows/selftest-longvideo.yml (22 Dec 2026 root fix: "a long upload (45+ minutes, 4+ GB)
turns into finished clips"; the weekly run at a lighter size keeps it true).

It records: file size and length, seconds per stage, the longest the disk was filled (peak extra bytes
used on the runner while cutting), the clips made and their lengths, and a SYNC check per clip: the
clip's picture at one second is matched against the original at the times around where the clip says
it came from; the best match must be the stated time (a clip that drifted, or came from the wrong place
in the original, matches somewhere else). Sample frames (clip beside original) go to --out/frames.
Exits non-zero when any check fails. Prints only log() lines (public-repo rule: no file names, no words).
"""
from __future__ import annotations

import json
import shutil
import subprocess
import sys
import tempfile
import threading
import time
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
import cut  # noqa: E402
from common import log  # noqa: E402
from selftest_cut import CLIP_KEYS, STAGES, spec_for  # noqa: E402

SYNC_CLIPS = 3          # clips whose picture is matched to the original
SYNC_SPAN_S = 4.0       # candidate original times: stated time +- this
SYNC_STEP_S = 0.5
GRID = (32, 23)         # the small grey picture matched (the middle band of a 9:16 frame)


class Stages:
    """Seconds spent in each stage the cut reports (the time a stage is first reported to the next one)."""

    def __init__(self) -> None:
        self.t0 = time.monotonic()
        self.marks: list[tuple[str, float]] = []

    def progress(self, step: str, done: int, total: int) -> None:
        if not self.marks or self.marks[-1][0] != step:
            self.marks.append((step, time.monotonic() - self.t0))

    def seconds(self) -> dict[str, float]:
        end = time.monotonic() - self.t0
        out: dict[str, float] = {}
        for i, (step, t) in enumerate(self.marks):
            nxt = self.marks[i + 1][1] if i + 1 < len(self.marks) else end
            out[step] = round(out.get(step, 0.0) + nxt - t, 1)
        return out


class DiskWatch(threading.Thread):
    """Polls the runner's disk once a second; `peak` is the most it was filled beyond where it began."""

    def __init__(self, where: Path) -> None:
        super().__init__(daemon=True)
        self.where, self.stop_flag = where, threading.Event()
        self.base = shutil.disk_usage(where).used
        self.peak = 0

    def run(self) -> None:
        while not self.stop_flag.wait(1.0):
            self.peak = max(self.peak, shutil.disk_usage(self.where).used - self.base)

    def finish(self) -> int:
        self.stop_flag.set()
        self.join(5)
        self.peak = max(self.peak, shutil.disk_usage(self.where).used - self.base)
        return self.peak


def grey(path: Path, t: float, vf: str) -> list[int] | None:
    """The GRID-sized grey picture of `path` at t seconds, through filter vf (None when unreadable)."""
    p = subprocess.run(["ffmpeg", "-hide_banner", "-loglevel", "error", "-nostdin", "-ss", f"{max(0.0, t):.3f}", "-i", str(path), "-vf", f"{vf},scale={GRID[0]}:{GRID[1]},format=gray", "-frames:v", "1", "-f", "rawvideo", "-"], capture_output=True, timeout=300)
    if p.returncode != 0 or len(p.stdout) != GRID[0] * GRID[1]:
        return None
    px = list(p.stdout)
    mean = sum(px) / len(px)
    return [int(v - mean) for v in px]  # brightness-free: a look's tint never decides the match


def distance(a: list[int], b: list[int]) -> float:
    return sum(abs(x - y) for x, y in zip(a, b)) / len(a)


# The same middle band of a 9:16 picture: a clip is that crop of the original, hooks and captions sit above and below it.
BAND_CLIP = "crop=iw:ih*0.4:0:ih*0.3"
BAND_ORIGINAL = "crop=ih*9/16:ih:(iw-ih*9/16)/2:0,crop=iw:ih*0.4:0:ih*0.3"


def sync_check(clip: Path, original: Path, source_start: float, hold: float = 1.0) -> dict[str, float | bool]:
    """Does the clip's picture at `hold` seconds match the original at source_start + hold, better than
    the original at any other time within +- SYNC_SPAN_S? Returns the best offset and both distances."""
    mine = grey(clip, hold, BAND_CLIP)
    if mine is None:
        return {"ok": False, "best_offset_s": 0.0, "d_stated": -1.0, "d_best": -1.0}
    best_off, best_d, stated_d = 0.0, 1e9, 1e9
    n = int(SYNC_SPAN_S / SYNC_STEP_S)
    for k in range(-n, n + 1):
        off = k * SYNC_STEP_S
        theirs = grey(original, source_start + hold + off, BAND_ORIGINAL)
        if theirs is None:
            continue
        d = distance(mine, theirs)
        if k == 0:
            stated_d = d
        if d < best_d:
            best_off, best_d = off, d
    # Slow footage matches neighbours almost as well; the stated time must be the best or within a hair of it.
    ok = stated_d < 1e9 and stated_d <= best_d + 0.75
    return {"ok": ok, "best_offset_s": best_off, "d_stated": round(stated_d, 2), "d_best": round(best_d, 2)}


def side_by_side(clip: Path, original: Path, source_start: float, dst: Path, hold: float = 1.0) -> None:
    """One sample frame: the clip at `hold` s (left) beside the original at the time it says it came from."""
    work = dst.parent
    a, b = work / f"{dst.stem}_a.jpg", work / f"{dst.stem}_b.jpg"
    subprocess.run(["ffmpeg", "-hide_banner", "-loglevel", "error", "-nostdin", "-y", "-ss", f"{hold:.2f}", "-i", str(clip), "-frames:v", "1", "-vf", "scale=-2:540", str(a)], capture_output=True, timeout=120)
    subprocess.run(["ffmpeg", "-hide_banner", "-loglevel", "error", "-nostdin", "-y", "-ss", f"{source_start + hold:.2f}", "-i", str(original), "-frames:v", "1", "-vf", "scale=-2:540", str(b)], capture_output=True, timeout=300)
    if a.exists() and b.exists():
        subprocess.run(["ffmpeg", "-hide_banner", "-loglevel", "error", "-nostdin", "-y", "-i", str(a), "-i", str(b), "-filter_complex", "hstack=inputs=2", str(dst)], capture_output=True, timeout=120)
    a.unlink(missing_ok=True)
    b.unlink(missing_ok=True)


def markdown(r: dict) -> str:
    rows = "\n".join(f"| {k} | {v} s |" for k, v in r["stage_seconds"].items())
    sync = "\n".join(f"| clip {i} | from {x['source_start_s']} s | best match {x['best_offset_s']:+.1f} s | {'in step' if x['ok'] else 'OUT OF STEP'} |" for i, x in enumerate(r["sync"]))
    clips = ", ".join(f"{c['recipe']} {c['seconds']} s" for c in r["clips"]) or "none"
    bad = "\n".join(f"- {p}" for p in r["problems"]) or "none"
    return (
        f"### Long video: {r['footage_minutes']} min, {r['footage_gb']} GB, {r['footage_size']}\n\n"
        f"Source: {r['source']}  \nLicence: {r['licence']}\n\n"
        f"Fetch {r['fetch_seconds']} s. Cut (prepare to saved clips) {r['total_seconds']} s. "
        f"Disk filled beyond the upload: {r['peak_extra_disk_gb']} GB.\n\n"
        f"| Stage | Time |\n|---|---|\n{rows}\n\nClips: {clips}\n\n"
        f"| Clip | Stated | Match against the original | |\n|---|---|---|---|\n{sync}\n\nProblems: {bad}\n"
    )


def main() -> int:
    argv = sys.argv[1:]

    def arg(name: str, default: str = "") -> str:
        return argv[argv.index(name) + 1] if name in argv else default

    footage, out = Path(arg("--footage")), Path(arg("--out", "longvideo-out"))
    if not footage.is_file():
        log("longvideo.no_footage")
        return 2
    out.mkdir(parents=True, exist_ok=True)
    (out / "frames").mkdir(exist_ok=True)
    problems: list[str] = []
    info = cut.probe(footage)
    size = footage.stat().st_size
    log("longvideo.footage", gb=round(size / 2**30, 2), minutes=round(info["duration"] / 60, 1), width=info["width"], height=info["height"], audio=info["has_audio"])

    tmp = Path(tempfile.mkdtemp(prefix="longvideo-"))
    r2 = tmp / "r2"
    stages = Stages()
    watch = DiskWatch(tmp)
    watch.start()
    heavy = cut.ensure_heavy()
    download_s = 0.0

    def download(_key: str, dest: Path) -> Path:
        nonlocal download_s
        t = time.monotonic()
        dest.parent.mkdir(parents=True, exist_ok=True)
        try:
            dest.hardlink_to(footage)  # one copy on disk, as in production; the fetch was timed by the workflow
        except OSError:
            shutil.copy(footage, dest)
        download_s += time.monotonic() - t
        return dest

    uploaded: list[str] = []

    def upload(src: Path, key: str, _ct: str) -> None:
        uploaded.append(key)
        dst = r2 / key
        dst.parent.mkdir(parents=True, exist_ok=True)
        shutil.copy(src, dst)

    spec = spec_for("new", "dmp_longvideo", [{"id": "ast_longvideo", "r2_key": "original", "allowed_platforms": ["tiktok", "instagram", "youtube"], "file_note": None}])
    result: dict = {}
    failure = ""
    t_run = time.monotonic()
    try:
        result = cut.cut_dump(spec, tmp / "work", download, upload, stages.progress, heavy)
    except Exception as e:  # noqa: BLE001
        failure = type(e).__name__
        log("longvideo.failed", error=failure)
        problems.append(f"the cut stopped: {failure}")
    total_s = time.monotonic() - t_run
    peak = watch.finish()

    clips = result.get("clips") or []
    seen = {s for s, _t, _d in [(m[0], 0, 0) for m in stages.marks]}
    if not failure:
        if not clips:
            problems.append("no clips")
        if seen != STAGES:
            problems.append(f"stages missing: {sorted(STAGES - seen)}")
        for c in clips:
            if set(c) != CLIP_KEYS:
                problems.append("clip keys changed")
                break
        # Nothing but this dump's own clips and covers was written: the original is never touched.
        stray = [k for k in uploaded if not k.startswith(spec["output_prefix"])]
        if stray:
            problems.append("wrote outside the dump's own clips")
    sync: list[dict] = []
    for n, c in enumerate(clips):
        mp4 = r2 / c["r2_key"]
        if not mp4.exists():
            problems.append("a clip is not saved")
            continue
        ci = cut.probe(mp4)
        if (ci["width"], ci["height"]) != (cut.OUT_W, cut.OUT_H) or not ci["has_audio"]:
            problems.append("a clip is not 1080x1920 with sound")
        if n < SYNC_CLIPS and c.get("parts"):
            start = float(c["parts"][0][0])
            res = sync_check(mp4, footage, start)
            res["source_start_s"] = round(start, 1)
            sync.append(res)
            if not res["ok"]:
                problems.append(f"clip {n} is out of step with the original (best at {res['best_offset_s']:+.1f}s)")
            side_by_side(mp4, footage, start, out / "frames" / f"clip{n}_vs_original.jpg")
    report = {
        "footage_gb": round(size / 2**30, 2), "footage_minutes": round(info["duration"] / 60, 1), "footage_size": f"{info['width']}x{info['height']}",
        "source": arg("--source"), "licence": arg("--licence"), "fetch_seconds": float(arg("--fetch-seconds", "0") or 0),
        "stage_seconds": stages.seconds(), "link_seconds": round(download_s, 1), "total_seconds": round(total_s, 1),
        "peak_extra_disk_gb": round(peak / 2**30, 2), "clips": [{"recipe": c["recipe"], "seconds": round(cut.probe(r2 / c["r2_key"])["duration"], 1) if (r2 / c["r2_key"]).exists() else 0} for c in clips],
        "sync": sync, "failed": failure, "problems": problems, "whisper": heavy.get("whisper"), "transcript": (result.get("engine") or {}).get("transcript"),
    }
    (out / "report.json").write_text(json.dumps(report, indent=2) + "\n", encoding="utf-8")
    for i, c in enumerate(clips[:3]):  # a few finished clips for a person to watch
        if (r2 / c["r2_key"]).exists():
            shutil.copy(r2 / c["r2_key"], out / f"sample_clip_{i}.mp4")
    summary = Path(__import__("os").environ.get("GITHUB_STEP_SUMMARY", ""))
    if summary.name:
        with summary.open("a", encoding="utf-8") as f:
            f.write(markdown(report))
    log("longvideo.done", ok=not problems, clips=len(clips), total_s=round(total_s), peak_gb=report["peak_extra_disk_gb"], problems=len(problems))
    shutil.rmtree(tmp, ignore_errors=True)
    for p in problems:
        log("longvideo.problem", detail=p.replace(" ", "_")[:40])
    return 1 if problems else 0


if __name__ == "__main__":
    sys.exit(main())
