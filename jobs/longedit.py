"""Long-form YouTube editing (Creator Studio rebuild phase 4, owner direction 15 Dec 2026).

Two parts, both kept apart from the short-clip cutter (no import of cut or looks, no crop, no
vertical size, no reframing: validator `full-video-uncut` reads this file too):

  * PLAN (pure, run inside jobs/fullvideo.py after the transcript): which stretches of the whole
    video to keep. It cuts only
      - dead air: stretches the audio itself says are silent (ffmpeg silencedetect), shortened to
        a natural pause, never removed outright, so a quiet demo with sound keeps every second;
      - retakes and false starts: a sentence she starts again (the earlier take goes, the last
        take stays);
      - filler-only lines ("um", "uh").
    A plan that would remove more than MAX_REMOVED_SHARE of the video is refused (something is
    odd, so the video stays whole). It also picks an optional intro hook: a short line from later
    in the video, played first as a teaser.

  * RENDER (this file's main, the `longedit` job): one part of the plan, or the join of all parts.
    The Worker splits a long plan into parts of at most PART_MAX_S of kept video, each its own job
    with its own time limit, so a long upload is never killed by one job's 120-minute limit. Every
    stretch is re-encoded at its own size and shape (no filters at all) and the stretches are
    joined with the concat demuxer (-c copy). The whole copy is never touched: she can always pick
    the whole video instead.
Logs: step names and counts only (common.log); no words she said ever reach a log.
"""
from __future__ import annotations

import json
import re
import subprocess
from pathlib import Path
from typing import Any

from common import WORK, Job, download_input, log, run, upload_output

# A pause longer than this is shortened to it (half kept on each side of the cut).
MAX_PAUSE_S = 0.6
# silencedetect: quieter than this for at least this long counts as silent.
SILENCE_DB = -35
SILENCE_MIN_S = 1.0
# A kept stretch shorter than this is dropped into the cut around it (a flash frame looks broken).
MIN_KEEP_S = 0.4
# A plan that removes more than this share of the video is refused: the video stays whole.
MAX_REMOVED_SHARE = 0.5
# A plan that removes less than this is not worth a second file: the video stays whole.
MIN_REMOVED_S = 8.0
# The Worker's split: at most this much kept video per render job (worker/domain/longEdit.ts PART_MAX_S).
PART_MAX_S = 1800.0
# Intro hook: only on videos at least this long, a line HOOK_MIN_S to HOOK_MAX_S long from the middle.
HOOK_MIN_VIDEO_S = 180.0
HOOK_MIN_S = 4.0
HOOK_MAX_S = 12.0

FILLERS = {"um", "umm", "uh", "uhh", "uhm", "erm", "er", "ah", "ahh", "hmm", "mm", "mhm"}
HOOK_WORDS = {"secret", "mistake", "mistakes", "never", "best", "worst", "why", "how", "wait", "look", "watch", "finally", "trick", "favorite", "favourite", "surprise", "biggest", "easiest", "hardest", "nobody", "everyone"}


def words(text: str) -> list[str]:
    return re.findall(r"[a-z0-9']+", text.lower())


def filler_only(text: str) -> bool:
    w = words(text)
    return bool(w) and all(x in FILLERS for x in w)


def is_retake(earlier: str, later: str) -> bool:
    """She said `earlier`, stopped, and said it again as `later` (the later take is kept).

    A retake starts the same way: the first words of the earlier line open the later one. Three
    words at least (two-word lines like "So yeah" repeat naturally), and most of the earlier line.
    """
    a = [x for x in words(earlier) if x not in FILLERS]
    b = [x for x in words(later) if x not in FILLERS]
    if len(a) < 3 or len(b) < 3:
        return False
    n = 0
    for x, y in zip(a, b):
        if x != y:
            break
        n += 1
    return n >= 3 and n >= 0.6 * min(len(a), 8)


