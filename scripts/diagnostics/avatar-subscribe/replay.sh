#!/usr/bin/env bash
set -euo pipefail
probe=$(cd "$(dirname "$0")" && pwd -P)
sha=d8c456001c10d87403c14768fdef671616f1fcb9
test "$(git rev-parse HEAD)" = "$sha"
test "$(node -v)" = v24.22.1
test "$(bun --revision)" = 1.4.4-canary.1+191755ec1
scratch=$(mktemp -d "$RUNNER_TEMP/avatar-shard.XXXXXX")
trap 'rm -rf -- "$scratch"' EXIT
(
  export GITHUB_OUTPUT="$scratch/plan" GITHUB_REF=refs/heads/main GITHUB_RUN_ID=46112090236 GITHUB_RUN_ATTEMPT=1
  export OPENCLAW_CI_CHECKOUT_REVISION="$sha" OPENCLAW_CI_WORKFLOW_REVISION="$sha" OPENCLAW_CI_EVENT_NAME=schedule
  export OPENCLAW_CI_REPOSITORY=openclaw/openclaw OPENCLAW_CI_RUN_NODE=true OPENCLAW_CI_VALIDATION_TIER=main
  export OPENCLAW_CI_NODE_RUNNER_BACKEND=github OPENCLAW_CI_RUNNER_PROFILE=github
  node scripts/ci-build-manifest.mjs
)
OPENCLAW_NODE_TEST_GROUPS_GZIP_BASE64=$(node --input-type=module - "$scratch/plan" <<'JS'
import assert from 'node:assert/strict';
import { hash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { decodeNodeTestGroups, encodeNodeTestGroups } from './scripts/lib/ci-node-test-groups-codec.mts';
const outputs = Object.fromEntries(readFileSync(process.argv[2], 'utf8').trim().split('\n').map(line => {
  const i = line.indexOf('='); return [line.slice(0, i), line.slice(i + 1)];
}));
const row = JSON.parse(outputs.checks_node_core_nondist_matrix).include.find(row => row.check_name === 'checks-node-compact-large-14');
const groups = decodeNodeTestGroups(JSON.parse(outputs.node_test_group_pools_json)[row.groups_pool])[row.groups_index];
assert.equal(hash('sha256', JSON.stringify(groups)), '03f2ce5ee84e56cab293ffcc2996e8b3d106a2a810b1616b356368bdf59022c2');
assert.equal(row.plan_concurrency, 1);
console.log(encodeNodeTestGroups(groups));
JS
)
export OPENCLAW_NODE_TEST_GROUPS_GZIP_BASE64 OPENCLAW_NODE_TEST_PLAN_CONCURRENCY=1 OPENCLAW_VITEST_MAX_WORKERS=3
export OPENCLAW_CI_TEST_RUNTIME_POLICY=bun-all OPENCLAW_NODE_TEST_VITEST_ARGS_JSON='["--retry=0"]'
export OPENCLAW_NODE_TEST_PLAN_CONTINUE_ON_FAILURE=1 NODE_OPTIONS=--max-old-space-size=8192
export OPENCLAW_CI_AVATAR_RECORD="$scratch/refusal.json"
git apply --unidiff-zero "$probe/replay.patch"
cp "$probe/probe.ts" src/gateway/ci-avatar-probe.ts
rc=0
node --import tsx scripts/ci-run-node-test-shard.mts >"$scratch/shard.log" 2>&1 || rc=$?
if test -s "$OPENCLAW_CI_AVATAR_RECORD"; then
  cat "$OPENCLAW_CI_AVATAR_RECORD"
  exit 1
fi
node --input-type=module - "$scratch/shard.log" <<'JS'
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { stripVTControlCharacters } from 'node:util';
const log = stripVTControlCharacters(readFileSync(process.argv[2], 'utf8'));
const prefix = '[shard:completion] ';
const receipt = log.split('\n').findLast(line => line.startsWith(prefix));
assert.ok(receipt, 'No shard completion receipt');
const {planned, completed, invocations, failedInvocations} = JSON.parse(receipt.slice(prefix.length));
assert.deepEqual([planned, completed, invocations], [5, 5, 6]);
assert.ok(log.split('\n').some(line => line.includes('✓') && line.includes('src/gateway/session-message-events.test.ts > session.message websocket events > projects same-clock avatar revisions across socket, history, and message reads')), 'No passing avatar assertion or refusal record');
console.log('Verified 5 groups / 6 invocations; avatar subscription passed; failed invocations:', Number(failedInvocations));
JS
exit "$rc"
