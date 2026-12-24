"""Get only the maker's weights we load, at a pinned revision, with no token."""
import json
import sys
from pathlib import Path

from huggingface_hub import snapshot_download

cfg = json.loads((Path(__file__).parent / "song.json").read_text())
dest = Path(sys.argv[1])
snapshot_download(
    repo_id=cfg["weights"]["repo"],
    revision=cfg["weights"]["revision"],
    allow_patterns=["acestep-v15-turbo/*", "vae/*", "Qwen3-Embedding-0.6B/*"],
    local_dir=dest,
    token=False,
)
total = 0
for part in ("acestep-v15-turbo", "vae", "Qwen3-Embedding-0.6B"):
    size = sum(f.stat().st_size for f in (dest / part).rglob("*") if f.is_file())
    if size == 0:
        sys.exit(f"MISSING_WEIGHTS {part}")
    total += size
    print(f"{part}: {size / 1e9:.2f} GB")
print(f"total: {total / 1e9:.2f} GB")
