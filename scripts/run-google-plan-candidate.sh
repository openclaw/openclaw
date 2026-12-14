#!/usr/bin/env bash
set -euo pipefail

candidate_root="$1"
preload="$2"
network_container="$3"
shift 3
state="${OPENCLAW_QA_TEMP_ROOT:?Missing trusted QA state root}"
[[ "$network_container" =~ ^[a-f0-9]{64}$ ]]
[[ "$candidate_root" == /* && "$preload" == /* && "$state" == /* ]]
[[ "$candidate_root$preload$state" != *,* ]]
# Only synthetic QA state and allowlisted values enter the SUT. The checkout and
# preload are read-only; trusted evidence, runner credentials and daemon socket
# are not mounted. This container shares only the disposable loopback network.
keys=(
  HOME TMPDIR TMP TEMP XDG_CONFIG_HOME XDG_DATA_HOME XDG_CACHE_HOME
  OPENCLAW_HOME OPENCLAW_CONFIG_PATH OPENCLAW_STATE_DIR OPENCLAW_OAUTH_DIR
  OPENCLAW_GATEWAY_TOKEN OPENCLAW_GATEWAY_PORT OPENCLAW_GATEWAY_HOST_LIFELINE
  OPENCLAW_NO_RESPAWN OPENCLAW_PROFILE OPENCLAW_QA_TEMP_ROOT OPENCLAW_TEST_FAST
  OPENCLAW_SKIP_BROWSER_CONTROL_SERVER OPENCLAW_SKIP_GMAIL_WATCHER
  OPENCLAW_SKIP_CANVAS_HOST OPENCLAW_SKIP_STARTUP_MODEL_PREWARM
  OPENCLAW_SKIP_CHANNELS OPENCLAW_SKIP_CRON
  OPENCLAW_QA_GOOGLE_PLAN_FIXTURE_ORIGIN OPENCLAW_QA_GOOGLE_PLAN_FIXTURE_REFRESH
)
env_args=()
for key in "${keys[@]}"; do
  if [[ -v "$key" ]]; then env_args+=(--env "$key"); fi
done
exec docker run --rm --interactive --init \
  --network "container:$network_container" --label "openclaw.google-plan-network=$network_container" \
  --read-only --cap-drop ALL --security-opt no-new-privileges --pids-limit 256 \
  --tmpfs /tmp:rw,nosuid,nodev,mode=1777 \
  --user "$(id -u):$(id -g)" --workdir "$state" \
  --mount "type=bind,source=$state,target=$state" \
  --mount "type=bind,source=$candidate_root,target=/candidate,readonly" \
  --mount "type=bind,source=$preload,target=/google-plan-preload.mjs,readonly" \
  "${env_args[@]}" --env OPENCLAW_BUNDLED_PLUGINS_DIR=/candidate/dist/extensions \
  "${OPENCLAW_QA_GOOGLE_PLAN_IMAGE:?Missing candidate image}" \
  node --import /google-plan-preload.mjs /candidate/dist/index.js "$@"
