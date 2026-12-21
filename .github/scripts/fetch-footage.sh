#!/usr/bin/env bash
# fetch-footage.sh <url> <expected-bytes> <dest>: download the freely licensed test footage in PARTS fetched side
# by side (one slow connection took over an hour for 4 GB), each part retried and resumed, a connection that
# goes quiet dropped and resumed (curl --speed-limit/--speed-time), the whole step ended after DEADLINE seconds
# with a plain line, a file of the wrong size refused, and the seconds it took written to <dest minus .mp4>.seconds.
# Used by selftest-longvideo.yml only (public footage: no key, no private data).
set -euo pipefail
url="$1"; want="$2"; dest="$3"
PARTS="${FETCH_PARTS:-8}"           # side-by-side connections
DEADLINE="${FETCH_DEADLINE_S:-5400}" # the whole fetch; the job's own timeout is far longer, a stall must not use it up
start=$(date +%s)
fsize() { stat -c %s "$1" 2>/dev/null || stat -f %z "$1" 2>/dev/null || echo 0; }  # GNU (the runner) or BSD (a Mac)
SPEED_TIME="${FETCH_SPEED_TIME_S:-45}"  # a connection quiet this long (under 50 kB/s) is dropped and resumed
BACKOFF="${FETCH_BACKOFF_S:-5}"        # waits 1x, 2x ... 6x this between tries of one part
MAX_TIME="${FETCH_MAX_TIME_S:-900}"    # one connection at most this long, then resumed
dir="$(dirname "$dest")"; base="$dir/.fetch-parts"; mkdir -p "$base"

fetch_part() {  # <index> <first byte> <last byte>
  local i="$1" a="$2" b="$3" f="$base/part.$1" have want_n rc
  want_n=$(( b - a + 1 ))
  for attempt in $(seq 1 40); do
    have=$(fsize "$f")
    [ "$have" -ge "$want_n" ] && return 0
    if [ $(( $(date +%s) - start )) -ge "$DEADLINE" ]; then echo "footage.deadline part=$i have=$have want=$want_n"; return 1; fi
    # -C - resumes the part file; -r asks for the rest of this part's range; a quiet connection (under 50 kB/s for 45 s) is dropped
    if [ "$have" -gt 0 ]; then rng="$(( a + have ))-$b"; else rng="$a-$b"; fi
    curl -fL --connect-timeout 30 --speed-limit 51200 --speed-time "$SPEED_TIME" --max-time "$MAX_TIME" -r "$rng" -o "$f.next" "$url" >/dev/null 2>&1 && rc=0 || rc=$?
    [ -s "$f.next" ] && cat "$f.next" >> "$f" ; rm -f "$f.next"
    # a clean answer that is shorter than the range asked for: the file is not as long as it was said to be
    if [ "$rc" -eq 0 ] && [ "$(fsize "$f")" -lt "$want_n" ]; then echo "footage.part_short part=$i got=$(fsize "$f") want=$want_n"; return 1; fi
    [ "$rc" -ne 0 ] && sleep $(( attempt < 6 ? attempt * BACKOFF : 6 * BACKOFF ))
  done
  echo "footage.part_failed part=$i"
  return 1
}

size=$(( want ))
chunk=$(( (size + PARTS - 1) / PARTS ))
pids=()
for i in $(seq 0 $(( PARTS - 1 ))); do
  a=$(( i * chunk )); b=$(( a + chunk - 1 )); [ "$b" -ge "$size" ] && b=$(( size - 1 ))
  [ "$a" -gt "$b" ] && continue
  fetch_part "$i" "$a" "$b" &
  pids+=("$!")
done
fail=0
for p in "${pids[@]}"; do wait "$p" || fail=1; done
if [ "$fail" != 0 ]; then echo "footage.fetch_failed"; exit 1; fi
: > "$dest"
for i in $(seq 0 $(( PARTS - 1 ))); do
  [ -f "$base/part.$i" ] && { cat "$base/part.$i" >> "$dest"; rm -f "$base/part.$i"; }  # one part at a time: the disk holds the file once, plus one part
done
rmdir "$base" 2>/dev/null || true
got=$(fsize "$dest")
if [ "$got" != "$want" ]; then
  echo "footage.size_wrong got=$got want=$want"
  exit 1
fi
echo $(( $(date +%s) - start )) > "${dest%.mp4}.seconds"
echo "footage.fetched bytes=$got seconds=$(cat "${dest%.mp4}.seconds")"
