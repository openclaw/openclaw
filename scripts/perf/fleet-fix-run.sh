#!/usr/bin/env bash
set -uo pipefail
N=${N:-5}
DIAG_N=${DIAG_N:-2}
BASE=7a989c709eae040960972cac4693058089884e4c
echo "RUN_START $(date -u +%FT%TZ) guest_head=$(git rev-parse HEAD) guest_parent=$(git rev-parse HEAD~1 2>/dev/null)"
cat > /tmp/expected.sha <<'EOF'
5b520f97b77fbcc3dba91e94116b7cfdb00e6f1d64c2ec0af0dbe8bea893decd  src/gateway/session-utils-store-sources.ts
75e26ecfa6878031c34114f6cad5fac4f95cd72f3c42f682a958ae204cfada98  src/state/openclaw-agent-db-registry-listing.ts
9dfdf509713a402da34c9f86fd2adc67d1aebb70055c6d65e230fd6982ce1c24  src/gateway/session-utils-store-sources.test.ts
EOF
if sha256sum -c /tmp/expected.sha; then echo CANDIDATE_BYTES_OK; else echo CANDIDATE_BYTES_MISMATCH; exit 5; fi
git status --short | head -20
nproc; free -m | head -2
corepack enable >/dev/null 2>&1 || true
if ! pnpm install --frozen-lockfile > /tmp/install.log 2>&1; then tail -60 /tmp/install.log; echo INSTALL_FAILED; exit 2; fi
echo "INSTALL_OK $(date -u +%T)"
build() { rm -rf dist; if ! node --import ./scripts/tsx.mjs scripts/ensure-cli-startup-build.mts > /tmp/build.log 2>&1; then tail -80 /tmp/build.log; echo BUILD_FAILED; exit 3; fi; echo "BUILD_OK $(date -u +%T) $1"; }
sample() { local label=$1 i=$2; echo "SAMPLE_BEGIN $label $i $(date -u +%T)"; timeout 1200 node --import ./scripts/tsx.mjs scripts/perf/fleet-startup-history.ts > /tmp/sample-$label-$i.log 2>&1; echo "SAMPLE_EXIT $label $i rc=$?"; grep -E 'FLEET_SAMPLE|GATEWAY_LOG_HITS|^GW |AssertionError|Error:' /tmp/sample-$label-$i.log | cut -c1-6000 | head -40; }
build candidate
for i in $(seq 1 $N); do sample fix $i; done
if [ "$DIAG_N" -gt 0 ]; then
  git show $BASE:src/gateway/session-utils-store-sources.ts > src/gateway/session-utils-store-sources.ts
  git show $BASE:src/state/openclaw-agent-db-registry-listing.ts > src/state/openclaw-agent-db-registry-listing.ts
  git apply scripts/perf/registry-diag.patch || { echo DIAG_APPLY_FAILED; exit 4; }
  build instrumented-base
  for i in $(seq 1 $DIAG_N); do sample diag $i; done
fi
echo "RUN_END $(date -u +%FT%TZ)"
