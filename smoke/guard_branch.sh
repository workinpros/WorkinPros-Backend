#!/bin/bash
# Deploy guard (Gabriel, Dec 18 2026): a website branch may only be
# deployed if it contains EVERYTHING on live main — otherwise the
# deploy silently drops fixes that are already live (the first #85
# deploy dropped #266 exactly this way). If this guard fails, merge
# main into the branch (or merge the branch into main) and build from
# the merged tree, like the second #85 deploy.
#
# Backend check (Gabriel's OK, Dec 18 2026): when a deploy directory
# is passed as the third argument, the guard ALSO compares the deploy
# copy's backend (worker/ + wrangler.toml) against backend main, file
# by file, and fails on any difference. Twice on Dec 18 a deploy copy
# carried an older backend than the repo (the #85 rebuild and site
# batch 4's first copy, which briefly rolled back the #8/#48 backend
# fixes). A deploy copy must always take its backend fresh from this
# repo's main — this check makes that a rule the script enforces, not
# a step someone has to remember.
#
# Usage: smoke/guard_branch.sh <website-repo-dir> <branch-or-commit> [deploy-dir]
# The second argument may be a branch name (checked as origin/<branch>)
# or an exact commit sha — pass the sha of the tree you are about to
# build when it was produced locally, so a local build that differs
# from the GitHub branch can't slip past (Claude review, Dec 18).
# Exit 0 = safe to build/deploy. Exit 1 = NOT safe. Exit 2 = usage.
set -u
# Resolve this script's own repo (the backend repo) NOW, before the
# script cd's into the website repo — afterwards a relative $0 no
# longer resolves (caught in the first test run, Dec 18).
BACKEND_REPO="$(cd "$(dirname "$0")/.." && pwd)"
REPO="${1:-}"
TARGET="${2:-}"
DEPLOY_DIR="${3:-}"
if [ -z "$REPO" ] || [ -z "$TARGET" ]; then
  echo "usage: guard_branch.sh <website-repo-dir> <branch-or-commit> [deploy-dir]" >&2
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
else
  echo "GUARD FAIL: $TARGET does NOT contain live main $(git rev-parse --short origin/main)." >&2
  echo "Merge main into the branch (or the branch into main) and build from the merged tree instead." >&2
  exit 1
fi

# Optional backend check: the deploy copy's backend must match this
# repo's main exactly (content hashes, plus no extra files).
if [ -n "$DEPLOY_DIR" ]; then
  if [ ! -d "$DEPLOY_DIR/worker" ]; then
    echo "GUARD FAIL: $DEPLOY_DIR has no worker/ directory — not a deploy copy." >&2
    exit 1
  fi
  git -C "$BACKEND_REPO" fetch origin --quiet || { echo "GUARD: backend fetch failed" >&2; exit 2; }
  EXPECTED=$(git -C "$BACKEND_REPO" ls-tree -r --format='%(objectname) %(path)' origin/main -- worker wrangler.toml | sort -k2)
  ACTUAL=$(printf '%s\n' "$EXPECTED" | while read -r _hash path; do
    if [ -f "$DEPLOY_DIR/$path" ]; then
      printf '%s %s\n' "$(git hash-object "$DEPLOY_DIR/$path")" "$path"
    else
      printf 'MISSING %s\n' "$path"
    fi
  done | sort -k2)
  EXTRA=$(cd "$DEPLOY_DIR" && find worker -type f | sort | while read -r f; do
    printf '%s\n' "$EXPECTED" | grep -q " $f\$" || echo "$f"
  done)
  if [ "$EXPECTED" = "$ACTUAL" ] && [ -z "$EXTRA" ]; then
    echo "GUARD OK: deploy copy backend matches backend main ($(git -C "$BACKEND_REPO" rev-parse --short origin/main)) exactly."
    exit 0
  fi
  echo "GUARD FAIL: deploy copy backend does NOT match backend main $(git -C "$BACKEND_REPO" rev-parse --short origin/main)." >&2
  diff <(printf '%s\n' "$EXPECTED") <(printf '%s\n' "$ACTUAL") | head -20 >&2
  if [ -n "$EXTRA" ]; then
    echo "Extra files in the deploy copy's worker/ that backend main does not have:" >&2
    printf '%s\n' "$EXTRA" | head -20 >&2
  fi
  echo "Rebuild the deploy copy with the backend taken fresh from backend main." >&2
  exit 1
fi
exit 0
