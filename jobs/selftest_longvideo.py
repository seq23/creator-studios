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
import looks as LK  # noqa: E402
from common import log  # noqa: E402
from selftest_cut import CLIP_KEYS, STAGES, spec_for  # noqa: E402

SYNC_CLIPS = 3          # clips whose picture is matched to the original
SYNC_SPAN_S = 4.0       # candidate original times: stated time +- this
WIDE_SPAN_S = 120.0     # a clip whose sound is not where it says is looked for this far either side, to say how far off it is
SYNC_SECONDS = 12.0     # how much of the clip's start is laid against the original
SYNC_TOLERANCE_S = 0.2  # the best match may be this far from the stated time (the rhythm is read at 10 a second)
SYNC_MIN_CORRELATION = 0.3
MOTION_FPS = 10
LOUD_FPS = 50           # sound loudness read 50 times a second
SYNC_MIN_LOUD = 0.5     # the clip's sound must match the original's this well where it says it starts
MOTION_SIDE = 24
SYNC_MIN_PART_S = 6.0   # a part shorter than this is not read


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


def motion(path: Path, start: float, seconds: float) -> list[float]:
    """How much the picture moves, 10 times a second: the mean change between neighbouring frames of a
    tiny grey copy, whole frame, so a crop or zoom of the same moment gives the same rhythm."""
    side = MOTION_SIDE
    p = subprocess.run(["ffmpeg", "-hide_banner", "-loglevel", "error", "-nostdin", "-ss", f"{max(0.0, start):.3f}", "-t", f"{seconds:.3f}", "-i", str(path), "-vf", f"fps={MOTION_FPS},scale={side}:{side},format=gray", "-f", "rawvideo", "-"], capture_output=True, timeout=600)
    frames = [p.stdout[i:i + side * side] for i in range(0, len(p.stdout) - side * side + 1, side * side)] if p.returncode == 0 else []
    return [sum(abs(x - y) for x, y in zip(a, b)) / (side * side) for a, b in zip(frames, frames[1:])]


