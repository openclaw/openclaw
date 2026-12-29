#!/usr/bin/env bash
set -euo pipefail
[[ "$RUNNER_OS" == Linux || "$RUNNER_OS" == macOS ]]
source_root="$(cd "$GITHUB_ACTION_PATH/../../.." && pwd -P)"
stage="$(mktemp -d "$RUNNER_TEMP/posix-git-owner.XXXXXXXX")"
trap 'rm -rf -- "$stage"' EXIT
entry=.github/actions/prepare-posix-git-owner/owner.mts
# Keep the relative imports with the pinned action. The target can have
# different helper bytes and may have no packages installed.
for file in "$entry" scripts/lib/managed-child-process.mts \
  scripts/lib/managed-cleanup-handoff.mts scripts/lib/vitest-resource-ownership.mts \
  scripts/lib/windows-taskkill.mjs scripts/windows-cmd-helpers.mjs \
  scripts/pr-lib/dependency-lifetime-inherit.cjs; do
  mkdir -p "$stage/${file%/*}"
  cp "$source_root/$file" "$stage/$file"
done
printf 'owner-path=%s\n' "$stage/$entry" >> "$GITHUB_OUTPUT"
trap - EXIT
