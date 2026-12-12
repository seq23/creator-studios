"""Clipping: cut one campaign's long video into postable 9:16 clips (owner, 11 Dec 2026; step 3 of the
clipping engine, shared/clipping.ts). Started by the Worker for ONE campaign whose rights gate passed
(worker/jobs/clip_cut.ts); it never decides rights, never posts and never approves anything.

  1. intake: the campaign's source link through yt-dlp ONLY (media, never code from the link): https
     only, no playlist, no live stream, no config or plugins, at most MAX_SOURCE_S long and
     MAX_SOURCE_BYTES big. A refused link or failed download is a named stop, never a guess.
  2. hear: faster-whisper word timestamps (jobs/cut.py transcribe), split into sentences.
  3. find moments: the free model ladder (jobs/ai.py) reads the numbered sentences and the campaign's
     own rules and picks clips by SENTENCE NUMBER, so every clip starts on a word that opens a
     sentence and ends on one that closes it: never mid-word. Code checks every number and length.
     No model answering = MODEL_UNAVAILABLE and no clips (unsure is never a clip).
  4. frame: MediaPipe faces every 0.5 s (jobs/cut.py face_samples). One speaker: the 9:16 crop glides
     after the face (jobs/looks.py Seg.track). Two people too far apart for one crop: a two-speaker
     stack (looks.json "split", one face per half). No face, or no face finder: the whole frame over a
     blurred copy ("wide"), never a blind centre crop.
  5. render: word-by-word captions (the karaoke Look, burned with libass), the hook big in the first
     seconds, -14 LUFS; no end card or logo (the clip is the campaign's, not the studio's).
  6. protect: the studio's content rules (jobs/protect.py) blur faces where they say so, before render.
  7. critic: rules on the finished clip (mid-word edge, a silent first second, captions missing,
     wrong length, a face the crop cuts, a source too small to look sharp), then the free vision model
     when one answers. A failing clip is re-cut with the reason (jobs/critic.py critic_loop, bounded);
     one that still fails is hidden with the reason in plain words, never passed.

The caption's disclosure is added by the Worker from the campaign row, never trusted from here.
Logs carry step names and counts only (no words said, no links). No business words.
"""
from __future__ import annotations

import ipaddress
import json
import os
import re
import secrets
import sys
from dataclasses import dataclass, field, replace
from pathlib import Path
from typing import Any, Callable
from urllib.parse import urlsplit

sys.path.insert(0, str(Path(__file__).resolve().parent))
import ai as A  # noqa: E402
import critic as C  # noqa: E402
import cut as K  # noqa: E402  (probe, normalize, transcribe, faces, ffmpeg: reused, never copied)
import looks as L  # noqa: E402
import protect as PR  # noqa: E402
import see as V  # noqa: E402
from common import WORK, Job, log, run, upload_output  # noqa: E402

MODEL = os.environ.get("OPENROUTER_MODEL", "openrouter/free")
MAX_SOURCE_S = 3 * 3600
MAX_SOURCE_BYTES = 3 * 1024**3
DEFAULT_MIN_S, DEFAULT_MAX_S = 15.0, 60.0
DEFAULT_TARGET = 6          # a clipper wants 5+ postable clips per long video
MAX_TARGET = 12
CHUNK_WORDS = 3500          # transcript words per model call
MAX_CHUNKS = 8              # a 3-hour video at ~150 words a minute
SENTENCE_GAP_S = 0.7        # a pause this long ends a sentence even without punctuation
LEAD_S, TAIL_S = 0.12, 0.30 # air before the first word and after the last (never into a neighbour word)
SLOW_OPEN_S = 1.0           # the first word must be heard within this (the first 2 seconds decide)
MIN_CROP_H = 600            # source pixels under the vertical crop; less looks blurry at 1080x1920
FACE_SHARE = 0.3            # faces in at least this share of samples, else the whole frame ("wide")
STACK_SHARE = 0.4           # two faces too far apart in at least this share of face samples = a stack
STACK_FACE_W = 0.06         # a face narrower than this share of the frame is in the background, never a stack half
CUT_FACE_SHARE = 0.2        # a crop cutting the face in more than this share of samples fails framing
OUT_ASPECT = K.OUT_W / K.OUT_H


class Stop(Exception):
    """A named stop: the job ends with no clips and this code, never a guess."""

    def __init__(self, code: str, note: str):
        super().__init__(code)
        self.code, self.note = code, note