def loudness(path: Path, start: float, seconds: float) -> list[float]:
    """The sound's loudness 50 times a second (RMS of 20 ms): the same for a clip and for the original it
    was cut from, whatever was done to the picture."""
    import array

    p = subprocess.run(["ffmpeg", "-hide_banner", "-loglevel", "error", "-nostdin", "-ss", f"{max(0.0, start):.3f}", "-t", f"{seconds:.3f}", "-i", str(path), "-vn", "-ac", "1", "-ar", "8000", "-f", "s16le", "-"], capture_output=True, timeout=900)
    if p.returncode != 0:
        return []
    a = array.array("h")
    a.frombytes(p.stdout[: len(p.stdout) // 2 * 2])
    h = 8000 // LOUD_FPS
    return [(sum(x * x for x in a[i:i + h]) / h) ** 0.5 for i in range(0, len(a) - h + 1, h)]


def checkable_stretch(parts: list[list[float]], clip_seconds: float | None = None) -> tuple[float, float, float] | None:
    """(seconds into the clip, seconds into the original, seconds to read) for the longest part, or None when
    no part is long enough to read (SYNC_MIN_PART_S). The parts play one after another; when the clip is
    shorter than its parts add up to by one crossfade per join (looks.FADE, the look's `crossfade`), each part
    starts that much earlier and its first FADE seconds are a blend, so the read starts after the blend
    (21 Dec 2026: a hook-first clip with three joins was read 0.7 s late and called out of step)."""
    total = sum(e - s for s, e in parts)
    joins = max(0, len(parts) - 1)
    faded = (clip_seconds is not None and joins > 0
             and abs(total - clip_seconds - LK.FADE * joins) < abs(total - clip_seconds))
    fade = LK.FADE if faded else 0.0
    at, best = 0.0, None
    for k, (s, e) in enumerate(parts):
        lead = fade if k > 0 else 0.0
        if e - s >= SYNC_MIN_PART_S and (best is None or e - s > best[3] + 0.001):
            best = (round(at + lead, 3), float(s) + lead, min(SYNC_SECONDS, e - s - 0.5 - lead), e - s)
        at += e - s - fade
    return None if best is None else best[:3]


def where_in_original(clip: Path, original: Path, near: float, seconds: float = SYNC_SECONDS, wide: bool = False, clip_at: float = 0.0) -> dict[str, float | bool]:
    """Where the clip's first `seconds` of sound sits in the original: the best match within SYNC_SPAN_S of
    `near`, or (wide) within WIDE_SPAN_S of it (a 50-minute original searched whole is millions of correlations). Returns the time, how well it matches there and at `near`."""
    mine = loudness(clip, clip_at, seconds)
    if len(mine) < LOUD_FPS * 3:
        return {"found": False, "at_s": near, "match": -1.0, "match_at_near": -1.0}
    span = WIDE_SPAN_S if wide else SYNC_SPAN_S
    lead = min(span, max(0.0, near))
    base = near - lead
    theirs = loudness(original, base, lead + seconds + span)
    best_i, best, at_near = 0, -1.0, -1.0
    near_i = int(round((near - base) * LOUD_FPS))
    for i in range(0, len(theirs) - len(mine) + 1):
        c = correlation(mine, theirs[i:i + len(mine)])
        if i == near_i:
            at_near = c
        if c > best:
            best_i, best = i, c
    return {"found": best > 0, "at_s": round(base + best_i / LOUD_FPS, 2), "match": round(best, 2), "match_at_near": round(at_near, 2)}


def correlation(a: list[float], b: list[float]) -> float:
    n = min(len(a), len(b))
    if n < 10:
        return -1.0
    a, b = a[:n], b[:n]
    ma, mb = sum(a) / n, sum(b) / n
    va, vb = sum((x - ma) ** 2 for x in a), sum((y - mb) ** 2 for y in b)
    if va < 1e-9 or vb < 1e-9:
        return -1.0  # a picture that never moves cannot show whether it is in step
    return sum((x - ma) * (y - mb) for x, y in zip(a, b)) / (va * vb) ** 0.5


def sync_check(clip: Path, original: Path, source_start: float, seconds: float = SYNC_SECONDS, clip_at: float = 0.0) -> dict[str, float | bool]:
    """Is the clip the stretch of the original it says it is? The clip's motion rhythm over its first
    `seconds` is laid against the original's from source_start - SYNC_SPAN_S to + SYNC_SPAN_S; the stated
    time must be the best match (within SYNC_TOLERANCE_S) and a real one. A face-cropped, zoomed, captioned
    clip is not pixel-equal to the original, but it moves when the original moves."""
    mine = motion(clip, clip_at, seconds)
    lead = min(SYNC_SPAN_S, max(0.0, source_start))
    theirs = motion(original, source_start - lead, lead + seconds + SYNC_SPAN_S)
    if len(mine) < 10 or len(theirs) < len(mine):
        return {"ok": False, "readable": False, "best_offset_s": 0.0, "d_stated": -1.0, "d_best": -1.0}
    shift = int(round(lead * MOTION_FPS))
    best_off, best, stated = 0.0, -1.0, -1.0
    for k in range(-int(SYNC_SPAN_S * MOTION_FPS), int(SYNC_SPAN_S * MOTION_FPS) + 1):
        i = shift + k
        if i < 0 or i + len(mine) > len(theirs):
            continue
        c = correlation(mine, theirs[i:i + len(mine)])
        if k == 0:
            stated = c
        if c > best:
            best_off, best = k / MOTION_FPS, c
    ok = stated >= SYNC_MIN_CORRELATION and abs(best_off) <= SYNC_TOLERANCE_S
    # readable: the rhythm matches SOMEWHERE in the span. A picture out of step shows a strong match at the
    # wrong time; a picture that barely moves (a still talking head) matches nowhere, so it cannot say either
    # way. ok stays False for it: a still picture never passes; the caller leans on the sound check instead.
    readable = best >= SYNC_MIN_CORRELATION
    # d_* keep the report's names: here, how well the motion matches (1 = identical rhythm).
    return {"ok": ok, "readable": readable, "best_offset_s": round(best_off, 2), "d_stated": round(stated, 2), "d_best": round(best, 2)}


def side_by_side(clip: Path, original: Path, source_start: float, dst: Path, hold: float = 1.0, clip_at: float = 0.0) -> None:
    """One sample frame: the clip at `hold` s (left) beside the original at the time it says it came from."""
    work = dst.parent
    a, b = work / f"{dst.stem}_a.jpg", work / f"{dst.stem}_b.jpg"
    subprocess.run(["ffmpeg", "-hide_banner", "-loglevel", "error", "-nostdin", "-y", "-ss", f"{clip_at + hold:.2f}", "-i", str(clip), "-frames:v", "1", "-vf", "scale=-2:540", str(a)], capture_output=True, timeout=120)
    subprocess.run(["ffmpeg", "-hide_banner", "-loglevel", "error", "-nostdin", "-y", "-ss", f"{source_start + hold:.2f}", "-i", str(original), "-frames:v", "1", "-vf", "scale=-2:540", str(b)], capture_output=True, timeout=300)
    if a.exists() and b.exists():
        subprocess.run(["ffmpeg", "-hide_banner", "-loglevel", "error", "-nostdin", "-y", "-i", str(a), "-i", str(b), "-filter_complex", "hstack=inputs=2", str(dst)], capture_output=True, timeout=120)
    a.unlink(missing_ok=True)
    b.unlink(missing_ok=True)


def markdown(r: dict) -> str:
    rows = "\n".join(f"| {k} | {v} s |" for k, v in r["stage_seconds"].items())
    sync = "\n".join(f"| clip {i} | its part from {x['source_start_s']} s of the original, {x['clip_at_s']} s in | sound found {x['best_offset_s']:+.1f} s from that, best match {x['best_offset_s']:+.1f} s | {'OUT OF STEP' if not x['ok'] else 'in step (picture too still to read; placed by its sound)' if x.get('picture_ok', True) is None else 'in step'} |" for i, x in enumerate(r["sync"]))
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
        stretch = checkable_stretch(c.get("parts") or [], float(ci["duration"]))
        if len(sync) < SYNC_CLIPS and stretch is not None:
            # A clip is often a flash of its payoff, the story, then the payoff (parts[0] is not where its story starts):
            # the check reads the longest unbroken stretch, `clip_at` seconds into the clip, from `start` in the original.
            clip_at, start, seconds = stretch
            # 1. Is the clip's SOUND from the stretch it says it is? (sound is not changed by a crop or zoom)
            at = where_in_original(mp4, footage, start, seconds, clip_at=clip_at)
            if at["match_at_near"] < SYNC_MIN_LOUD or abs(at["at_s"] - start) > SYNC_TOLERANCE_S:
                at = {**where_in_original(mp4, footage, start, seconds, wide=True, clip_at=clip_at), "wide": True}
            res = {"ok": True, "source_start_s": round(start, 1), "clip_at_s": round(clip_at, 2), "sound_at_s": at["at_s"], "sound_match": at["match"], "recipe": c["recipe"], "parts": c["parts"]}
            if at["match"] < SYNC_MIN_LOUD:
                res["ok"] = False
                problems.append(f"clip {n}: its sound could not be found in the original (best match {at['match']})")
            elif abs(at["at_s"] - start) > SYNC_TOLERANCE_S:
                res["ok"] = False
                problems.append(f"clip {n} says this stretch is from {start:.1f}s of the original but its sound is from {at['at_s']:.1f}s")
            # 2. Is the PICTURE in step with that sound? Its motion rhythm is laid against the original's where the sound is from.
            if (c.get("layout") or "") != "pip":
                mv = sync_check(mp4, footage, at["at_s"] if at["match"] >= SYNC_MIN_LOUD else start, seconds, clip_at=clip_at)
                res.update({"picture_ok": mv["ok"], "picture_offset_s": mv["best_offset_s"], "picture_match": mv["d_stated"]})
                if not mv["ok"] and not mv["readable"]:
                    # Too still to read (its motion matches nowhere near): the sound check above placed it.
                    res["picture_ok"] = None
                elif not mv["ok"]:
                    res["ok"] = False
                    problems.append(f"clip {n}: its picture is out of step with its sound (best at {mv['best_offset_s']:+.1f}s)")
            res["best_offset_s"] = round(at["at_s"] - start, 2)
            sync.append(res)
            side_by_side(mp4, footage, at["at_s"], out / "frames" / f"clip{n}_vs_original.jpg", clip_at=clip_at)
    if clips and not sync:
        problems.append("no clip could be checked for sync (none is one unbroken stretch of the original)")
    pictures = [x for x in sync if "picture_ok" in x]
    if pictures and all(x["picture_ok"] is None for x in pictures):
        problems.append("no checked clip's picture moved enough to show it is in step with its sound")
    report = {
        "footage_gb": round(size / 2**30, 2), "footage_minutes": round(info["duration"] / 60, 1), "footage_size": f"{info['width']}x{info['height']}",
        "source": arg("--source"), "licence": arg("--licence"), "fetch_seconds": float(arg("--fetch-seconds", "0") or 0),
        "stage_seconds": stages.seconds(), "link_seconds": round(download_s, 1), "total_seconds": round(total_s, 1),
        "peak_extra_disk_gb": round(peak / 2**30, 2), "clips": [{"recipe": c["recipe"], "start_s": c["start_s"], "end_s": c["end_s"], "parts": c["parts"], "layout": c["layout"], "seconds": round(cut.probe(r2 / c["r2_key"])["duration"], 1) if (r2 / c["r2_key"]).exists() else 0} for c in clips],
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
