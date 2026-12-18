#!/usr/bin/env bash
# Makes a new git worktree ready to run: installs the dependencies and gives it
# settings, which a worktree starts without (config/ is not in git).
#
# By default the settings point at the mock server (see "Mock data" in
# CONTRIBUTING.md), so nothing in the worktree knows a real media server and
# screenshots taken in it are safe to share. With --real it copies config/ and
# .env.local from the main checkout instead.
#
# Nothing that is already there is overwritten, so it is safe to run again.
#
# Usage: worktree-setup.sh [--real]
set -euo pipefail

mode="${1:-}"

if [ -n "$mode" ] && [ "$mode" != '--real' ]; then
  echo 'Usage: worktree-setup.sh [--real]' >&2
  exit 1
fi

root="$(git rev-parse --show-toplevel)"
# The main checkout is the first entry
main="$(git worktree list --porcelain | sed -n '1s/^worktree //p')"

cd "$root"
pnpm install --frozen-lockfile

if [ "$root" = "$main" ]; then
  echo 'This is the main checkout, so its settings are left alone.'
  exit 0
fi

mkdir -p config

if [ "$mode" = '--real' ]; then
  for file in "$main"/config/* "$main"/.env.local; do
    target="${file#"$main"/}"

    if [ -f "$file" ] && [ ! -e "$target" ]; then
      cp -p "$file" "$target"
      echo "Copied $target from the main checkout."
    fi
  done
elif [ ! -e config/settings.json ]; then
  cp .github/scripts/mock-settings.json config/settings.json
  echo 'Wrote the mock settings to config/settings.json. Start the mock with:'
  echo '  node .github/scripts/mock-server.mjs'
fi

# Your own untracked Claude Code settings for this repository, if you keep any
if [ -f "$main/.claude/settings.local.json" ] && [ ! -e .claude/settings.local.json ]; then
  mkdir -p .claude
  ln -s "$main/.claude/settings.local.json" .claude/settings.local.json
fi
