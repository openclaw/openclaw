#!/usr/bin/env bash
set -euo pipefail

report_dir="${OPENCLAW_LIVE_SHARD_REPORT_DIR:-.artifacts/live-cache}"
mkdir -p "$report_dir"

unset ANTHROPIC_OAUTH_TOKEN ANTHROPIC_API_TOKEN ANTHROPIC_API_KEY_OLD CLAUDE_CODE_OAUTH_TOKEN

echo "==> Live prompt cache floors"
timeout --foreground --kill-after=30s 8m pnpm test:live:cache -- \
  --reporter=default \
  --reporter=json \
  --outputFile.json="$report_dir/cache-floors.vitest.json"

echo "==> Live prompt prefix reuse"
timeout --foreground --kill-after=30s 8m \
  node --import ./scripts/tsx.mjs scripts/e2e/anthropic-cache-live.mts

echo "==> Live agent prompt prefix reuse"
OPENCLAW_LIVE_ANTHROPIC_CACHE_MODEL=claude-sonnet-5 \
  timeout --foreground --kill-after=30s 8m pnpm test:live \
  src/agents/embedded-agent-runner.cache.live.test.ts \
  --testNamePattern 'release prompt-prefix gate' \
  --reporter=default \
  --reporter=json \
  --outputFile.json="$report_dir/agent-prefix-reuse.vitest.json"
