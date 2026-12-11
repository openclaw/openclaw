#!/usr/bin/env bash
set -euo pipefail
ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
source "$ROOT_DIR/scripts/lib/docker-e2e-image.sh"
operation="${1:?operation}"
image="${2:?image}"
case "$operation" in
  settle)
    output="${3:?output}"
    role="${4:?role}"
    case "$role" in before | candidate) ;; *) exit 2 ;; esac
    docker_e2e_settle_container_cidfile "$output/$role.cid" "${RELEASED_WRITER_SETTLEMENT_DEADLINE:?deadline}"
    if [ -s "$output/$role.cid" ]; then
      printf 'settled exact CID %s\n' "$(cat "$output/$role.cid")" > "$output/$role-settlement.txt"
    else
      printf 'no CID was published\n' > "$output/$role-settlement.txt"
    fi
    ;;
  build)
    docker_e2e_build_or_reuse "$image" released-writer "$ROOT_DIR/scripts/e2e/Dockerfile" "$ROOT_DIR" bare
    docker_e2e_docker_cmd image inspect "$image"
    test "$(docker_e2e_docker_cmd image inspect --format '{{.Os}}/{{.Architecture}}' "$image")" = linux/amd64
    ;;
  run)
    source_root="${3:?source}"
    released="${4:?release}"
    output="${5:?output}"
    role="${6:?role}"
    case "$role" in
      before) selector='released-before-control|published-failing-candidate' ;;
      candidate) selector='corrected-candidate|committed-hybrid-refusal' ;;
      *) exit 2 ;;
    esac
    remaining=$(( ${RELEASED_WRITER_DEADLINE:?deadline} - $(date +%s) ))
    test "$remaining" -gt 0
    export DOCKER_E2E_CONTAINER_CIDFILE="$output/$role.cid"
    export OPENCLAW_DOCKER_E2E_RUN_TIMEOUT="${remaining}s"
    export OPENCLAW_DOCKER_E2E_MEMORY=12g
    export OPENCLAW_DOCKER_E2E_PIDS_LIMIT=2048
    unset OPENCLAW_DOCKER_E2E_DISABLE_RESOURCE_LIMITS
    settle() {
      status=$?
      trap - EXIT
      docker_e2e_settle_container_cidfile "$DOCKER_E2E_CONTAINER_CIDFILE" "${RELEASED_WRITER_SETTLEMENT_DEADLINE:?deadline}" || status=1
      exit "$status"
    }
    trap settle EXIT
    docker_e2e_run_with_harness --init --network none --cap-drop ALL \
      --security-opt no-new-privileges --read-only --tmpfs /tmp:rw,nosuid,size=2g \
      --user "$(id -u):$(id -g)" -w "$source_root" \
      -v "$ROOT_DIR/scripts/e2e/released-writer-compatibility.mjs:$ROOT_DIR/scripts/e2e/released-writer-compatibility.mjs:ro" \
      -v "$source_root:$source_root:rw" -v "$released:$released:ro" -v "$output:$output:rw" \
      -e HOME=/tmp -e CI=1 -e OPENCLAW_VITEST_WORKER_CACHE=1 \
      -e NODE_OPTIONS=--max-old-space-size=3072 \
      -e "OPENCLAW_RELEASED_WRITER_PACKAGE=$released/node_modules/openclaw" \
      -e "OPENCLAW_RELEASED_WRITER_ROLE=$role" \
      -e "RELEASED_WRITER_OUTPUT=$output" \
      "$image" bash -c 'node "$1/scripts/e2e/released-writer-compatibility.mjs" verify-guest "$2" "$3" && shift 3 && exec "$@"' _ "$ROOT_DIR" "$output" "$role" node scripts/run-vitest.mjs src/state/released-writer-compatibility.integration.test.ts \
      --pool=forks --maxWorkers=1 -t "$selector" --reporter=json --outputFile="$output/$role.json"
    ;;
  *) exit 2 ;;
esac
