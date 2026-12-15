#!/usr/bin/env bash
set -euo pipefail

if [[ "${PROOF_SIDE:-candidate}" == "base" ]]; then
  pnpm test \
    src/cron/session-cron-result-single-copy.gateway.integration.test.ts \
    --maxWorkers=1 \
    -t 'session-target cron reply reaches the next request once and shows once'
  exit
fi

OPENCLAW_CRON_GATEWAY_RECOVERY_PROOF=1 pnpm test \
  src/cron/session-cron-result-single-copy.gateway.integration.test.ts \
  --maxWorkers=1 \
  -t 'recovers after a tool-success overload through the real Gateway and agent runner'
