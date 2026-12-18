#!/bin/bash
# Deploy guard (Gabriel, Dec 18 2026): a website branch may only be
# deployed if it contains EVERYTHING on live main — otherwise the
# deploy silently drops fixes that are already live (the first #85
# deploy dropped #266 exactly this way). If this guard fails, merge
# main into the branch (or merge the branch into main) and build from
# the merged tree, like the second #85 deploy.
#
# Usage: smoke/guard_branch.sh <website-repo-dir> <branch>
# Exit 0 = safe to build/deploy. Exit 1 = NOT safe. Exit 2 = usage.
set -u
REPO="${1:-}"
BRANCH="${2:-}"
if [ -z "$REPO" ] || [ -z "$BRANCH" ]; then
  echo "usage: guard_branch.sh <website-repo-dir> <branch>" >&2
  exit 2
fi
cd "$REPO" || exit 2
git fetch origin --quiet || { echo "GUARD: fetch failed" >&2; exit 2; }
if ! git rev-parse --verify --quiet "origin/$BRANCH" >/dev/null; then
  echo "GUARD FAIL: origin/$BRANCH not found" >&2
  exit 1
fi
if git merge-base --is-ancestor origin/main "origin/$BRANCH"; then
  echo "GUARD OK: $BRANCH contains everything on live main ($(git rev-parse --short origin/main))"
  exit 0
fi
echo "GUARD FAIL: $BRANCH does NOT contain live main $(git rev-parse --short origin/main)." >&2
echo "Merge main into the branch (or the branch into main) and build from the merged tree instead." >&2
exit 1