STOPS = {
    "LINK_REFUSED": "The campaign's video link is not a public https video page, so it was not opened.",
    "DOWNLOAD_FAILED": "The campaign's video could not be downloaded.",
    "TOO_LONG": "The campaign's video is a live stream, longer than 3 hours or bigger than 3 GB, so it was not cut.",
    "NO_SPEECH": "Nothing was heard in the campaign's video, so there were no words to pick clips by.",
    "MODEL_UNAVAILABLE": "No free model could pick the moments today, so no clip was made.",
    "NOTHING_FOUND": "The video was read, but no moment fit the campaign's length and rules.",
}


# ---------------------------------------------------------------- 1. intake (yt-dlp, media only)

def link_problem(url: str) -> str | None:
    """Why a source link is refused (None = fine): https only, a real public host, no login in it."""
    u = str(url or "").strip()
    if not u or u.startswith("-") or any(c.isspace() for c in u):
        return "malformed"
    try:
        p = urlsplit(u)
    except ValueError:
        return "malformed"
    if p.scheme != "https" or not p.hostname:
        return "not_https"
    if p.username or p.password:
        return "credentials"
    host = p.hostname.lower()
    if host == "localhost" or host.endswith((".local", ".internal", ".localhost")) or "." not in host:
        return "private_host"
    try:
        ip = ipaddress.ip_address(host)
        if not ip.is_global:
            return "private_host"
    except ValueError:
        pass
    return None


def intake_command(url: str, folder: Path) -> list[str]:
    """yt-dlp as a media downloader only: no config files or plugins (nothing from the machine or the
    link runs), one video (no playlist), no live stream, at most MAX_SOURCE_S and MAX_SOURCE_BYTES,
    an MP4 at most 1080 tall. The link comes after "--" so it can never be read as an option."""
    return [
        "yt-dlp", "--ignore-config", "--no-plugin-dirs", "--no-playlist", "--no-exec",
        "--match-filter", f"!is_live & duration <=? {MAX_SOURCE_S}",
        "--max-filesize", str(MAX_SOURCE_BYTES),
        "-f", "bv*[height<=1080][ext=mp4]+ba[ext=m4a]/bv*[height<=1080]+ba/b[height<=1080]/b",
        "--merge-output-format", "mp4", "--no-cache-dir", "--no-mtime", "--no-progress", "--quiet",
        "--socket-timeout", "30", "--retries", "3",
        "-o", str(folder / "source.%(ext)s"),
        "--", url,
    ]


def intake(url: str, work: Path, sh: Callable[..., Any] = K.sh, allow_local: bool = False) -> Path:
    """The campaign's video on disk, or a Stop. allow_local is for the self-test's local server only
    (it is never read from the spec)."""
    if not allow_local and link_problem(url):
        raise Stop("LINK_REFUSED", STOPS["LINK_REFUSED"])
    folder = work / "source"
    folder.mkdir(parents=True, exist_ok=True)
    try:
        sh(intake_command(url, folder), timeout=3600)
    except Exception as e:  # noqa: BLE001
        log("clipping.intake", ok=False, error=type(e).__name__)
        raise Stop("DOWNLOAD_FAILED", STOPS["DOWNLOAD_FAILED"]) from None
    files = sorted(f for f in folder.iterdir() if f.is_file() and f.suffix.lower() in (".mp4", ".mkv", ".webm", ".mov"))
    if not files:
        # yt-dlp skips (exit 0, no file) a video its match filter or size limit refuses.
        raise Stop("TOO_LONG", STOPS["TOO_LONG"])
    src = files[0]
    info = K.probe(src)
    if not info["has_video"] or info["duration"] <= 0:
        raise Stop("DOWNLOAD_FAILED", STOPS["DOWNLOAD_FAILED"])
    if info["duration"] > MAX_SOURCE_S + 1 or src.stat().st_size > MAX_SOURCE_BYTES:
        raise Stop("TOO_LONG", STOPS["TOO_LONG"])
    log("clipping.intake", ok=True, seconds=round(info["duration"]))
    return src


# ---------------------------------------------------------------- 2. sentences

@dataclass
class Sentence:
    i: int
    start: float
    end: float
    text: str
    w0: int  # index of its first word in the transcript
    w1: int  # index of its last word


