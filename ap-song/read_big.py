"""Read a take with a large speech model, on the whole mix and on the separated voice.

usage: read_big.py OUT_DIR AUDIO=SHEET.txt ...
No lyrics are given to the model as a hint. Prints, per sung line, the words each read heard and when.
"""
import difflib
import json
import re
import subprocess
import sys
from pathlib import Path

from faster_whisper import WhisperModel


def words(text):
    text = text.lower().replace("\u2019", "'").replace("'", "")
    return re.findall(r"[a-z0-9]+", text)


def read(model, audio):
    segments, _ = model.transcribe(str(audio), language="en", beam_size=5, word_timestamps=True,
                                   condition_on_previous_text=False)
    heard = []
    for segment in segments:
        for w in segment.words:
            heard += [(token, round(w.start, 2), round(w.end, 2)) for token in words(w.word)]
    return heard


def best(line, heard):
    """Most words of the line found, in order, inside one stretch of the read, with that stretch's times."""
    want = words(line)
    got = [h[0] for h in heard]
    top = (0, None, None)
    for start in range(max(1, len(got) - len(want) + 1)):
        span = got[start:start + len(want) + 2]
        blocks = [b for b in difflib.SequenceMatcher(a=want, b=span, autojunk=False).get_matching_blocks() if b.size]
        count = sum(b.size for b in blocks)
        if count > top[0]:
            top = (count, heard[start + blocks[0].b][1], heard[start + blocks[-1].b + blocks[-1].size - 1][2])
    return top


def main():
    out = Path(sys.argv[1])
    out.mkdir(parents=True, exist_ok=True)
    model = WhisperModel("large-v3", device="cpu", compute_type="int8")
    for pair in sys.argv[2:]:
        audio, sheet = (Path(p) for p in pair.split("=", 1))
        subprocess.run([sys.executable, "-m", "demucs", "--two-stems=vocals", "-n", "htdemucs",
                        "-o", str(out / "stems"), str(audio)], check=True)
        voice = out / "stems" / "htdemucs" / audio.stem / "vocals.wav"
        reads = {"voice": read(model, voice), "mix": read(model, audio)}
        lines = [ln for ln in sheet.read_text().splitlines() if ln.strip() and not ln.startswith("[")]
        table = []
        for line in lines:
            row = {"line": line, "words": len(words(line))}
            for name, heard in reads.items():
                row[name], row[f"{name}_start"], row[f"{name}_end"] = best(line, heard)
            table.append(row)
        (out / f"{audio.stem}.big.json").write_text(json.dumps({"reads": reads, "lines": table}, indent=1))
        print(f"== {audio.stem}")
        for row in table:
            start, end = (row["voice_start"], row["voice_end"]) if row["voice"] >= row["mix"] else (
                row["mix_start"], row["mix_end"])
            print(f"ROW {row['voice']}/{row['mix']} of {row['words']}  {start}-{end}  | {row['line']}")
        for name, heard in reads.items():
            print(f"HEARD {name}: " + " ".join(h[0] for h in heard), flush=True)


if __name__ == "__main__":
    main()
