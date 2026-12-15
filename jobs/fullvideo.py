"""The full-video door: "A full video for YouTube" (owner, 26 Sep 2026).

One video goes up WHOLE: no cutting and no 9:16 reframing (validator `full-video-uncut` reads this
file: no crop, no vertical size, no import of the cutter). This job only:
  1. probes the video (size, length, whether it has sound),
  2. copies it into a streaming-friendly MP4 WITHOUT re-encoding (`-c copy`, moov atom first) so
     Buffer and the Review player can fetch it; a codec an MP4 cannot hold (ProRes, say) is
     re-encoded at its own size and shape, never scaled or cropped,
  3. writes what she said (faster-whisper) for the title, description and chapters,
  4. picks three thumbnail frames from different parts of the video,
  5. with the studio's long-form editing on (spec "edit", phase 4 of the rebuild, owner direction
     15 Dec 2026): plans the trims (jobs/longedit.py plan_keeps: dead air, retakes, filler lines)
     and an intro hook, and returns the plan. The plan is rendered by its own job(s) (longedit),
     from this whole copy, which always stays: she can pick the whole video instead. With spec
     "pick_thumbs", the three thumbnails are the clearest frames with a face, best first.
Logs: step names and counts only (common.log); no words she said ever reach a log.
"""
from __future__ import annotations

import json
import os
import subprocess
import sys
from pathlib import Path
from typing import Any

from common import WORK, Job, download_input, log, run, upload_output
import longedit as LE

THUMB_AT = (0.2, 0.5, 0.8)
# pick_thumbs: candidate frames this far through the video (the three best are kept).
CANDIDATE_AT = (0.08, 0.17, 0.26, 0.35, 0.44, 0.53, 0.62, 0.71, 0.8, 0.89)


def sh(cmd: list[str], timeout: float | None = None) -> subprocess.CompletedProcess:
    return subprocess.run(cmd, check=True, capture_output=True, text=True, timeout=timeout)


def probe(src: Path) -> dict[str, Any]:
    out = sh(["ffprobe", "-v", "error", "-show_entries", "format=duration:stream=codec_type,codec_name,width,height", "-of", "json", str(src)]).stdout
    data = json.loads(out or "{}")
    streams = data.get("streams") or []
    video = next((s for s in streams if s.get("codec_type") == "video"), None)
    audio = next((s for s in streams if s.get("codec_type") == "audio"), None)
    return {
        "duration": float((data.get("format") or {}).get("duration") or 0),
        "width": int((video or {}).get("width") or 0),
        "height": int((video or {}).get("height") or 0),
        "vcodec": (video or {}).get("codec_name") or "",
        "acodec": (audio or {}).get("codec_name") or "",
        "has_audio": audio is not None,
    }


# Codecs an MP4 carries as they are; anything else is re-encoded at the same size and shape.
MP4_VIDEO = {"h264", "hevc", "av1", "mpeg4", "vp9"}
MP4_AUDIO = {"aac", "mp3", "opus", "ac3", "eac3", "alac", ""}


def copy_command(src: Path, dst: Path) -> list[str]:
    """The whole video, every frame, same size and shape: streams copied, moov atom first."""
    return ["ffmpeg", "-y", "-loglevel", "error", "-i", str(src), "-map", "0:v:0", "-map", "0:a:0?", "-c", "copy", "-movflags", "+faststart", str(dst)]


def reencode_command(src: Path, dst: Path) -> list[str]:
    """Only when the codec can't live in an MP4: re-encoded at its own size and shape (no filters)."""
    return ["ffmpeg", "-y", "-loglevel", "error", "-i", str(src), "-map", "0:v:0", "-map", "0:a:0?", "-c:v", "libx264", "-preset", "veryfast", "-crf", "20", "-pix_fmt", "yuv420p", "-c:a", "aac", "-b:a", "192k", "-movflags", "+faststart", str(dst)]


def thumb_command(src: Path, at: float, dst: Path) -> list[str]:
    """The most representative frame in a 4-second window (ffmpeg's thumbnail filter), as a JPEG
    at most 1280 wide, its own shape (the video itself is never touched here)."""
    return ["ffmpeg", "-y", "-loglevel", "error", "-ss", f"{max(0.0, at):.2f}", "-t", "4", "-i", str(src), "-vf", "thumbnail=90,scale='min(1280,iw)':-2", "-frames:v", "1", "-q:v", "3", str(dst)]


def thumb_times(duration: float) -> list[float]:
    return [round(max(0.0, min(duration - 4, duration * f)), 2) for f in THUMB_AT]


def candidate_times(duration: float) -> list[float]:
    return [round(max(0.0, min(duration - 4, duration * f)), 2) for f in CANDIDATE_AT]


def ensure_opencv() -> bool:
    if os.environ.get("JOB_HEAVY") == "1":
        try:
            sh([sys.executable, "-m", "pip", "install", "-q", "--disable-pip-version-check", "opencv-python-headless>=4.8,<5"], timeout=300)
        except Exception:  # noqa: BLE001
            log("fullvideo.opencv", ok=False)
    try:
        import cv2  # noqa: F401

        return True
    except Exception:  # noqa: BLE001
        return False


