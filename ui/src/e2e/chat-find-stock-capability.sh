#!/usr/bin/env bash
set -uo pipefail
root="$PWD/.artifacts/chat-find-stock-capability"
mkdir -p "$root"
base=2217dcec0a6aef7fa434b61edc3ae2aca87bdcde
head=95bb1475b04b7ff6137915fb99e2a55204b3d799
cp ui/src/components/markdown-visible-text.ts "$root/visible-head.ts"
cp ui/src/pages/chat/chat-transcript-query.ts "$root/query-head.ts"
started=$(date +%s)
finish() {
  rc=$?
  trap - EXIT
  cp "$root/visible-head.ts" ui/src/components/markdown-visible-text.ts
  cp "$root/query-head.ts" ui/src/pages/chat/chat-transcript-query.ts
  cmp "$root/visible-head.ts" ui/src/components/markdown-visible-text.ts && cmp "$root/query-head.ts" ui/src/pages/chat/chat-transcript-query.ts
  restored=$?
  sha256sum ui/src/components/markdown-visible-text.ts ui/src/pages/chat/chat-transcript-query.ts > "$root/restored-source-sha256.txt"
  printf 'payload_exit=%s\nsource_restore_exit=%s\nelapsed_seconds=%s\n' "$rc" "$restored" "$(( $(date +%s) - started ))" > "$root/payload-complete.txt"
  tar -czf .artifacts/chat-find-stock-capability-results.tar.gz -C "$root" .
  echo "STOCK_CAPABILITY_PAYLOAD_EXIT=$rc SOURCE_RESTORE_EXIT=$restored"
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
  sha256sum pnpm-lock.yaml ui/src/e2e/chat-find-ready-stock.e2e.test.ts
  (cd ui && node -p "require('solid-js/package.json').version")
  nproc; free -m; df -h .
} > "$root/identity-capacity.txt" 2>&1
sha256sum --check ui/src/e2e/chat-find-ready-source.sha256 > "$root/final-source-match.log" 2>&1 || exit 1
check setup-runtime pnpm build:runtime || exit 1
check setup-head-ui pnpm ui:build || exit 1
check stock-after timeout --signal=TERM --kill-after=30 600 env OPENCLAW_CHAT_FIND_PROOF_STAGE=after OPENCLAW_UI_E2E_ARTIFACT_DIR="$root/stock-after" node scripts/run-vitest.mjs run --config ui/src/e2e/chat-find-ready-stock.config.ts --configLoader runner ui/src/e2e/chat-find-ready-stock.e2e.test.ts --maxWorkers=1 || exit 1
node --input-type=module - "$root" <<'JS'
import { readFile, readdir, writeFile } from "node:fs/promises";
import path from "node:path";
const root = process.argv[2];
const dirs = await readdir(path.join(root, "stock-after"));
for (const dir of dirs) {
  const report = JSON.parse(await readFile(path.join(root, "stock-after", dir, "stock-report.json"), "utf8"));
  if (report.titledLinks?.length && report.findStates?.length) {
    await writeFile(path.join(root, "compare-stock-base"), "Native titled session reference reached; run only unfinished stock comparison on pinned base.\n");
  }
}
JS
if [ -f "$root/compare-stock-base" ]; then
  cp ui/src/e2e/chat-find-ready-base-visible.txt ui/src/components/markdown-visible-text.ts || exit 1
  cp ui/src/e2e/chat-find-ready-base-query.txt ui/src/pages/chat/chat-transcript-query.ts || exit 1
  sha256sum ui/src/components/markdown-visible-text.ts ui/src/pages/chat/chat-transcript-query.ts > "$root/base-source-sha256.txt"
  check setup-base-ui pnpm ui:build || exit 1
  check stock-before timeout --signal=TERM --kill-after=30 600 env OPENCLAW_CHAT_FIND_PROOF_STAGE=before OPENCLAW_UI_E2E_ARTIFACT_DIR="$root/stock-before" node scripts/run-vitest.mjs run --config ui/src/e2e/chat-find-ready-stock.config.ts --configLoader runner ui/src/e2e/chat-find-ready-stock.e2e.test.ts --maxWorkers=1 || exit 1
else
  printf 'No titled link observed on head; base run not needed to identify the remaining stock-flow gap.\n' > "$root/base-not-run.txt"
fi