def sentences(words: list[L.Word]) -> list[Sentence]:
    """Words grouped into sentences: a word ending in . ? ! closes one, and so does a long pause."""
    out: list[Sentence] = []
    first = 0
    for k, w in enumerate(words):
        last = k == len(words) - 1
        pause = not last and words[k + 1].start - w.end >= SENTENCE_GAP_S
        if last or pause or re.search(r"[.?!…][\"')\]]*$", w.text):
            seg = words[first : k + 1]
            out.append(Sentence(len(out), seg[0].start, seg[-1].end, " ".join(x.text for x in seg).strip(), first, k))
            first = k + 1
    return out


# ---------------------------------------------------------------- 3. moments (free model, by sentence number)

@dataclass
class Clip:
    s0: int              # first sentence
    s1: int              # last sentence (inclusive)
    hook: str = ""
    caption: str = ""
    strength: float = 5.0
    kind: str = ""       # face | stack | wide (set when framed; a re-cut may change it)
    tried: list[str] = field(default_factory=list)


MOMENT_SYSTEM = (
    "You are a top short-form video editor choosing clips from a long video for a paid clipping campaign. "
    "Each transcript line is one sentence: [number] (start seconds) text. Pick clips that each stand alone. "
    "A clip lives or dies on its first two seconds: its FIRST sentence must grab on its own (a bold claim, a "
    "question, a surprising fact, a strong feeling), with no setup and no 'so', 'and', 'um' opener. It ends on "
    "a complete thought or a punchline. A clip runs from sentence `from` to sentence `to` (inclusive) and lasts "
    "between {lo} and {hi} seconds. Follow the campaign's own rules exactly; never pick a moment they forbid. "
    "Clips never overlap. For each, write `hook`: an on-screen title of at most 8 words (no hashtags, emojis or "
    "quote marks), `caption`: one plain line for the post (no hashtags), and `strength`: 0-10 for how likely it "
    "is to be watched to the end. Answer with JSON only: "
    '{{"clips":[{{"from":0,"to":0,"hook":"","caption":"","strength":0}}]}}'
)


def chunks(sents: list[Sentence], words_per: int = CHUNK_WORDS) -> list[list[Sentence]]:
    out: list[list[Sentence]] = [[]]
    n = 0
    for s in sents:
        k = len(s.text.split())
        if out[-1] and n + k > words_per:
            out.append([])
            n = 0
        out[-1].append(s)
        n += k
    return [c for c in out if c][:MAX_CHUNKS]


def ask_moments(spec: dict[str, Any], part: list[Sentence], want: int, lo: float, hi: float, ask: Callable[..., Any]) -> list[dict[str, Any]] | None:
    """One model call over one stretch of sentences: its raw clip list, or None when no model answered."""
    camp = spec.get("campaign") or {}
    lines = "\n".join(f"[{s.i}] ({s.start:.1f}) {s.text}" for s in part)
    notes = str(spec.get("owner_notes") or "")[:6000]  # her notes from the sent-out email (worker/lib/clipNotes.ts)
    user = f"Campaign rules:\n{str(camp.get('rules_text') or '')[:2000]}\n\n{notes + chr(10) + chr(10) if notes else ''}Pick up to {want} clips.\n\nTranscript:\n{lines}"
    payload = {"messages": [{"role": "system", "content": MOMENT_SYSTEM.format(lo=int(lo), hi=int(hi))}, {"role": "user", "content": user}], "max_tokens": 2400, "temperature": 0.2}
    text, _model = ask(spec.get("llm_key"), lambda model: {**payload, "model": model}, [MODEL], "clip_moments")
    data = A.first_json(text)
    if not data or not isinstance(data.get("clips"), list):
        return None
    return [c for c in data["clips"] if isinstance(c, dict)]


def _int(v: Any) -> int | None:
    return v if isinstance(v, int) and not isinstance(v, bool) else (int(v) if isinstance(v, float) and v.is_integer() else None)


def clean_line(v: Any, max_words: int, max_chars: int) -> str:
    t = re.sub(r"#\w+", "", str(v or ""))
    t = re.sub(r"[\"“”]", "", t)
    t = re.sub(r"\s+", " ", t).strip()
    return " ".join(t.split()[:max_words])[:max_chars].strip()


