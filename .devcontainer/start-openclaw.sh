#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="/workspaces/openclaw-sms-signalwire"
LOG_DIR="$ROOT_DIR/.devcontainer/logs"
LOG_FILE="$LOG_DIR/openclaw-dev.log"
CMD_PATTERN="[p]npm dev"
TRUSTED_PROXIES_JSON='["127.0.0.1","::1"]'

cd "$ROOT_DIR"
mkdir -p "$LOG_DIR"

if [[ "${CODESPACES:-}" == "true" ]]; then
  echo "Configuring gateway.trustedProxies for Codespaces proxy ingress."
  pnpm openclaw config set gateway.trustedProxies "$TRUSTED_PROXIES_JSON" --strict-json
fi

if ps -ef | grep -q "$CMD_PATTERN"; then
  echo "OpenClaw dev process is already running."
  exit 0
fi

echo "Starting OpenClaw with: pnpm dev"
nohup pnpm dev >"$LOG_FILE" 2>&1 &
echo "OpenClaw started. Logs: $LOG_FILE"
