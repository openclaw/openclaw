#!/usr/bin/env bash
set -euo pipefail

OPENCLAW_CRON_GATEWAY_RECOVERY_PROOF=1 pnpm test \
  src/cron/session-cron-result-single-copy.gateway.integration.test.ts \
  --maxWorkers=1 \
  -t 'records a 30-second overload retry through the real Gateway and agent runner'