def fit_length(s0: int, s1: int, sents: list[Sentence], lo: float, hi: float) -> tuple[int, int] | None:
    """Whole sentences only: drop closing sentences while too long, add the next ones while too short.
    None when no whole-sentence clip from s0 fits."""
    while s1 > s0 and sents[s1].end - sents[s0].start > hi:
        s1 -= 1
    while sents[s1].end - sents[s0].start < lo and s1 + 1 < len(sents) and sents[s1 + 1].end - sents[s0].start <= hi:
        s1 += 1
    d = sents[s1].end - sents[s0].start
    return (s0, s1) if lo <= d <= hi else None


def clean_moments(raw: list[dict[str, Any]], sents: list[Sentence], lo: float, hi: float, target: int, text_ok: Callable[[str], bool]) -> list[Clip]:
    """Every number checked, every length fitted at sentence edges, no overlap, strongest first."""
    picked: list[Clip] = []
    for r in sorted(raw, key=lambda r: -(r.get("strength") if isinstance(r.get("strength"), (int, float)) else 0)):
        a, b = _int(r.get("from")), _int(r.get("to"))
        if a is None or b is None or not (0 <= a <= b < len(sents)):
            continue
        fit = fit_length(a, b, sents, lo, hi)
        if not fit:
            continue
        a, b = fit
        if any(a <= c.s1 and c.s0 <= b for c in picked):
            continue
        hook, caption = clean_line(r.get("hook"), 8, 60), clean_line(r.get("caption"), 40, 220)
        st = r.get("strength")
        picked.append(Clip(a, b, hook if text_ok(hook) else "", caption if text_ok(caption) else "", float(st) if isinstance(st, (int, float)) and not isinstance(st, bool) else 5.0))
        if len(picked) >= target:
            break
    return picked


