#!/usr/bin/env bash
# Bash 5.3+ can deadlock writing heredoc pipes on macOS before the reader starts.
if [[ ${OSTYPE:-} == darwin* && $BASH != /bin/bash ]] && ((BASH_VERSINFO[0] > 5 || (BASH_VERSINFO[0] == 5 && BASH_VERSINFO[1] >= 3))); then
  exec /bin/bash "$0" "$@"
fi
set -euo pipefail

# Direct callers use the same total envelope as CI; never restart an inherited budget.
# Follow-up updates by the candidate's own updater each add one update to the envelope.
cell_budget=1125
if [[ ${3:-} == 2026.9.9 && ( ${4:-} == differential || ${4:-} == replay-offline-home ) ]]; then
  # Stock 9.9 can spend its 2100s recovery timeout reporting a failed offline update.
  cell_budget=2700
fi
case "${OPENCLAW_PUBLISHED_DRIVER_FOLLOW_UP:-}" in
  switch | rollback) cell_budget=2025 ;;
esac
CELL_DEADLINE_EPOCH_SECONDS="${CELL_DEADLINE_EPOCH_SECONDS:-$(( $(date +%s) + cell_budget ))}"
if ! [[ "$CELL_DEADLINE_EPOCH_SECONDS" =~ ^[1-9][0-9]*$ ]]; then
  echo "Invalid published-driver cell deadline" >&2
  exit 2
fi
export CELL_DEADLINE_EPOCH_SECONDS

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
source "$ROOT_DIR/scripts/lib/docker-e2e-image.sh"

PACKAGE_TGZ=""
DOCKER_E2E_PACKAGE_ARGS=()
if [[ ${4:-} != generate-offline-home ]]; then
  PACKAGE_TGZ="$(docker_e2e_prepare_package_tgz published-driver-update "${1:-${OPENCLAW_CURRENT_PACKAGE_TGZ:-}}")"
  docker_e2e_package_mount_args "$PACKAGE_TGZ"
fi
RUNTIME_VOLUME=""
cleanup() {
  docker_e2e_cleanup_package_tgz "$PACKAGE_TGZ"
  if [ -n "$RUNTIME_VOLUME" ]; then
    docker_e2e_docker_cmd volume rm "$RUNTIME_VOLUME" >/dev/null
  fi
  if [[ ${private_home:-0} == 0 && -n ${ARTIFACT_DIR:-} && -d $ARTIFACT_DIR && -n ${OPENCLAW_DOCKER_E2E_REPO_ROOT:-} ]]; then
    local uploaded_artifacts="$OPENCLAW_DOCKER_E2E_REPO_ROOT/.artifacts/docker-tests/published-driver-${OPENCLAW_PUBLISHED_DRIVER_FOLLOW_UP:-update}"
    mkdir -p "$uploaded_artifacts"
    cp -R "$ARTIFACT_DIR/." "$uploaded_artifacts/"
  fi
}
trap cleanup EXIT
# The plugin publication cell drives its own first update with official npm plugins installed,
# and keeps its diagnostics apart from the other published-driver cells.
CELL_ENTRY=published-driver.mjs
DEFAULT_ARTIFACT_DIR="$ROOT_DIR/.artifacts/published-driver-update"
DEFAULT_DRIVER=latest
if [ "${OPENCLAW_PUBLISHED_DRIVER_PLUGIN_PUBLICATION:-0}" = "1" ]; then
  CELL_ENTRY=published-driver-plugin-publication.mjs
  DEFAULT_ARTIFACT_DIR="$ROOT_DIR/.artifacts/published-driver-plugin-publication"
  # Its plugin fixtures are versioned from the driver, so it needs a release, not a dist-tag.
  DEFAULT_DRIVER=2026.11.5
fi
ARTIFACT_DIR="${2:-$DEFAULT_ARTIFACT_DIR}"
DRIVER_TAG="${3:-$DEFAULT_DRIVER}"
mkdir -p "$ARTIFACT_DIR"
ARTIFACT_DIR="$(cd "$ARTIFACT_DIR" && pwd)"
printf 'prepare-container\n' > "$ARTIFACT_DIR/phase.txt"
# The shared image's disposable account owns these synthetic diagnostics.
chmod a+rwx "$ARTIFACT_DIR"
chmod a+rw "$ARTIFACT_DIR/phase.txt"
IMAGE_NAME="$(docker_e2e_resolve_image openclaw-published-driver-update-e2e)"
docker_e2e_build_or_reuse "$IMAGE_NAME" published-driver-update \
  "$ROOT_DIR/scripts/e2e/Dockerfile" "$ROOT_DIR" bare
DRIVER_ARGS=(-e GITHUB_EVENT_NAME -e OPENCLAW_PUBLISHED_DRIVER_CRASH_GATEWAY -e OPENCLAW_PUBLISHED_DRIVER_LEGACY_SQLITE -e OPENCLAW_PUBLISHED_DRIVER_LINKED_ROOT -e OPENCLAW_PUBLISHED_DRIVER_OWNED_PREFIX -e OPENCLAW_PUBLISHED_DRIVER_FOLLOW_UP -e OPENCLAW_PUBLISHED_DRIVER_SCOPED_RESTORE -e OPENCLAW_PUBLISHED_DRIVER_PLUGIN_FAULT)
private_home=0
if [[ ${4:-} == *-offline-home ]]; then
  private_home=1
  DRIVER_ARGS=()
  if [[ ${4:-} == replay-offline-home ]]; then
    DRIVER_ARGS+=(-v "${5:?Missing stored home archive}:/tmp/published-driver-cache/home.tgz:ro")
  fi
fi
if [ "${OPENCLAW_PUBLISHED_DRIVER_SCOPED_RESTORE:-0}" = "1" ]; then
  fixture_root="${DOCKER_E2E_HARNESS_ROOT_DIR:-$ROOT_DIR}"
  DRIVER_ARGS+=(-v "$fixture_root/test/fixtures/sqlite/openclaw-agent-schema-v26.sql:/app/test/fixtures/sqlite/openclaw-agent-schema-v26.sql:ro")
fi
if [[ "$DRIVER_TAG" != */* && "$DRIVER_TAG" != . && "$DRIVER_TAG" != .. ]]; then
  driver_seed="$ROOT_DIR/.cache/published-driver-install/$DRIVER_TAG/driver.tar"
  if [ -f "$driver_seed" ]; then
    DRIVER_ARGS+=(-v "$driver_seed:/tmp/published-driver-cache/driver.tar:ro")
  fi
fi
# OverlayFS makes the published updater copy its entire retained runtime. Keep
# the disposable installation and retention tree on one native filesystem.
RUNTIME_VOLUME="$(docker_e2e_docker_cmd volume create)"
docker_e2e_run_with_harness \
  --init \
  -e CELL_DEADLINE_EPOCH_SECONDS \
  --mount "type=volume,source=$RUNTIME_VOLUME,target=/tmp" \
  "${DRIVER_ARGS[@]}" \
  -v "$ARTIFACT_DIR:/tmp/published-driver-artifacts" \
  "${DOCKER_E2E_PACKAGE_ARGS[@]}" \
  "$IMAGE_NAME" \
  node "scripts/e2e/lib/upgrade-survivor/$CELL_ENTRY" \
    /tmp/openclaw-current.tgz /tmp/published-driver-artifacts "$DRIVER_TAG" "${4:-}"
