#!/usr/bin/env bash

if [[ ${OSTYPE:-} == darwin* && $BASH != /bin/bash ]] && ((BASH_VERSINFO[0] > 5 || (BASH_VERSINFO[0] == 5 && BASH_VERSINFO[1] >= 3))); then
  exec /bin/bash "$0" "$@"
fi


set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
source "$ROOT_DIR/scripts/lib/docker-e2e-image.sh"
source "$ROOT_DIR/scripts/e2e/lib/mcp-code-mode-gateway-docker-common.sh"

MOCK_PORT="$(docker_e2e_read_tcp_port_env OPENCLAW_MCP_CODE_MODE_MOCK_PORT 44082)"
mcp_code_mode_gateway_docker_run \
  mock \
  openclaw-mcp-code-mode-gateway-e2e \
  OPENCLAW_MCP_CODE_MODE_GATEWAY_PORT \
  mcp-code-mode-gateway \
  openclaw-mcp-code-mode-e2e \
  openclaw-mcp-code-mode-client-log \
  "Running in-container deterministic Gateway code-mode MCP API-file smoke..." \
  "Docker MCP code-mode API-file smoke failed" \
  -- "$MOCK_PORT"
