#!/usr/bin/env bash
# Shared runner for mock and live Docker Gateway code-mode MCP API-file smokes.

mcp_code_mode_gateway_docker_run() {
  local mode="$1" default_image="$2" port_env="$3" suite_label="$4" \
    container_prefix="$5" log_prefix="$6" start_banner="$7" fail_banner="$8"
  shift 8
  local -a extra_env_args=() scenario_args=()
  while [ "$#" -gt 0 ]; do
    if [ "$1" = "--" ]; then
      shift
      scenario_args=("$@")
      break
    fi
    extra_env_args+=("$1")
    shift
  done

  source "$ROOT_DIR/scripts/lib/docker-e2e-image.sh"
  source "$ROOT_DIR/scripts/e2e/lib/prepublish-plugin-registry.sh"

  local image_name port client_timeout_ms client_body_max_bytes token container_name client_log
  image_name="$(docker_e2e_resolve_image "$default_image" OPENCLAW_IMAGE)"
  port="$(docker_e2e_read_tcp_port_env "$port_env" 18789)"
  client_timeout_ms="$(docker_e2e_read_positive_int_env OPENCLAW_MCP_CODE_MODE_CLIENT_TIMEOUT_MS 300000)"
  client_body_max_bytes="$(docker_e2e_read_positive_int_env OPENCLAW_MCP_CODE_MODE_CLIENT_BODY_MAX_BYTES 1048576)"
  token="${container_prefix#openclaw-}-$(date +%s)-$$"
  container_name="${container_prefix}-$$"
  client_log="$(mktemp -t "${log_prefix}.XXXXXX")"

  trap "docker_e2e_cleanup_container_run $(printf '%q %q' "$container_name" "$client_log")" EXIT

  docker_e2e_build_or_reuse "$image_name" "$suite_label"
  local test_state_b64
  test_state_b64="$(docker_e2e_test_state_shell_b64 "$suite_label" empty)"
  OPENCLAW_PREPUBLISH_PLUGIN_REGISTRY_DOCKER_ARGS=()
  if [ -n "${OPENCLAW_PREPUBLISH_PLUGIN_REGISTRY_DIR:-}" ]; then
    openclaw_prepublish_plugin_registry_configure_docker_args "$OPENCLAW_PREPUBLISH_PLUGIN_REGISTRY_DIR"
  fi
  docker_e2e_set_skip_env_args --cron --acpx

  echo "$start_banner"
  set +e
  docker_e2e_run_with_harness \
    --name "$container_name" \
    ${extra_env_args[@]+"${extra_env_args[@]}"} \
    -e "OPENCLAW_GATEWAY_TOKEN=$token" \
    "${DOCKER_E2E_SKIP_ENV_ARGS[@]}" \
    -e "OPENCLAW_TEST_STATE_SCRIPT_B64=$test_state_b64" \
    -e "GW_URL=http://127.0.0.1:$port" \
    -e "GW_TOKEN=$token" \
    -e "OPENCLAW_MCP_CODE_MODE_CLIENT_TIMEOUT_MS=$client_timeout_ms" \
    -e "OPENCLAW_MCP_CODE_MODE_CLIENT_BODY_MAX_BYTES=$client_body_max_bytes" \
    -e "OPENCLAW_ALLOW_INSECURE_PRIVATE_WS=1" \
    ${OPENCLAW_PREPUBLISH_PLUGIN_REGISTRY_DOCKER_ARGS[@]+"${OPENCLAW_PREPUBLISH_PLUGIN_REGISTRY_DOCKER_ARGS[@]}"} \
    "$image_name" \
    bash scripts/e2e/lib/mcp-code-mode/scenario.sh "$mode" "$port" \
      ${scenario_args[@]+"${scenario_args[@]}"} >"$client_log" 2>&1
  local status=${PIPESTATUS[0]}
  set -e

  if [ "$status" -ne 0 ]; then
    echo "$fail_banner"
    docker_e2e_print_log "$client_log"
    exit "$status"
  fi

  docker_e2e_print_log "$client_log"
  echo "OK"
}
