#!/usr/bin/env bash
# Lands one data file a scheduled job wrote onto main THROUGH A PULL REQUEST (main refuses direct
# pushes: ruleset "Require pull request on main", 3 Dec 2026). The PR merges only after its own
# check.yml run is green; anything else is a NAMED STOP and a red run, never a quiet exit 0.
# usage: land-data-pr.sh <file> <branch> <commit title>   (needs GH_TOKEN and REPO in the env)
# Waits are bounded: LAND_APPEAR_SECS (check run appears, default 180), LAND_CHECK_SECS (default 600).
set -uo pipefail
file=${1:?file}; branch=${2:?branch}; title=${3:?title}
: "${REPO:?REPO (owner/repo) is required}"
appear=${LAND_APPEAR_SECS:-180}; budget=${LAND_CHECK_SECS:-600}; nap=${LAND_POLL_SECS:-10}
stop() { echo "NAMED STOP [$1] $2"; exit 1; }

git add -- "$file" || stop DATA_FILE_MISSING "$file could not be staged"
if git diff --cached --quiet; then echo "UNCHANGED $file matches main; nothing to land"; exit 0; fi
git config user.name 'github-actions[bot]'
git config user.email '41898282+github-actions[bot]@users.noreply.github.com'
git checkout -q -b "$branch" && git commit -q -m "$title" && git push -q origin "$branch" \
  || stop DATA_BRANCH_PUSH_FAILED "could not push $branch"
sha=$(git rev-parse HEAD)

if ! out=$(gh pr create --repo "$REPO" --base main --head "$branch" --title "$title" \
  --body "Made by the scheduled job from live receipts. Merges itself once its check run is green." 2>&1); then
  if grep -qi 'not permitted to create or approve pull requests' <<<"$out"; then
    stop ACTIONS_CANNOT_OPEN_PR "$REPO Settings > Actions > General > Workflow permissions: 'Allow GitHub Actions to create and approve pull requests' is off; $file was pushed to $branch but is NOT on main"
  fi
  stop PR_CREATE_FAILED "$(head -c 300 <<<"$out")"
fi
pr=$(grep -oE '/pull/[0-9]+' <<<"$out" | tail -1 | tr -dc 0-9)
[ -n "$pr" ] || stop PR_CREATE_FAILED "no PR number in: $(head -c 200 <<<"$out")"
echo "OPENED #$pr ($sha)"

# A PR opened with the workflow token gets its check run parked as action_required: approve it.
rid=''; deadline=$((SECONDS + appear))
while [ -z "$rid" ]; do
  rid=$(gh run list --repo "$REPO" --workflow check.yml --event pull_request --commit "$sha" --limit 1 --json databaseId -q '.[0].databaseId // empty' 2>/dev/null || true)
  [ -n "$rid" ] && break
  [ "$SECONDS" -lt "$deadline" ] || stop SNAPSHOT_CHECK_MISSING "no check.yml run for #$pr ($sha) in ${appear}s; PR left open"
  sleep "$nap"
done
gh api -X POST "repos/$REPO/actions/runs/$rid/approve" >/dev/null 2>&1 || true

deadline=$((SECONDS + budget))
while :; do
  state=$(gh run view "$rid" --repo "$REPO" --json status,conclusion -q '.status + " " + (.conclusion // "")' 2>/dev/null) || state='unreadable '
  case "$state" in
    'completed success') break ;;
    completed*) stop SNAPSHOT_CHECK_RED "check run $rid for #$pr ended '${state#completed }'; PR left open, main unchanged" ;;
  esac
  [ "$SECONDS" -lt "$deadline" ] || stop SNAPSHOT_CHECK_TIMEOUT "check run $rid for #$pr still '$state' after ${budget}s; PR left open"
  sleep "$nap"
done

gh pr merge "$pr" --repo "$REPO" --squash --delete-branch --match-head-commit "$sha" >/dev/null 2>&1 \
  || stop SNAPSHOT_MERGE_FAILED "#$pr was green but GitHub refused the merge"
[ "$(gh pr view "$pr" --repo "$REPO" --json state -q .state 2>/dev/null)" = MERGED ] \
  || stop SNAPSHOT_MERGE_UNCONFIRMED "#$pr merge was sent but GitHub does not show it MERGED"
echo "LANDED #$pr $file on main"
