#!/usr/bin/env bash
# Name guard — see CLAUDE.md "Non-negotiables / Name guard".
#
# Applies to every alienbushman.com sub-app, this one included. Fails if any
# forbidden string appears in tracked file contents, tracked filenames, or
# commit metadata — author, committer, subject AND body.
#
#   ./scripts/nameguard.sh          # check now
#   ./scripts/install-hooks.sh      # enforce on every push — ONCE PER CLONE
#
# ENFORCEMENT, STATED HONESTLY. `.githooks/pre-push` runs this script and
# refuses the push on ANY non-zero exit. Git will not enable a tracked hook by
# itself — that would make `git clone` arbitrary code execution — so it applies
# ONLY to clones where `scripts/install-hooks.sh` has been run. Verify with
# `git config core.hooksPath`; it should print `.githooks`.
#
# THERE IS NO CI, DELIBERATELY. A workflow would need the forbidden strings as
# repository secrets — uploading the very strings this guard protects, to a
# third party, in order to protect them — and it would fire AFTER the push, once
# the leak is already on someone else's servers, where force-push does not
# dependably remove unreachable objects. Pre-push, locally, is the only point
# that can prevent rather than merely detect. Do not "fix" this by adding a
# workflow.
#
# KNOWN GAPS, recorded rather than papered over:
#   - Untracked working-tree files are NOT scanned. They cannot be pushed, so
#     that is correct for this boundary — but they CAN reach a docker image if
#     the Dockerfile ever copies the working tree wholesale. This repo's
#     Dockerfile copies only named paths; keep it that way.
#   - `git grep -I` skips binary files, so a name inside a PDF or spreadsheet
#     fixture is invisible to this guard.
#
# The forbidden strings live in `.nameguard` (untracked). If that file is
# missing this script FAILS rather than passing vacuously — a guard that
# silently does nothing is worse than no guard, because it reads as a green
# check.
set -uo pipefail

cd "$(dirname "$0")/.." || exit 2

if [ ! -f .nameguard ]; then
  echo "nameguard: .nameguard not found."
  echo "  cp .nameguard.example .nameguard   # then fill it in (it is gitignored)"
  exit 2
fi

set -a
# shellcheck disable=SC1091
. ./.nameguard
set +a

if [ -z "${FORBIDDEN_NAMES:-}" ]; then
  echo "nameguard: FORBIDDEN_NAMES is empty in .nameguard — refusing to pass vacuously."
  exit 2
fi

fail=0
IFS=',' read -ra NAMES <<< "$FORBIDDEN_NAMES"

for raw in "${NAMES[@]}"; do
  n="$(printf '%s' "$raw" | sed 's/^[[:space:]]*//;s/[[:space:]]*$//')"
  [ -z "$n" ] && continue

  # 1. tracked file CONTENTS (excluding the guard files themselves)
  if git grep -I -i -n -- "$n" -- . ':!.nameguard' ':!.nameguard.example' ':!scripts/nameguard.sh' >/dev/null 2>&1; then
    echo "nameguard: LEAK in tracked file contents:"
    git grep -I -i -n -- "$n" -- . ':!.nameguard' ':!.nameguard.example' ':!scripts/nameguard.sh'
    fail=1
  fi

  # 2. tracked FILENAMES
  if git ls-files | grep -i -- "$n" >/dev/null 2>&1; then
    echo "nameguard: LEAK in tracked filename:"
    git ls-files | grep -i -- "$n"
    fail=1
  fi

  # 3. commit METADATA (author, committer, subject, BODY)
  # %b matters: a name written into a long commit body would otherwise be
  # caught only if it also happened to land in the subject line.
  if git log --format='%an %ae %cn %ce %s %b' 2>/dev/null | grep -i -- "$n" >/dev/null 2>&1; then
    echo "nameguard: LEAK in commit metadata (author/committer/subject/body)."
    echo "  Do NOT rewrite history autonomously — flag this to the operator."
    fail=1
  fi
done

if [ "$fail" -eq 0 ]; then
  echo "nameguard: clean (${#NAMES[@]} pattern(s) checked)"
fi
exit "$fail"