def parse_silences(stderr: str, duration: float) -> list[tuple[float, float]]:
    """silencedetect's log lines -> (start, end) pairs; an open silence runs to the end."""
    out: list[tuple[float, float]] = []
    start: float | None = None
    for line in stderr.splitlines():
        m = re.search(r"silence_start:\s*(-?[0-9.]+)", line)
        if m:
            start = max(0.0, float(m.group(1)))
            continue
        m = re.search(r"silence_end:\s*([0-9.]+)", line)
        if m and start is not None:
            out.append((start, min(duration, float(m.group(1)))))
            start = None
    if start is not None:
        out.append((start, duration))
    return [(s, e) for s, e in out if e > s]


def merge(ranges: list[tuple[float, float]]) -> list[tuple[float, float]]:
    out: list[tuple[float, float]] = []
    for s, e in sorted(ranges):
        if out and s <= out[-1][1]:
            out[-1] = (out[-1][0], max(out[-1][1], e))
        else:
            out.append((s, e))
    return out


def plan_keeps(segments: list[dict[str, Any]], silences: list[tuple[float, float]], duration: float) -> dict[str, Any] | None:
    """The stretches to keep, or None when the video should stay whole.

    segments: whisper lines {start, end, text}; silences: from parse_silences.
    """
    if duration <= 0:
        return None
    segs = sorted((s for s in segments if str(s.get("text", "")).strip()), key=lambda s: float(s["start"]))
    cuts: list[tuple[float, float]] = []
    reasons = {"silence": 0, "retake": 0, "filler": 0}
    for s, e in silences:
        if e - s > MAX_PAUSE_S:
            cuts.append((s + MAX_PAUSE_S / 2, e - MAX_PAUSE_S / 2))
            reasons["silence"] += 1
    for i, seg in enumerate(segs):
        start, end = float(seg["start"]), float(seg["end"])
        nxt = float(segs[i + 1]["start"]) if i + 1 < len(segs) else min(duration, end + MAX_PAUSE_S / 2)
        if filler_only(seg["text"]):
            cuts.append((start, max(start, min(end, nxt))))
            reasons["filler"] += 1
            continue
        # A retake: one of the next two lines starts the same way. Everything from this line up to
        # the line she starts again goes (the false start and anything she said before restarting).
        for j in (i + 1, i + 2):
            if j < len(segs) and is_retake(seg["text"], segs[j]["text"]):
                cuts.append((start, float(segs[j]["start"]) - 0.05))
                reasons["retake"] += 1
                break
    cuts = merge([(max(0.0, s), min(duration, e)) for s, e in cuts if e - s > 0.05])
    keeps: list[tuple[float, float]] = []
    t = 0.0
    for s, e in cuts:
        if s - t >= MIN_KEEP_S:
            keeps.append((t, s))
        t = max(t, e)
    if duration - t >= MIN_KEEP_S:
        keeps.append((t, duration))
    kept = sum(e - s for s, e in keeps)
    removed = duration - kept
    if not keeps or removed < MIN_REMOVED_S or removed > MAX_REMOVED_SHARE * duration:
        return None
    return {
        "keeps": [[round(s, 3), round(e, 3)] for s, e in keeps],
        "removed_s": round(removed, 2),
        "reasons": reasons,
        "hook": pick_hook(segs, keeps, duration),
    }


def pick_hook(segs: list[dict[str, Any]], keeps: list[tuple[float, float]], duration: float) -> list[float] | None:
    """A short teaser for the start: the line from the middle of the video that most sounds like a
    reason to keep watching (a question or exclamation, hook words, quick talking). Inside one kept
    stretch, from 15% to 85% of the way in. None on short videos or when nothing fits."""
    if duration < HOOK_MIN_VIDEO_S:
        return None

    def kept(s: float, e: float) -> bool:
        return any(ks <= s and e <= ke for ks, ke in keeps)

    best: tuple[float, list[float]] | None = None
    for i, seg in enumerate(segs):
        s = float(seg["start"])
        if s < 0.15 * duration or s > 0.85 * duration:
            continue
        # Grow to a whole thought: this line plus the next ones while under HOOK_MAX_S.
        e = float(seg["end"])
        text = str(seg["text"])
        k = i + 1
        while e - s < HOOK_MIN_S and k < len(segs) and float(segs[k]["end"]) - s <= HOOK_MAX_S:
            e = float(segs[k]["end"])
            text += " " + str(segs[k]["text"])
            k += 1
        if not (HOOK_MIN_S <= e - s <= HOOK_MAX_S) or not kept(s, e):
            continue
        w = words(text)
        score = 2.0 * text.rstrip().endswith(("!", "?")) + sum(1.0 for x in w if x in HOOK_WORDS) + min(3.0, len(w) / max(1.0, e - s))
        if best is None or score > best[0]:
            best = (score, [round(s, 3), round(e + 0.15, 3)])
    return best[1] if best and best[0] >= 3.0 else None


