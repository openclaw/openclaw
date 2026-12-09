#!/usr/bin/env bash
set -uo pipefail
root="$PWD/.artifacts/chat-find-ready/qualification/attempt2"
mkdir -p "$root"
base=2217dcec0a6aef7fa434b61edc3ae2aca87bdcde
head=95bb1475b04b7ff6137915fb99e2a55204b3d799
cp ui/src/components/markdown-visible-text.ts "$root/visible-head.ts"
cp ui/src/pages/chat/chat-transcript-query.ts "$root/query-head.ts"
started=$(date +%s)
restore() {
  cp "$root/visible-head.ts" ui/src/components/markdown-visible-text.ts
  cp "$root/query-head.ts" ui/src/pages/chat/chat-transcript-query.ts
}
finish() {
  rc=$?
  trap - EXIT
  restore
  sha256sum ui/src/components/markdown-visible-text.ts ui/src/pages/chat/chat-transcript-query.ts > "$root/restored-source-sha256.txt"
  cmp "$root/visible-head.ts" ui/src/components/markdown-visible-text.ts && cmp "$root/query-head.ts" ui/src/pages/chat/chat-transcript-query.ts
  restored=$?
  printf 'payload_exit=%s\nsource_restore_exit=%s\nelapsed_seconds=%s\n' "$rc" "$restored" "$(( $(date +%s) - started ))" > "$root/payload-complete.txt"
  tar -czf .artifacts/chat-find-ready-results.tar.gz -C "$root" --exclude='*-ui' .
  echo "QUALIFICATION_PAYLOAD_EXIT=$rc SOURCE_RESTORE_EXIT=$restored"
  exit "$rc"
}
trap finish EXIT
trap 'exit 124' TERM INT
check() {
  local name=$1; shift
  local start=$(date +%s)
  echo "STAGE=$name"
  "$@" > "$root/$name.log" 2>&1
  local rc=$?
  printf 'exit=%s\nelapsed_seconds=%s\ncommand=' "$rc" "$(( $(date +%s) - start ))" > "$root/$name.receipt"
  printf '%q ' "$@" >> "$root/$name.receipt"; printf '\n' >> "$root/$name.receipt"
  echo "STAGE_COMPLETE=$name EXIT=$rc ELAPSED=$(( $(date +%s) - start ))"
  return "$rc"
}
{
  printf 'source_head=%s\npinned_base=%s\ntransport_head=' "$head" "$base"
  git rev-parse HEAD
  cat ui/src/e2e/chat-find-ready-source.sha256
  sha256sum pnpm-lock.yaml
  (cd ui && node -p "require('solid-js/package.json').version")
  nproc; free -m; df -h .
} > "$root/identity-capacity.txt" 2>&1
sha256sum --check ui/src/e2e/chat-find-ready-source.sha256 > "$root/final-source-match.log" 2>&1 || exit 1
sha256sum ui/src/components/markdown-visible-text.ts ui/src/pages/chat/chat-transcript-query.ts > "$root/head-source-sha256.txt"
overall=0
check focused-tests pnpm --dir ui test run src/pages/chat/chat-thread-search.test.ts src/components/markdown-community-math.test.ts --maxWorkers=1 & tests=$!
check ui-types pnpm tsgo:ui & types=$!
check scoped-format pnpm format:check ui/src/components/markdown-visible-text.ts ui/src/pages/chat/chat-transcript-query.ts ui/src/pages/chat/chat-thread-search.test.ts docs/web/control-ui/chat.md & fmt=$!
check scoped-lint node scripts/run-oxlint.mjs --openclaw-focused-config ui/src/components/markdown-visible-text.ts ui/src/pages/chat/chat-transcript-query.ts ui/src/pages/chat/chat-thread-search.test.ts & lint=$!
for job in "$tests" "$types" "$fmt" "$lint"; do wait "$job" || overall=1; done
check runtime-build pnpm build:runtime || exit 1
check head-ui-build pnpm ui:build || exit 1
check seeded-after env OPENCLAW_CHAT_FIND_PROOF_STAGE=after OPENCLAW_UI_E2E_ARTIFACT_DIR="$root/seeded-after" node scripts/run-vitest.mjs run --config ui/src/e2e/chat-find-ready-seeded.config.ts --configLoader runner ui/src/e2e/chat-find-ready-seeded.e2e.test.ts --maxWorkers=1 || overall=1
check stock-after timeout --signal=TERM --kill-after=30 600 env OPENCLAW_CHAT_FIND_PROOF_STAGE=after OPENCLAW_UI_E2E_ARTIFACT_DIR="$root/stock-after" node scripts/run-vitest.mjs run --config ui/src/e2e/chat-find-ready-stock.config.ts --configLoader runner ui/src/e2e/chat-find-ready-stock.e2e.test.ts --maxWorkers=1 || overall=1
cp ui/src/e2e/chat-find-ready-base-visible.txt ui/src/components/markdown-visible-text.ts || exit 1
cp ui/src/e2e/chat-find-ready-base-query.txt ui/src/pages/chat/chat-transcript-query.ts || exit 1
sha256sum ui/src/components/markdown-visible-text.ts ui/src/pages/chat/chat-transcript-query.ts > "$root/base-source-sha256.txt"
check base-ui-build pnpm ui:build || exit 1
check seeded-before env OPENCLAW_CHAT_FIND_PROOF_STAGE=before OPENCLAW_UI_E2E_ARTIFACT_DIR="$root/seeded-before" node scripts/run-vitest.mjs run --config ui/src/e2e/chat-find-ready-seeded.config.ts --configLoader runner ui/src/e2e/chat-find-ready-seeded.e2e.test.ts --maxWorkers=1 || overall=1
check stock-before timeout --signal=TERM --kill-after=30 600 env OPENCLAW_CHAT_FIND_PROOF_STAGE=before OPENCLAW_UI_E2E_ARTIFACT_DIR="$root/stock-before" node scripts/run-vitest.mjs run --config ui/src/e2e/chat-find-ready-stock.config.ts --configLoader runner ui/src/e2e/chat-find-ready-stock.e2e.test.ts --maxWorkers=1 || overall=1
exit "$overall"
