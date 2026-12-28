#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
IMAGE_NAME="${OPENCLAW_SANDBOX_IMAGE:-openclaw-sandbox:trixie-slim}"

export DOCKER_BUILDKIT=1
exec docker build --progress=plain -t "$IMAGE_NAME" \
  -f "$ROOT_DIR/scripts/docker/sandbox/Dockerfile" "$ROOT_DIR"