def best_thumb_times(out: Path, work: Path, duration: float) -> list[float] | None:
    """The three frames worth a thumbnail (in focus, a face, good light), best first; None when
    OpenCV can't be had (the even 20/50/80% frames are used)."""
    if not ensure_opencv():
        return None
    scored: list[tuple[float, float]] = []
    for i, at in enumerate(candidate_times(duration)):
        jpg = work / f"cand{i}.jpg"
        try:
            sh(thumb_command(out, at, jpg))
        except subprocess.CalledProcessError:
            continue
        n = LE.frame_numbers(jpg)
        if n is not None:
            scored.append((at, LE.thumb_score(*n)))
    if len(scored) < 3:
        return None
    return LE.pick_thumbs(scored, duration)


def ensure_whisper() -> bool:
    if os.environ.get("JOB_HEAVY") == "1":
        try:
            sh([sys.executable, "-m", "pip", "install", "-q", "--disable-pip-version-check", "faster-whisper>=1.0,<2", "av<16"], timeout=900)  # av<16: see cut.py
        except Exception:  # noqa: BLE001
            log("fullvideo.whisper", ok=False)
    try:
        import faster_whisper  # noqa: F401

        return True
    except Exception:  # noqa: BLE001
        return False


def transcript(src: Path, work: Path, has_audio: bool) -> tuple[str, list[dict[str, Any]]]:
    if not has_audio or not ensure_whisper():
        return "none", []
    wav = work / "audio.wav"
    sh(["ffmpeg", "-y", "-loglevel", "error", "-i", str(src), "-vn", "-ac", "1", "-ar", "16000", str(wav)])
    try:
        from faster_whisper import WhisperModel  # type: ignore

        model = WhisperModel(os.environ.get("WHISPER_MODEL", "base"), device="cpu", compute_type="int8")
        segs, _ = model.transcribe(str(wav), vad_filter=True)
        return "faster-whisper", [{"start": round(float(s.start), 2), "end": round(float(s.end), 2), "text": s.text.strip()} for s in segs if s.text.strip()]
    except Exception:  # noqa: BLE001
        log("fullvideo.transcribe_failed")
        return "none", []


def main(job: Job, spec: dict[str, Any]) -> dict[str, Any]:
    work = WORK / "fullvideo"
    work.mkdir(parents=True, exist_ok=True)
    job.progress("getting your video", 0, 4)
    src = download_input(str(spec["source_key"]), work / "source.bin")
    info = probe(src)
    if info["width"] <= 0 or info["duration"] <= 0:
        raise RuntimeError("no_video_stream")
    job.progress("making it ready for YouTube", 1, 4)
    out = work / "video.mp4"
    copied = info["vcodec"] in MP4_VIDEO and info["acodec"] in MP4_AUDIO
    if copied:
        try:
            sh(copy_command(src, out))
        except subprocess.CalledProcessError:
            copied = False
    if not copied:
        sh(reencode_command(src, out))
    after = probe(out)
    # The same video: same size and shape, the same length (a copy never drops frames).
    if (after["width"], after["height"]) != (info["width"], info["height"]) or abs(after["duration"] - info["duration"]) > 1.0:
        raise RuntimeError("copy_changed_the_video")
    upload_output(out, str(spec["output_key"]), "video/mp4")
    log("fullvideo.video", copied=copied, seconds=round(info["duration"]), mb=round(out.stat().st_size / 1e6))

    job.progress("writing down what you said", 2, 4)
    engine, segments = transcript(out, work, info["has_audio"])
    log("fullvideo.transcript", engine=engine, segments=len(segments))

    plan = None
    if spec.get("edit"):
        job.progress("planning the edit", 3, 5)
        silences = LE.detect_silences(out, info["duration"]) if info["has_audio"] else []
        plan = LE.plan_keeps(segments, silences, info["duration"])
        if plan is not None and not (spec["edit"] or {}).get("hook", True):
            plan["hook"] = None
        log("fullvideo.plan", planned=plan is not None, stretches=len(plan["keeps"]) if plan else 0, removed=round(plan["removed_s"]) if plan else 0)

    job.progress("picking thumbnails", 4 if spec.get("edit") else 3, 5 if spec.get("edit") else 4)
    times = (best_thumb_times(out, work, info["duration"]) if spec.get("pick_thumbs") else None) or thumb_times(info["duration"])
    thumbs = []
    for i, (key, at) in enumerate(zip(spec["thumb_keys"], times)):
        jpg = work / f"thumb{i + 1}.jpg"
        sh(thumb_command(out, at, jpg))
        upload_output(jpg, str(key), "image/jpeg")
        thumbs.append({"key": key, "t": at})
    log("fullvideo.done", thumbs=len(thumbs))
    return {
        "video": {"key": spec["output_key"], "width": info["width"], "height": info["height"], "duration_s": round(info["duration"], 2), "size_bytes": out.stat().st_size, "copied": copied},
        "transcript": segments,
        "engine": engine,
        "thumbnails": thumbs,
        **({"edit_plan": plan} if spec.get("edit") else {}),
    }


if __name__ == "__main__":
    run(main)
