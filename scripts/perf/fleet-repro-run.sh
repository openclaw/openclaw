#!/usr/bin/env bash
set -uo pipefail
BASE_N=${BASE_N:-6}
DIAG_N=${DIAG_N:-3}
echo "RUN_START $(date -u +%FT%TZ) head=$(git rev-parse HEAD)"
git status --short | head -20
nproc; free -m | head -2
corepack enable >/dev/null 2>&1 || true
if ! pnpm install --frozen-lockfile > /tmp/install.log 2>&1; then tail -60 /tmp/install.log; echo INSTALL_FAILED; exit 2; fi
echo "INSTALL_OK $(date -u +%T)"
build() { rm -rf dist; if ! node --import ./scripts/tsx.mjs scripts/ensure-cli-startup-build.mts > /tmp/build.log 2>&1; then tail -80 /tmp/build.log; echo BUILD_FAILED; exit 3; fi; echo "BUILD_OK $(date -u +%T)"; }
sample() { local label=$1 i=$2; echo "SAMPLE_BEGIN $label $i $(date -u +%T)"; timeout 1200 node --import ./scripts/tsx.mjs scripts/perf/fleet-startup-history.ts > /tmp/sample-$label-$i.log 2>&1; echo "SAMPLE_EXIT $label $i rc=$?"; grep -E 'FLEET_SAMPLE|GATEWAY_LOG_HITS|^GW |AssertionError|Error:' /tmp/sample-$label-$i.log | cut -c1-6000 | head -40; }
build
for i in $(seq 1 $BASE_N); do sample base $i; done
if [ "$DIAG_N" -gt 0 ]; then
  git apply scripts/perf/registry-diag.patch || { echo DIAG_APPLY_FAILED; exit 4; }
  build
  for i in $(seq 1 $DIAG_N); do sample diag $i; done
fi
echo "RUN_END $(date -u +%FT%TZ)"
