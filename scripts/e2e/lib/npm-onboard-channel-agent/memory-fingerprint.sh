#!/usr/bin/env bash

record_onboard_memory() {
  local workspace="$scenario_tmp/workspace" entry
  local recorder="scripts/e2e/lib/npm-onboard-channel-agent/memory-fingerprint.mjs"
  export QA_MEMORY_NOTE='The cobalt tortoise sorts saffron marbles.'
  record_memory_step() {
    local status=0
    node "$recorder" "$@" || status=$?
    case "$status" in
      0) ;;
      80) exit 0 ;; # Product failed; the recorder persisted its observation.
      *) exit "$status" ;;
    esac
  }

  record_memory_step onboard "${onboard_args[@]}" --workspace "$workspace"
  # Change only the destination, never inject a key that bypasses the saved account.
  openclaw config set models.providers.openai '{"baseUrl":"http://127.0.0.1:'"$MOCK_PORT"'/v1","api":"openai-responses","models":[],"request":{"allowPrivateNetwork":true}}' --strict-json
  mkdir -p "$workspace/memory"
  printf '%s\n' "$QA_MEMORY_NOTE" >"$workspace/memory/2026-12-01.md"
  record_memory_step index memory index --agent main
  record_memory_step status memory status --agent main --json
  entry="$(openclaw_e2e_package_entrypoint "$package_root")"
  gateway_pid="$(openclaw_e2e_start_gateway "$entry" "$PORT" "$scenario_tmp/gateway-memory.log")"
  openclaw_e2e_wait_gateway_ready "$gateway_pid" "$scenario_tmp/gateway-memory.log" 300 "$PORT"
  record_memory_step search-first memory search "$QA_MEMORY_NOTE" --agent main --json
  record_memory_step search-repeat memory search "$QA_MEMORY_NOTE" --agent main --json
}
