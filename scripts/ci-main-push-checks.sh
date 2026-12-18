#!/usr/bin/env bash
set -euo pipefail
source scripts/ci-collect-checks.sh

case "$1" in
  repository-checks)
    git cat-file -e "${PROTOCOL_SINCE_BASE_SHA}^{commit}"
    run_check lint-disables pnpm check:lint-disables
    run_check database-workers pnpm check:database-workers
    run_check sql-portability pnpm check:sql-portability
    run_check protocol-additions node --import ./scripts/tsx.mjs scripts/check-protocol-since.mts
    ;;
  regressions)
    for runtime in node bun; do
      run_check "$runtime-shutdown" env OPENCLAW_VITEST_RUNTIME="$runtime" OPENCLAW_VITEST_WORKER_CACHE=1 \
        node scripts/run-vitest.mjs src/cli/gateway-cli/run-loop.direct-stop-active-work.process.test.ts --maxWorkers=1
      run_check "$runtime-lint-suppressions" env OPENCLAW_VITEST_RUNTIME="$runtime" \
        node scripts/run-vitest.mjs test/scripts/lint-suppressions.test.ts --maxWorkers=1
    done
    ;;
  *) echo "Unknown main-push check group: $1" >&2; exit 2 ;;
esac
finish_checks