def silence_command(src: Path) -> list[str]:
    """Silent stretches of the audio (log lines on stderr), nothing written."""
    return ["ffmpeg", "-hide_banner", "-nostats", "-i", str(src), "-vn", "-af", f"silencedetect=noise={SILENCE_DB}dB:d={SILENCE_MIN_S}", "-f", "null", "-"]


def detect_silences(src: Path, duration: float) -> list[tuple[float, float]]:
    p = subprocess.run(silence_command(src), capture_output=True, text=True, timeout=3600)
    return parse_silences(p.stderr, duration)


# ----------------------------------------------------------------------------------- thumbnails

def thumb_score(sharpness: float, brightness: float, face_share: float) -> float:
    """A frame worth putting on YouTube: in focus, not too dark or blown out, and a face that fills
    a good part of the frame (2% to 30%; a tiny face or a nose-only close-up scores less).

    sharpness: variance of the Laplacian (0 = blur, ~100+ = crisp); brightness: mean 0-255;
    face_share: largest face's area / frame area (0 = no face).
    """
    sharp = min(1.0, max(0.0, sharpness) / 150.0)
    light = 1.0 - min(1.0, abs(brightness - 125.0) / 110.0)
    face = 0.0 if face_share <= 0 else (1.0 if 0.02 <= face_share <= 0.30 else 0.5)
    return round(1.5 * face + 1.0 * sharp + 0.5 * light, 4)


def pick_thumbs(scored: list[tuple[float, float]], duration: float, n: int = 3) -> list[float]:
    """The best `n` times from (time, score) candidates, best first, at least 8% of the video apart
    so the three choices differ. Fewer candidates than `n`: the rest come from the remaining ones."""
    gap = 0.08 * duration
    chosen: list[float] = []
    for t, _ in sorted(scored, key=lambda x: -x[1]):
        if all(abs(t - c) >= gap for c in chosen):
            chosen.append(t)
        if len(chosen) == n:
            return chosen
    for t, _ in sorted(scored, key=lambda x: -x[1]):
        if t not in chosen:
            chosen.append(t)
        if len(chosen) == n:
            break
    return chosen


def frame_numbers(jpg: Path) -> tuple[float, float, float] | None:
    """(sharpness, brightness, face share) for one frame, with OpenCV when it is installed; None
    without it (the caller falls back to the even 20/50/80% frames)."""
    try:
        import cv2  # type: ignore
    except Exception:  # noqa: BLE001
        return None
    img = cv2.imread(str(jpg))
    if img is None:
        return None
    gray = cv2.cvtColor(img, cv2.COLOR_BGR2GRAY)
    sharp = float(cv2.Laplacian(gray, cv2.CV_64F).var())
    bright = float(gray.mean())
    share = 0.0
    try:
        cascade = cv2.CascadeClassifier(cv2.data.haarcascades + "haarcascade_frontalface_default.xml")
        faces = cascade.detectMultiScale(gray, scaleFactor=1.1, minNeighbors=5, minSize=(40, 40))
        if len(faces):
            share = max(float(w * h) for (_x, _y, w, h) in faces) / float(gray.shape[0] * gray.shape[1])
    except Exception:  # noqa: BLE001
        share = 0.0
    return sharp, bright, share


# ----------------------------------------------------------------------------------- render

def range_command(src: Path, start: float, end: float, dst: Path) -> list[str]:
    """One kept stretch, re-encoded at its own size and shape (no filters), with the same settings
    for every stretch so the concat demuxer can join them without another encode."""
    return [
        "ffmpeg", "-y", "-loglevel", "error", "-ss", f"{start:.3f}", "-to", f"{end:.3f}", "-i", str(src),
        "-map", "0:v:0", "-map", "0:a:0?", "-c:v", "libx264", "-preset", "veryfast", "-crf", "20", "-pix_fmt", "yuv420p",
        "-c:a", "aac", "-b:a", "192k", "-ar", "48000", "-ac", "2", "-video_track_timescale", "90000", "-avoid_negative_ts", "make_zero", str(dst),
    ]


