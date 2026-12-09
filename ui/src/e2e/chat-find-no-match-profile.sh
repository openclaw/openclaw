#!/usr/bin/env bash
set -euo pipefail
root="$PWD/.artifacts/chat-find-no-match-profile"
mkdir -p "$root"
cp ui/src/components/markdown-visible-text.ts "$root/visible-head.ts"
cp ui/src/pages/chat/chat-transcript-query.ts "$root/query-head.ts"
finish() {
  rc=$?
  cp "$root/visible-head.ts" ui/src/components/markdown-visible-text.ts
  cp "$root/query-head.ts" ui/src/pages/chat/chat-transcript-query.ts
  echo "COMPARISON_EXIT=$rc"
  tar -czf .artifacts/chat-find-no-match-profile-results.tar.gz -C .artifacts/chat-find-no-match-profile --exclude='*-ui' --exclude='staged-*' --exclude='served-ui' .
  exit "$rc"
}
trap finish EXIT
nproc > "$root/capacity.txt"
free -m >> "$root/capacity.txt"
sha256sum ui/src/components/markdown-visible-text.ts ui/src/pages/chat/chat-transcript-query.ts > "$root/fix-source-sha256.txt"
echo STAGE=runtime-build
pnpm build:runtime > "$root/runtime-build.log" 2>&1
echo STAGE=fix-ui-build
pnpm ui:build > "$root/fix-ui-build.log" 2>&1
cp -a dist/control-ui "$root/fix-ui"
git show 34aedde020887ef0e14644a83a8e23788651c9db:ui/src/components/markdown-visible-text.ts > ui/src/components/markdown-visible-text.ts
git show 34aedde020887ef0e14644a83a8e23788651c9db:ui/src/pages/chat/chat-transcript-query.ts > ui/src/pages/chat/chat-transcript-query.ts
sha256sum ui/src/components/markdown-visible-text.ts ui/src/pages/chat/chat-transcript-query.ts > "$root/main-source-sha256.txt"
echo STAGE=main-ui-build
pnpm ui:build > "$root/main-ui-build.log" 2>&1
cp -a dist/control-ui "$root/main-ui"
cp "$root/visible-head.ts" ui/src/components/markdown-visible-text.ts
cp "$root/query-head.ts" ui/src/pages/chat/chat-transcript-query.ts
echo STAGE=profile-no-match
OPENCLAW_UI_E2E_ARTIFACT_DIR="$root" node scripts/run-vitest.mjs run --config ui/src/e2e/chat-find-no-match-profile.config.ts --configLoader runner ui/src/e2e/chat-find-no-match-profile.e2e.test.ts --maxWorkers=1 > "$root/browser.log" 2>&1
grep FIND_PROFILE "$root/browser.log"
