#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
cd "$ROOT_DIR"
IMAGE_NAME="${OPENCLAW_SANDBOX_IMAGE:-openclaw-sandbox:trixie-slim}"
if ! docker image inspect "$IMAGE_NAME" >/dev/null 2>&1; then
  OPENCLAW_SANDBOX_IMAGE="$IMAGE_NAME" bash scripts/sandbox-setup.sh
fi
if [[ -n "${OPENCLAW_WORKTREE_SOURCE_STABLE_VERSION:-}" ]]; then
  STABLE_INSTALL="$(mktemp -d)"
  trap 'rm -rf "$STABLE_INSTALL"' EXIT
  npm install --prefix "$STABLE_INSTALL" --no-audit --no-fund --omit=dev "openclaw@$OPENCLAW_WORKTREE_SOURCE_STABLE_VERSION"
  export OPENCLAW_WORKTREE_SOURCE_STABLE_CLI="$STABLE_INSTALL/node_modules/openclaw/openclaw.mjs"
fi
OPENCLAW_WORKTREE_SOURCE_E2E=1 node scripts/run-vitest.mjs run --config test/vitest/vitest.e2e.config.ts test/e2e/worktree-source-capture.e2e.test.ts --maxWorkers=1