def find_moments(spec: dict[str, Any], sents: list[Sentence], lo: float, hi: float, target: int, text_ok: Callable[[str], bool], ask: Callable[..., Any] = A.ask_openrouter) -> list[Clip] | None:
    """The moments across the whole video, or None when no model answered for any stretch."""
    parts = chunks(sents)
    raw: list[dict[str, Any]] = []
    answered = False
    for part in parts:
        want = max(2, -(-target * 3 // (2 * len(parts))))
        got = ask_moments(spec, part, want, lo, hi, ask)
        if got is None:
            continue
        answered = True
        first, last = part[0].i, part[-1].i
        raw += [r for r in got if (f := _int(r.get("from"))) is not None and first <= f <= last]  # its own stretch only
    if not answered:
        return None
    return clean_moments(raw, sents, lo, hi, target, text_ok)


# ---------------------------------------------------------------- edges (never mid-word)

def window(c: Clip, sents: list[Sentence], words: list[L.Word], duration: float) -> tuple[float, float]:
    """The clip's source seconds: a breath before its first word and after its last, never reaching
    into the word before or after."""
    w0, w1 = sents[c.s0].w0, sents[c.s1].w1
    s = words[w0].start - LEAD_S
    if w0 > 0:
        s = max(s, words[w0 - 1].end + 0.02)
    e = words[w1].end + TAIL_S
    if w1 + 1 < len(words):
        e = min(e, words[w1 + 1].start - 0.02)
    return round(max(0.0, s), 3), round(min(duration, e), 3)


def inside_word(t: float, words: list[L.Word], slack: float = 0.03) -> bool:
    return any(w.start + slack < t < w.end - slack for w in words)


# ---------------------------------------------------------------- 4. framing (face track or two-speaker stack)

@dataclass
class Frame:
    kind: str                                   # face | stack | wide
    track: tuple[tuple[float, float], ...] = ()  # face: (seconds, centre) keyframes
    cells: tuple[float, float] = (0.5, 0.5)      # stack: the two face centres, left then right
    cut_share: float = 0.0                       # face: share of samples where the crop cuts the face
    two_faces: bool = False                      # two people seen apart (a stack is possible)


def crop_share(w: int, h: int, aspect: float = OUT_ASPECT) -> float:
    """The 9:16 crop's width as a share of the source width."""
    return min(1.0, h * aspect / max(1, w))


def _cx(b: K.Box) -> float:
    return (b[0] + b[2]) / 2


def main_face(boxes: list[K.Box]) -> K.Box | None:
    return max(boxes, key=lambda b: (b[2] - b[0]) * (b[3] - b[1])) if boxes else None


def smooth_track(points: list[tuple[float, float]], share: float) -> tuple[tuple[float, float], ...]:
    """Keyframes a camera operator would make: a median over 5 samples (no jitter), then the frame
    moves only when the face leaves a dead zone (a quarter of the crop), gliding over 0.5 s."""
    if not points:
        return ()
    xs = [x for _t, x in points]
    med = [sorted(xs[max(0, k - 2) : k + 3])[len(xs[max(0, k - 2) : k + 3]) // 2] for k in range(len(xs))]
    keys = [(0.0, med[0])]
    cur = med[0]
    for (t, _x), m in zip(points, med):
        if abs(m - cur) > share * 0.25:
            keys.append((max(keys[-1][0] + 0.01, round(t - 0.5, 3)), cur))
            keys.append((round(t, 3), m))
            cur = m
    return tuple((round(t, 3), round(x, 4)) for t, x in keys)


def track_at(track: tuple[tuple[float, float], ...], t: float) -> float:
    if t <= track[0][0]:
        return track[0][1]
    for (t0, x0), (t1, x1) in zip(track, track[1:]):
        if t < t1:
            return x0 + (x1 - x0) * (t - t0) / max(0.001, t1 - t0)
    return track[-1][1]


def face_cut(samples: list[tuple[float, list[K.Box]]], track: tuple[tuple[float, float], ...], share: float) -> float:
    """Share of samples (with a face) where the main face sticks out of the crop window."""
    seen = cut = 0
    for t, boxes in samples:
        f = main_face(boxes)
        if f is None:
            continue
        seen += 1
        c = min(max(track_at(track, t), share / 2), 1 - share / 2)
        if f[0] < c - share / 2 - 0.01 or f[2] > c + share / 2 + 0.01:
            cut += 1
    return cut / seen if seen else 0.0


def plan_frame(samples: list[tuple[float, list[K.Box]]] | None, w: int, h: int) -> Frame:
    """How to fill 9:16. Unknown faces (no finder) or too few faces = the whole frame ("wide")."""
    share = crop_share(w, h)
    if not samples:
        return Frame("wide")
    with_face = [(t, b) for t, b in samples if b]
    if len(with_face) < FACE_SHARE * len(samples):
        return Frame("wide")
    pairs = []
    for _t, boxes in with_face:
        big = [b for b in sorted(boxes, key=lambda b: -(b[2] - b[0]))[:2] if b[2] - b[0] >= STACK_FACE_W]
        if len(big) == 2 and abs(_cx(big[0]) - _cx(big[1])) > share * 0.8:
            pairs.append(sorted((_cx(big[0]), _cx(big[1]))))
    two = len(pairs) >= STACK_SHARE * len(with_face)
    if two:
        left = sorted(p[0] for p in pairs)[len(pairs) // 2]
        right = sorted(p[1] for p in pairs)[len(pairs) // 2]
        return Frame("stack", cells=(round(left, 4), round(right, 4)), two_faces=True)
    track = smooth_track([(t, _cx(main_face(b))) for t, b in with_face], share)  # type: ignore[arg-type]
    return Frame("face", track=track, cut_share=face_cut(samples, track, share))


def sharp_px(kind: str, w: int, h: int) -> int:
    """Source pixels behind the clip's 1920-pixel height in this layout (under MIN_CROP_H looks blurry):
    a face crop uses the full source height; a stack half (954 tall) the full height too, so it is
    shown at about twice the scale; the wide layout fits the source width to 1080."""
    if kind == "stack":
        return int(h * K.OUT_H / 954)
    if kind == "wide":
        return int(w * K.OUT_H / K.OUT_W)
    return int(h)


def look_for(kind: str) -> dict[str, Any]:
    """Word-by-word captions in every layout; no end card, logo, progress bar or punch-in."""
    plain = {"captions": "karaoke", "end_card": False, "progress_bar": False, "punch_in": False, "crossfade": False, "grade": "none"}
    if kind == "stack":
        return L.look_options("split", plain)
    if kind == "wide":
        return L.look_options("karaoke", {**plain, "layout": "blur_fill"})
    return L.look_options("karaoke", plain)


# ---------------------------------------------------------------- 5-7. render, protect, critic

@dataclass
class Made:
    clip: Clip
    start: float
    end: float
    rendered: L.Rendered | None
    frame: Frame
    words: list[L.Word]
    crop_h: int
    protected: bool = True


class Cutter:
    """Renders and checks clips from one source. Every tool is passed in so tests run without ffmpeg."""

    def __init__(self, spec: dict[str, Any], src: Path, info: dict[str, Any], words: list[L.Word], sents: list[Sentence], work: Path, mediapipe: bool, vision: Callable[..., Any] | None = None):
        self.spec, self.src, self.info, self.words, self.sents, self.work = spec, src, info, words, sents, work
        self.mediapipe = mediapipe
        self.lo, self.hi = bounds(spec)
        self.rules = PR.rules_from(spec)
        self.brand = L.branding_from(None, work)
        self.vision = vision
        self.n = 0

    def render(self, c: Clip) -> Made:
        self.n += 1
        tag = f"c{self.n}"
        s, e = window(c, self.sents, self.words, self.info["duration"])
        win = self.work / f"win_{tag}.mp4"
        info = K.normalize(self.src, win, window=(s, e))
        win, ok, _boxes = PR.protect_video(win, info, self.rules, None, self.work, tag, face_finder=K.mp_faces(self.mediapipe))
        samples = K.face_samples(win, 0.0, info["duration"], self.mediapipe)
        fr = plan_frame(samples, info["width"], info["height"])
        if c.kind and c.kind != fr.kind:
            # A re-cut's layout stands; a stack needs two people seen apart, else the whole frame.
            fr = replace(fr, kind=c.kind if c.kind != "stack" or fr.two_faces else "wide")
        c.kind = fr.kind
        words = [L.Word(round(w.start - s, 3), round(w.end - s, 3), w.text) for w in self.words if w.start >= s - 0.01 and w.end <= e + 0.01]
        w_, h_ = info["width"], info["height"]
        dur = info["duration"]
        bars = K.detect_bars(win, dur)
        opts = look_for(fr.kind)
        if fr.kind == "stack":
            cells = [L.Seg(win, 0.0, dur, w_, h_, bars, cx) for cx in fr.cells]
            r = L.render_look(opts, [cells[0]], words, c.hook, self.brand, self.work, f"clip_{tag}", cells=cells, voice=0)
        else:
            cx = fr.track[0][1] if fr.track else None
            seg = L.Seg(win, 0.0, dur, w_, h_, bars, cx, 1.0, fr.track if len(fr.track) >= 2 else None)
            r = L.render_look(opts, [seg], words, c.hook, self.brand, self.work, f"clip_{tag}")
        return Made(c, s, e, r, fr, words, sharp_px(fr.kind, w_, h_), ok)

    def critique(self, c: Clip, made: Made) -> C.Verdict:
        reasons = rules_verdict(made, self.words, self.lo, self.hi, self.rules)
        if reasons or self.vision is None or made.rendered is None:
            return C.Verdict(not reasons, reasons, "rules")
        seen = self.vision(made)
        if seen is None:
            return C.Verdict(True, [], "rules")  # no vision model: the rules decided (reported as such)
        return C.Verdict(not seen, seen, "vision")

    def recut(self, c: Clip, reasons: list[str], _attempt: int) -> Clip | None:
        return recut(c, reasons, self.sents, self.lo, self.hi)


def bounds(spec: dict[str, Any]) -> tuple[float, float]:
    lo, hi = spec.get("min_s"), spec.get("max_s")
    lo = float(lo) if isinstance(lo, (int, float)) and 3 <= lo <= 170 else DEFAULT_MIN_S
    hi = float(hi) if isinstance(hi, (int, float)) and lo < hi <= 180 else max(lo + 5, DEFAULT_MAX_S)
    return lo, hi


def rules_verdict(made: Made, words: list[L.Word], lo: float, hi: float, rules: PR.Rules) -> list[str]:
    """The checks that need no model, worst first. Each is a reason key in jobs/critic.py REASON_WORDS."""
    out: list[str] = []
    if not made.protected and rules.strict:
        out.append("unprotected")
    if made.rendered is None:
        return out + ["no_captions"]
    if made.words and made.rendered.subtitles != "burned":
        out.append("no_captions")
    if made.crop_h < MIN_CROP_H:
        out.append("low_res")
    if inside_word(made.start, words) or inside_word(made.end, words):
        out.append("mid_word")
    if not made.words or made.words[0].start > SLOW_OPEN_S:
        out.append("slow_open")
    if made.frame.kind == "face" and made.frame.cut_share > CUT_FACE_SHARE:
        out.append("framing")
    # The finished file, not the plan (a hook card or a stretch can change it); half a second of slack.
    d = made.rendered.duration
    if d < lo - 0.5 or d > hi + 0.5:
        out.append("length")
    return out


UNFIXABLE = {"no_captions", "low_res", "unprotected"}

# What a held clip says ("Hidden because ..."), in plain words. Its own list, not jobs/critic.py
# REASON_WORDS: those words name the cut's hold causes, which the auto re-do reads (worker/lib/autoRedo.ts).
REASON_WORDS = {
    "mid_word": "it started or stopped in the middle of a word",
    "slow_open": "nobody speaks in its first second, so the opening does not grab",
    "weak_hook": "a reviewer model said its first two seconds do not grab",
    "framing": "the speaker's face is cut off by the vertical frame",
    "no_captions": "the word-by-word captions could not be burned in",
    "low_res": "the source video is too low in quality, so the vertical clip looks blurry",
    "length": "it is outside the length the campaign allows",
    "unprotected": C.REASON_WORDS["unprotected"],
}


def held_words(reasons: list[str]) -> str:
    return REASON_WORDS.get(reasons[0], "it did not pass every check") if reasons else "it did not pass every check"


def recut(c: Clip, reasons: list[str], sents: list[Sentence], lo: float, hi: float) -> Clip | None:
    """A new cut for the critic's first reason, or None when nothing a cut can change would fix it."""
    if not reasons or reasons[0] in UNFIXABLE or set(reasons) & UNFIXABLE:
        return None
    why = reasons[0]
    if why == "framing":
        order = ["face", "stack", "wide"]
        later = order[order.index(c.kind) + 1 :] if c.kind in order else ["wide"]
        nxt = next((k for k in later if k not in c.tried), None)
        return replace(c, kind=nxt, tried=[*c.tried, c.kind]) if nxt else None
    if why in ("slow_open", "weak_hook"):
        fit = fit_length(c.s0 + 1, max(c.s1, c.s0 + 1), sents, lo, hi) if c.s0 + 1 < len(sents) else None
        return replace(c, s0=fit[0], s1=fit[1], tried=[*c.tried, why]) if fit else None
    if why in ("length", "mid_word"):
        fit = fit_length(c.s0, c.s1, sents, lo, hi)
        return replace(c, s0=fit[0], s1=fit[1], tried=[*c.tried, why]) if fit and fit != (c.s0, c.s1) else None
    return None


VISION_SYSTEM = (
    "You check a finished vertical short-form clip before it is posted for a paid campaign. The picture is a "
    "grid of its frames in time order; the first frames are its first seconds. Answer JSON only: "
    '{"face_cut_off":bool,"captions_readable":bool,"opening_grabs":bool,"blurry":bool}. face_cut_off is true '
    "when a speaker's face is cut by the frame edge; opening_grabs is false only when the first frames show "
    "nothing worth stopping for."
)


def vision_reasons(answer: dict[str, Any] | None) -> list[str] | None:
    """The model's answer as reasons; None when there is no usable answer (never a pass by default)."""
    if not isinstance(answer, dict) or not all(isinstance(answer.get(k), bool) for k in ("face_cut_off", "captions_readable", "opening_grabs", "blurry")):
        return None
    out = []
    if answer["face_cut_off"]:
        out.append("framing")
    if not answer["captions_readable"]:
        out.append("no_captions")
    if answer["blurry"]:
        out.append("low_res")
    if not answer["opening_grabs"]:
        out.append("weak_hook")
    return out


def vision_check(key: str | None, work: Path) -> Callable[[Made], list[str] | None]:
    def check(made: Made) -> list[str] | None:
        r = made.rendered
        if r is None:
            return None
        sheet = work / f"{r.mp4.stem}_sheet.jpg"
        try:
            L.contact_sheet(r.mp4, sheet, [round(r.duration * f, 2) for f in (0.02, 0.06, 0.12, 0.3, 0.5, 0.7, 0.85, 0.95)])
        except Exception:  # noqa: BLE001
            return None
        answer, _src = V.ask_vision(key, VISION_SYSTEM, f"Hook: {made.clip.hook}", sheet, "clip_critic", max_tokens=300)
        return vision_reasons(answer)

    return check


# ---------------------------------------------------------------- the job

def new_id() -> str:
    return "clp_" + secrets.token_hex(8)


def cut_campaign(spec: dict[str, Any], work: Path, *, fetch: Callable[[str, Path], Path], heavy: dict[str, bool], upload: Callable[[Path, str, str], None], ask: Callable[..., Any] = A.ask_openrouter, vision: Callable[..., Any] | None = None, progress: Callable[[str, int, int], None] = lambda *_: None) -> dict[str, Any]:
    camp = spec.get("campaign") or {}
    out: dict[str, Any] = {"campaign_id": str(camp.get("id") or ""), "clips": [], "stops": [], "source": {}}

    def stop(code: str, note: str) -> dict[str, Any]:
        out["stops"].append({"stop": code, "note": note})
        log("clipping.stop", stop=code)
        return out

    try:
        progress("downloading", 0, 5)
        src = fetch(str(camp.get("source_url") or ""), work)
        info = K.probe(src)
        out["source"] = {"duration": round(info["duration"], 1), "width": info["width"], "height": info["height"]}
        progress("listening", 1, 5)
        wav = work / "source.wav"
        K.extract_wav(src, wav)
        tr = K.transcribe(wav, heavy.get("whisper", False))
        if not tr.words:
            raise Stop("NO_SPEECH", STOPS["NO_SPEECH"])
        sents = sentences(tr.words)
        lo, hi = bounds(spec)
        target = min(MAX_TARGET, max(1, int(spec.get("clip_target") or DEFAULT_TARGET)))
        rules = PR.rules_from(spec)
        progress("finding moments", 2, 5)
        moments = find_moments(spec, sents, lo, hi, target, lambda t: not PR.text_problems(t, rules), ask)
        if moments is None:
            raise Stop("MODEL_UNAVAILABLE", STOPS["MODEL_UNAVAILABLE"])
        if not moments:
            raise Stop("NOTHING_FOUND", STOPS["NOTHING_FOUND"])
    except Stop as s:
        return stop(s.code, s.note)
    cutter = Cutter(spec, src, info, tr.words, sents, work, heavy.get("mediapipe", False), vision)
    job_id = str(spec.get("job_id") or "")
    for k, m in enumerate(moments):
        progress("cutting", 3, 5)
        checked = C.critic_loop(m, cutter.render, cutter.critique, cutter.recut)
        made: Made = checked.rendered
        cid = new_id()
        key, cover = f"jobs/{job_id}/{cid}.mp4", f"jobs/{job_id}/{cid}.jpg"
        upload(made.rendered.mp4, key, "video/mp4")
        upload(made.rendered.cover, cover, "image/jpeg")
        c = checked.moment
        out["clips"].append({
            "id": cid,
            "start_s": made.start,
            "end_s": made.end,
            "duration": round(made.rendered.duration, 2),
            "hook": c.hook,
            "caption": c.caption,
            "layout": made.frame.kind,
            "subtitles": made.rendered.subtitles,
            "score": round(max(0.0, min(1.0, c.strength / 10)) * (1.0 if checked.verdict.ok else 0.4), 3),
            "r2_key": key,
            "cover_r2_key": cover,
            "hidden": not checked.verdict.ok,
            "hidden_reason": None if checked.verdict.ok else held_words(checked.verdict.reasons),
            "critic": {"source": checked.verdict.source, "recuts": checked.recuts, "reasons": checked.verdict.reasons},
        })
    shown = sum(1 for c in out["clips"] if not c["hidden"])
    log("clipping.done", clips=len(out["clips"]), shown=shown, recuts=sum(c["critic"]["recuts"] for c in out["clips"]))
    progress("done", 5, 5)
    return out


def ensure_tools() -> dict[str, bool]:
    """faster-whisper and MediaPipe (jobs/cut.py), plus yt-dlp on the runner."""
    heavy = K.ensure_heavy()
    if os.environ.get("JOB_HEAVY") == "1":
        try:
            K.sh([sys.executable, "-m", "pip", "install", "-q", "--disable-pip-version-check", "yt-dlp>=2025.1"], timeout=600)
        except Exception:  # noqa: BLE001
            log("heavy.ytdlp", ok=False)
    return heavy


def main(job: Job, spec: dict[str, Any]) -> dict[str, Any]:
    work = WORK / "clipping"
    work.mkdir(parents=True, exist_ok=True)
    heavy = ensure_tools()
    return cut_campaign(spec, work, fetch=intake, heavy=heavy, upload=upload_output, vision=vision_check(spec.get("llm_key"), work), progress=job.progress)


if __name__ == "__main__":
    run(main)
