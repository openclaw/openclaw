#!/usr/bin/env bash
set -euo pipefail
root="$PWD/.artifacts/chat-find-boundary"
mkdir -p "$root"
cp ui/src/components/markdown-visible-text.ts "$root/visible-head.ts"
cp ui/src/pages/chat/chat-transcript-query.ts "$root/query-head.ts"
finish() {
  rc=$?
  cp "$root/visible-head.ts" ui/src/components/markdown-visible-text.ts
  cp "$root/query-head.ts" ui/src/pages/chat/chat-transcript-query.ts
  echo "COMPARISON_EXIT=$rc"
  tar -czf .artifacts/chat-find-boundary-results.tar.gz -C .artifacts/chat-find-boundary --exclude='*-ui' --exclude='staged-*' --exclude='served-ui' .
  exit "$rc"
}
trap finish EXIT
nproc > "$root/capacity.txt"
free -m >> "$root/capacity.txt"
sha256sum ui/src/components/markdown-visible-text.ts ui/src/pages/chat/chat-transcript-query.ts > "$root/fix-source-sha256.txt"
echo STAGE=focused-tests
pnpm --dir ui test run src/pages/chat/chat-thread-search.test.ts src/components/markdown-community-math.test.ts --maxWorkers=1 > "$root/focused-tests.log" 2>&1
echo STAGE=ui-types
pnpm tsgo:ui > "$root/ui-types.log" 2>&1
echo STAGE=scoped-format
pnpm format:check ui/src/components/markdown-visible-text.ts ui/src/pages/chat/chat-transcript-query.ts ui/src/pages/chat/chat-thread-search.test.ts docs/web/control-ui/chat.md > "$root/format.log" 2>&1
echo STAGE=scoped-lint
node scripts/run-oxlint.mjs --openclaw-focused-config ui/src/components/markdown-visible-text.ts ui/src/pages/chat/chat-transcript-query.ts ui/src/pages/chat/chat-thread-search.test.ts > "$root/lint.log" 2>&1
echo STAGE=runtime-build
pnpm build:runtime > "$root/runtime-build.log" 2>&1
echo STAGE=fix-ui-build
pnpm ui:build > "$root/fix-ui-build.log" 2>&1
cp -a dist/control-ui "$root/fix-ui"
echo STAGE=after-browser-proof
OPENCLAW_CHAT_FIND_PROOF_STAGE=after OPENCLAW_UI_E2E_ARTIFACT_DIR="$root/after" node scripts/run-vitest.mjs run --config ui/src/e2e/chat-find-title-phrase.proof.config.ts --configLoader runner ui/src/e2e/chat-find-title-phrase.proof.e2e.test.ts --maxWorkers=1 > "$root/after-browser.log" 2>&1
git show 34aedde020887ef0e14644a83a8e23788651c9db:ui/src/components/markdown-visible-text.ts > ui/src/components/markdown-visible-text.ts
git show 34aedde020887ef0e14644a83a8e23788651c9db:ui/src/pages/chat/chat-transcript-query.ts > ui/src/pages/chat/chat-transcript-query.ts
sha256sum ui/src/components/markdown-visible-text.ts ui/src/pages/chat/chat-transcript-query.ts > "$root/main-source-sha256.txt"
echo STAGE=main-ui-build
pnpm ui:build > "$root/main-ui-build.log" 2>&1
cp -a dist/control-ui "$root/main-ui"
cp "$root/visible-head.ts" ui/src/components/markdown-visible-text.ts
cp "$root/query-head.ts" ui/src/pages/chat/chat-transcript-query.ts
echo STAGE=five-alternating-pairs
OPENCLAW_UI_E2E_ARTIFACT_DIR="$root" node scripts/run-vitest.mjs run --config ui/src/e2e/chat-find-no-match-repeat.config.ts --configLoader runner ui/src/e2e/chat-find-no-match-repeat.e2e.test.ts --maxWorkers=1 > "$root/browser.log" 2>&1
cat "$root/performance.txt"
