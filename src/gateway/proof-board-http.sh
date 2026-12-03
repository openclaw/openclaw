#!/usr/bin/env bash
set -euo pipefail

repo_root="${GITHUB_WORKSPACE:-$(git rev-parse --show-toplevel)}"
cd "$repo_root"
export OPENCLAW_EXPECT_BOARD_COMPRESSION=1
pnpm exec tsx src/gateway/proof-board-http.mts