def concat_list(files: list[Path]) -> str:
    """FFmpeg reads each entry relative to the list's own folder, and the workflow's work folder is
    relative (jobs/work), so every entry is an absolute path (a ' is escaped the concat way)."""
    return "".join("file '" + f.resolve().as_posix().replace("'", "'\\''") + "'\n" for f in files)


def concat_command(listfile: Path, dst: Path) -> list[str]:
    """The stretches (or the parts) joined in order, streams copied, moov atom first."""
    return ["ffmpeg", "-y", "-loglevel", "error", "-f", "concat", "-safe", "0", "-i", str(listfile), "-c", "copy", "-movflags", "+faststart", str(dst)]


def clean_ranges(raw: Any, duration: float) -> list[tuple[float, float]]:
    out = []
    for r in raw if isinstance(raw, list) else []:
        try:
            s, e = float(r[0]), float(r[1])
        except Exception:  # noqa: BLE001
            continue
        s, e = max(0.0, s), min(duration, e)
        if e - s >= 0.2:
            out.append((s, e))
    return out


def probe(src: Path) -> dict[str, Any]:
    out = subprocess.run(["ffprobe", "-v", "error", "-show_entries", "format=duration:stream=codec_type,width,height", "-of", "json", str(src)], check=True, capture_output=True, text=True).stdout
    data = json.loads(out or "{}")
    video = next((s for s in data.get("streams") or [] if s.get("codec_type") == "video"), {}) or {}
    return {"duration": float((data.get("format") or {}).get("duration") or 0), "width": int(video.get("width") or 0), "height": int(video.get("height") or 0)}


def sh(cmd: list[str]) -> None:
    subprocess.run(cmd, check=True, capture_output=True, text=True)


def main(job: Job, spec: dict[str, Any]) -> dict[str, Any]:
    work = WORK / "longedit"
    work.mkdir(parents=True, exist_ok=True)
    mode = spec.get("mode")
    if mode == "join":
        keys = [str(k) for k in spec.get("part_keys") or []]
        if len(keys) < 2:
            raise RuntimeError("join_needs_parts")
        files = []
        for i, k in enumerate(keys):
            job.progress("joining the edited parts", i, len(keys) + 1)
            files.append(download_input(k, work / f"part{i}.mp4"))
        out = work / "edited.mp4"
        (work / "parts.txt").write_text(concat_list(files))
        sh(concat_command(work / "parts.txt", out))
    elif mode == "part":
        src = download_input(str(spec["source_key"]), work / "whole.mp4")
        info = probe(src)
        ranges = clean_ranges(spec.get("ranges"), info["duration"])
        if not ranges:
            raise RuntimeError("no_ranges")
        files = []
        for i, (s, e) in enumerate(ranges):
            if i % 10 == 0:
                job.progress("editing your video", i, len(ranges) + 1)
            f = work / f"r{i:04d}.mp4"
            sh(range_command(src, s, e, f))
            files.append(f)
        out = work / "edited.mp4"
        (work / "ranges.txt").write_text(concat_list(files))
        sh(concat_command(work / "ranges.txt", out))
        after = probe(out)
        # The same frame size as the whole video: editing never crops, scales or reframes.
        if (after["width"], after["height"]) != (info["width"], info["height"]):
            raise RuntimeError("edit_changed_the_size")
    else:
        raise RuntimeError("unknown_mode")
    after = probe(out)
    upload_output(out, str(spec["output_key"]), "video/mp4")
    log("longedit.done", mode=mode, seconds=round(after["duration"]), mb=round(out.stat().st_size / 1e6))
    return {"edited": {"key": spec["output_key"], "width": after["width"], "height": after["height"], "duration_s": round(after["duration"], 2), "size_bytes": out.stat().st_size}}


if __name__ == "__main__":
    run(main)
