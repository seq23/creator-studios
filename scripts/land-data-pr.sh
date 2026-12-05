#!/usr/bin/env bash
# Lands one data file a scheduled job wrote onto main THROUGH A PULL REQUEST (main refuses direct
# pushes: ruleset "Require pull request on main", 3 Dec 2026). The PR merges only after every
# workflow run on it is green; anything else is a NAMED STOP and a red run, never a quiet exit 0.
# usage: land-data-pr.sh <file> <branch> <commit title>   (needs GH_TOKEN and REPO in the env)
# Waits are bounded: LAND_APPEAR_SECS (check.yml run appears, default 180), LAND_CHECK_SECS (all runs green, default 600).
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
  --body "Made by the scheduled job from live receipts. Merges itself once every check run on it is green." 2>&1); then
  if grep -qi 'not permitted to create or approve pull requests' <<<"$out"; then
    stop ACTIONS_CANNOT_OPEN_PR "$REPO Settings > Actions > General > Workflow permissions: 'Allow GitHub Actions to create and approve pull requests' is off; $file was pushed to $branch but is NOT on main"
  fi
  stop PR_CREATE_FAILED "$(head -c 300 <<<"$out")"
fi
pr=$(grep -oE '/pull/[0-9]+' <<<"$out" | tail -1 | tr -dc 0-9)
[ -n "$pr" ] || stop PR_CREATE_FAILED "no PR number in: $(head -c 200 <<<"$out")"
echo "OPENED #$pr ($sha)"

# A PR opened with the workflow token gets EVERY workflow run parked as action_required, and GitHub
# fails any run still parked once the PR merges and its branch goes ("workflow file issue", 0 jobs:
# ship-ready-baseline on #127/#128, 4 Dec 2026). So approve every parked run for this commit and merge
# only when all of them are green; a run we cannot read, approve or finish is a named stop.
list_runs() {
  gh api "repos/$REPO/actions/runs?head_sha=$sha&event=pull_request&per_page=100" \
    -q '.workflow_runs[] | "\(.id) \(.path) \(.status) \(.conclusion // "-")"' 2>/dev/null
}
runs=''; deadline=$((SECONDS + appear))
while :; do
  runs=$(list_runs) || runs=''
  grep -q ' \.github/workflows/check\.yml ' <<<"$runs" && break
  [ "$SECONDS" -lt "$deadline" ] || stop SNAPSHOT_CHECK_MISSING "no check.yml run for #$pr ($sha) in ${appear}s; PR left open"
  sleep "$nap"
done

approved=' '; deadline=$((SECONDS + budget))
while :; do
  waiting=''
  while read -r id path status concl; do
    [ -n "$id" ] || continue
    name=${path##*/}
    if [ "$status" = action_required ] || [ "$concl" = action_required ]; then
      case "$approved" in *" $id "*) ;; *)
        gh api -X POST "repos/$REPO/actions/runs/$id/approve" >/dev/null 2>&1 \
          || stop RUN_APPROVE_FAILED "could not approve $name run $id for #$pr; PR left open, main unchanged"
        approved="$approved$id " ;; esac
      waiting="$waiting $name:parked"
    elif [ "$status" != completed ]; then
      waiting="$waiting $name:$status"
    else
      case "$concl" in
        success|skipped|neutral) ;;
        *) stop SNAPSHOT_CHECK_RED "$name run $id for #$pr ended '$concl'; PR left open, main unchanged" ;;
      esac
    fi
  done <<<"$runs"
  [ -z "$waiting" ] && [ -n "$runs" ] && break
  [ "$SECONDS" -lt "$deadline" ] || stop SNAPSHOT_CHECK_TIMEOUT "#$pr runs not green after ${budget}s:${waiting:- unreadable}; PR left open"
  sleep "$nap"
  runs=$(list_runs) || runs=''
done

gh pr merge "$pr" --repo "$REPO" --squash --delete-branch --match-head-commit "$sha" >/dev/null 2>&1 \
  || stop SNAPSHOT_MERGE_FAILED "#$pr was green but GitHub refused the merge"
[ "$(gh pr view "$pr" --repo "$REPO" --json state -q .state 2>/dev/null)" = MERGED ] \
  || stop SNAPSHOT_MERGE_UNCONFIRMED "#$pr merge was sent but GitHub does not show it MERGED"
echo "LANDED #$pr $file on main"
