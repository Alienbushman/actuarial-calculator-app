#!/usr/bin/env bash
# Enable this repo's tracked git hooks. Run ONCE PER CLONE.
#
#   ./scripts/install-hooks.sh
#
# One line of real work: point git at .githooks/ instead of .git/hooks/.
#
# WHY THIS STEP CANNOT BE AUTOMATED AWAY. Git deliberately does not run tracked
# hooks on clone — doing so would make `git clone` arbitrary code execution from
# whoever wrote the repo. So a per-clone opt-in is unavoidable. It is stated
# here rather than hidden, because the failure this whole mechanism guards
# against is a check that CLAIMS enforcement it does not have.
#
# Until this has been run in a given clone, `.githooks/pre-push` does nothing at
# all. Check with `git config core.hooksPath`.
set -uo pipefail

cd "$(dirname "$0")/.." || exit 2

if [ ! -d .githooks ]; then
  echo "install-hooks: .githooks/ not found — is this the repo root?" >&2
  exit 2
fi

git config core.hooksPath .githooks || {
  echo "install-hooks: failed to set core.hooksPath." >&2
  exit 1
}

# Git does not require the +x bit when hooksPath is used on Windows, but set it
# where the filesystem supports it so the hook behaves identically on POSIX.
chmod +x .githooks/* 2>/dev/null || true

echo "install-hooks: core.hooksPath -> $(git config core.hooksPath)"
echo
echo "  Enabled for THIS CLONE ONLY. Every clone needs this once."
echo
echo "  pre-push runs scripts/nameguard.sh and REFUSES the push on any non-zero"
echo "  exit, including exit 2 (missing or empty .nameguard). There is no CI"
echo "  behind it — deliberately — because a leak guard has to fire BEFORE the"
echo "  commit reaches anyone else's servers."
echo
echo "  Verify:     git config core.hooksPath      # expect .githooks"
echo "  Check now:  ./scripts/nameguard.sh"
