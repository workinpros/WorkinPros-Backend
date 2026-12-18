#!/bin/bash
# Deploy guard (Gabriel, Dec 18 2026): a website branch may only be
# deployed if it contains EVERYTHING on live main — otherwise the
# deploy silently drops fixes that are already live (the first #85
# deploy dropped #266 exactly this way). If this guard fails, merge
# main into the branch (or merge the branch into main) and build from
# the merged tree, like the second #85 deploy.
#
# Usage: smoke/guard_branch.sh <website-repo-dir> <branch-or-commit>
# The second argument may be a branch name (checked as origin/<branch>)
# or an exact commit sha — pass the sha of the tree you are about to
# build when it was produced locally, so a local build that differs
# from the GitHub branch can't slip past (Claude review, Dec 18).
# Exit 0 = safe to build/deploy. Exit 1 = NOT safe. Exit 2 = usage.
set -u
REPO="${1:-}"
TARGET="${2:-}"
if [ -z "$REPO" ] || [ -z "$TARGET" ]; then
  echo "usage: guard_branch.sh <website-repo-dir> <branch-or-commit>" >&2
  exit 2
fi
cd "$REPO" || exit 2
git fetch origin --quiet || { echo "GUARD: fetch failed" >&2; exit 2; }
if git rev-parse --verify --quiet "origin/$TARGET" >/dev/null; then
  REF="origin/$TARGET"
elif git rev-parse --verify --quiet "$TARGET^{commit}" >/dev/null; then
  REF="$TARGET"
else
  echo "GUARD FAIL: $TARGET not found as a branch or commit" >&2
  exit 1
fi
if git merge-base --is-ancestor origin/main "$REF"; then
  echo "GUARD OK: $TARGET ($(git rev-parse --short "$REF")) contains everything on live main ($(git rev-parse --short origin/main))"
  exit 0
fi
echo "GUARD FAIL: $TARGET does NOT contain live main $(git rev-parse --short origin/main)." >&2
echo "Merge main into the branch (or the branch into main) and build from the merged tree instead." >&2
exit 1
