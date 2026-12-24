#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="/workspaces/openclaw-sms-signalwire"
LOG_DIR="$ROOT_DIR/.devcontainer/logs"
LOG_FILE="$LOG_DIR/gateway.log"
PORT=18789

cd "$ROOT_DIR"
mkdir -p "$LOG_DIR"

# Codespaces has no systemd user bus, so `pnpm openclaw` (run-node) refuses to
# republish build output. Run the built CLI directly instead.
openclaw() { node openclaw.mjs "$@"; }

if ss -ltn | grep -q ":$PORT "; then
  echo "OpenClaw Gateway is already listening on port $PORT."
  exit 0
fi

openclaw config set gateway.mode local

if [[ "${CODESPACES:-}" == "true" ]]; then
  # The Codespaces proxy connects over loopback and rewrites Origin to https://localhost:<port>.
  PUBLIC_ORIGIN="https://${CODESPACE_NAME}-${PORT}.${GITHUB_CODESPACES_PORT_FORWARDING_DOMAIN}"
  echo "Configuring the Gateway for Codespaces at $PUBLIC_ORIGIN"
  openclaw config set gateway.trustedProxies '["127.0.0.1","::1"]' --strict-json
  openclaw config set gateway.publicOrigin "\"$PUBLIC_ORIGIN\"" --strict-json
  openclaw config set gateway.controlUi.allowedOrigins \
    "[\"$PUBLIC_ORIGIN\",\"https://localhost:$PORT\"]" --strict-json
fi

echo "Starting OpenClaw Gateway on port $PORT"
nohup node openclaw.mjs gateway --port "$PORT" --bind loopback >"$LOG_FILE" 2>&1 &
echo "OpenClaw Gateway started. Logs: $LOG_FILE"
