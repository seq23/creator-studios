#!/usr/bin/env bash
# fetch-footage.sh <url> <expected-bytes> <dest>: download the freely licensed test footage with retries
# and resume, refuse a file of the wrong size, and write the seconds it took to <dest minus .mp4>.seconds.
# Used by selftest-longvideo.yml only (public footage: no key, no private data).
set -euo pipefail
url="$1"; want="$2"; dest="$3"
start=$(date +%s)
for attempt in 1 2 3 4 5 6; do
  if curl -fL --retry 3 --retry-delay 10 --connect-timeout 30 -C - -o "$dest" "$url"; then break; fi
  sleep $((attempt * 15))
done
got=$(stat -c %s "$dest" 2>/dev/null || echo 0)
if [ "$got" != "$want" ]; then
  echo "footage.size_wrong got=$got want=$want"
  exit 1
fi
echo $(( $(date +%s) - start )) > "${dest%.mp4}.seconds"
echo "footage.fetched bytes=$got seconds=$(cat "${dest%.mp4}.seconds")"
