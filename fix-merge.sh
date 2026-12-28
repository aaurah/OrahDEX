#!/usr/bin/env bash
set -euo pipefail

repo_root="$(git rev-parse --show-toplevel)"
cd "$repo_root"

index_lock="$(git rev-parse --git-path index.lock)"
packed_refs_lock="$(git rev-parse --git-path packed-refs.lock)"
if [[ -e "$index_lock" || -e "$packed_refs_lock" ]]; then
  echo "Refusing automatic cleanup: a Git lock file exists. Confirm no Git process is active, then inspect the lock manually."
  exit 1
fi

if [[ -n "$(git status --porcelain=v1)" ]]; then
  echo "Refusing automatic cleanup: the working tree has changes. Preserve or review them before continuing."
  exit 1
fi

echo "No cleanup was performed. This script never removes lock files, prunes remote refs, or deletes branches."
git status -sb
