#!/usr/bin/env bash
# Bash 5.3+ can deadlock writing heredoc pipes on macOS before the reader starts.
if [[ ${OSTYPE:-} == darwin* && $BASH != /bin/bash ]] && ((BASH_VERSINFO[0] > 5 || (BASH_VERSINFO[0] == 5 && BASH_VERSINFO[1] >= 3))); then
  exec /bin/bash "$0" "$@"
fi
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
source "$ROOT_DIR/scripts/lib/docker-e2e-image.sh"

PACKAGE_TGZ="$(docker_e2e_prepare_package_tgz qr-import)"
trap 'docker_e2e_cleanup_package_tgz "$PACKAGE_TGZ"' EXIT
IMAGE_NAME="$(docker_e2e_resolve_image openclaw-qr-smoke OPENCLAW_QR_SMOKE_IMAGE)"
docker_e2e_build_or_reuse "$IMAGE_NAME" qr-import "$ROOT_DIR/scripts/docker/install-sh-smoke/Dockerfile" "$ROOT_DIR/scripts/docker"

run_logged qr-import-run docker_e2e_docker_run_cmd run --rm --user node -e HOME=/home/node --entrypoint bash \
  -v "$PACKAGE_TGZ:/tmp/openclaw-current.tgz:ro" "$IMAGE_NAME" -ec '
    cd "$(mktemp -d)"
    npm install --prefix "$PWD" --omit=dev --no-audit --no-fund /tmp/openclaw-current.tgz
    node --input-type=module <<"NODE"
import assert from "node:assert/strict";
import { renderQrTerminal } from "openclaw/plugin-sdk/media-runtime";
const qr = await renderQrTerminal("qr-smoke", { small: true });
assert.match(qr, /[▀▄█]/, "Expected a rendered terminal QR code");
console.log(qr);
NODE
  '
