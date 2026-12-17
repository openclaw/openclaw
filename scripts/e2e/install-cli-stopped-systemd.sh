#!/usr/bin/env bash

set -euo pipefail
if [[ ${1:-} == --vm ]]; then

  shift
  test "$(id -u)" = 0
  test "$(ps -p 1 -o comm=)" = systemd
  if id openclaw-e2e >/dev/null 2>&1; then
    echo 'Refusing to reuse an existing openclaw-e2e account.' >&2
    exit 1
  fi
  uid="" registry_pid=""
  # shellcheck disable=SC2329 # Called by the EXIT trap.
  cleanup() {
    local status=$? cleanup_status=0
    trap - EXIT
    cd /
    if [[ -n "$registry_pid" ]]; then
      kill "$registry_pid" >/dev/null 2>&1 || true
      wait "$registry_pid" >/dev/null 2>&1 || true
    fi
    if [[ -n "$uid" ]]; then
      loginctl disable-linger openclaw-e2e || cleanup_status=1

      systemctl stop "user-$uid.slice" || cleanup_status=1
      userdel -r openclaw-e2e || cleanup_status=1
    fi
    if (( status == 0 )); then status=$cleanup_status; fi
    exit "$status"
  }
  trap 'cleanup' EXIT
  useradd --create-home --shell /bin/bash --groups systemd-journal openclaw-e2e
  uid="$(id -u openclaw-e2e)"

  payload=/home/openclaw-e2e/installer-payload
  install -d -m 755 "$payload"
  install -m 644 "$0" "$payload/test.sh"
  install -m 644 "$1" "$payload/candidate.tgz"
  install -m 644 "$2" "$payload/install.sh"
  if [[ ${3:-} == --diagnose-refresh ]]; then
    install -m 644 "$(dirname "$0")/diagnose-linux-refresh.mjs" "$payload/diagnose-linux-refresh.mjs"
  fi
  registry_env=()
  if [[ -n "${OPENCLAW_PREPUBLISH_PLUGIN_REGISTRY_DIR:-}" ]]; then
    source "$(dirname "$0")/lib/prepublish-plugin-registry.sh"
    required_packages="$(tar -xOf "$payload/candidate.tgz" package/package.json | jq -c '
      if (.bundleDependencies // .bundledDependencies // [] | index("@openclaw/ai"))
      then [] else ["@openclaw/ai"] end
    ')"
    OPENCLAW_NPM_REGISTRY_DIST_TAGS="" OPENCLAW_NPM_REGISTRY_MERGE_UPSTREAM=1 \
      openclaw_prepublish_plugin_registry_start_mounted "$payload/registry" registry_pid "$required_packages"
    registry_env=(npm_config_registry="$npm_config_registry")
  fi
  loginctl enable-linger openclaw-e2e
  systemctl start "user@$uid.service"
  cd /home/openclaw-e2e
  runuser -u openclaw-e2e -- env -i HOME="$PWD" USER=openclaw-e2e LOGNAME=openclaw-e2e PATH="$PATH" \
    XDG_RUNTIME_DIR="/run/user/$uid" DBUS_SESSION_BUS_ADDRESS="unix:path=/run/user/$uid/bus" \
    "${registry_env[@]}" bash "$payload/test.sh" "$payload/candidate.tgz" "$payload/install.sh" "${@:3}" </dev/null
  exit
fi
pkg="$(realpath "${1:?expected a packed candidate}")"
installer="${2:?expected the selected install.sh}"
unit=openclaw-gateway.service
port=28789
token=synthetic-installer-survivor-token
field() { systemctl --user show "$unit" --property="$1" --value; }
if [[ $(id -un) != openclaw-e2e || -e "$HOME/.openclaw" || $(field LoadState) != not-found ]]; then
  echo 'Expected a fresh disposable openclaw-e2e account with no Gateway.' >&2
  exit 1
fi
if [[ ${3:-} == --diagnose-refresh ]]; then
  node "$(dirname "$0")/diagnose-linux-refresh.mjs" "$installer" "$HOME/diagnostic-install.sh"
  installer="$HOME/diagnostic-install.sh"
fi
export npm_config_prefix="$HOME/.local" PATH="$HOME/.local/bin:$PATH"
claw="$HOME/.local/bin/openclaw"
build_info="$HOME/.local/lib/node_modules/openclaw/dist/build-info.json"
expected="$(tar -xOf "$pkg" package/dist/build-info.json)"
build="$(jq -er '.buildId | select(length > 0)' <<< "$expected")"
version="$(jq -er '.version | select(length > 0)' <<< "$expected")"

ready() {
  curl -fsS --retry-all-errors --retry 60 --retry-delay 1 --max-time 5 "http://127.0.0.1:$port/readyz" >/dev/null
}
rpc() {
  "$claw" gateway status --url "ws://127.0.0.1:$port" --token "$token" --require-rpc --timeout 30000 --json
}
reinstall() {
  setsid --wait bash "$installer" --install-method npm --version "$pkg" "$@" </dev/null 2>&1 | tee "$HOME/installer.log"
}
candidate_cli() {
  "$claw" --version | grep -F " $version"
  stopped_stage="candidate-build"
  jq -e --arg build "$build" '.buildId == $build' "$build_info" >/dev/null
}

npm install --global --no-audit --no-fund openclaw@2026.10.34
"$claw" config set gateway "$(jq -nc --argjson port "$port" --arg token "$token" \
  '{mode: "local", bind: "loopback", port: $port, auth: {mode: "token", token: $token}}')" --strict-json
"$claw" gateway install --force --runtime node --port "$port" --token "$token"
systemctl --user start "$unit"
ready
systemctl --user stop "$unit"
seed="$(mktemp -d "$HOME/installer-seed.XXXXXXXX")"
cp -a --reflink=auto "$HOME/.local" "$HOME/.openclaw" "$HOME/.config" "$seed/"

stopped() {
  stopped_stage="initial-state"
  test "$(field ActiveState):$(field MainPID):$(field UnitFileState)" = inactive:0:enabled
  local last_start cursor reinstall_status=0
  stopped_stage="cursor-read"
  cursor="$(journalctl --user -u "$unit" -n 1 --show-cursor -o cat | sed -n 's/^-- cursor: //p')"
  stopped_stage="cursor-present"
  test -n "$cursor"
  stopped_stage="journal-baseline"
  journalctl --user -u "$unit" -o json | jq -se 'any(.[]; .MESSAGE_ID == "39f53479d3a045ac8e11786248231fbf")' >/dev/null
  stopped_stage="start-read"
  last_start="$(field ExecMainStartTimestampMonotonic)"
  stopped_stage="stale-write"
  sed -i 's/^Description=.*/Description=Stale test description/' "$(field FragmentPath)"
  stopped_stage="daemon-reload"
  systemctl --user daemon-reload
  stopped_stage="stale-description"
  test "$(field Description)" = 'Stale test description'
  stopped_stage="reinstall"
  reinstall || reinstall_status=$?
  stopped_stage="candidate-version"
  candidate_cli
  stopped_stage="journal-after"
  journalctl --user -u "$unit" --after-cursor "$cursor" -o json | \
    jq -se 'all(.[]; .MESSAGE_ID != "39f53479d3a045ac8e11786248231fbf" and .MESSAGE_ID != "7d4958e842da4a758f6c1cdc7b36dcc5")' >/dev/null
  stopped_stage="final-state"
  test "$(field ActiveState):$(field MainPID):$(field UnitFileState)" = inactive:0:enabled
  stopped_stage="start-unchanged"
  test "$(field ExecMainStartTimestampMonotonic)" = "$last_start"
  stopped_stage="description-refreshed"
  test "$(field Description)" != 'Stale test description'
  stopped_stage="installer-status"
  test "$reinstall_status" -eq 0
  echo "Stopped: stayed inactive and enabled with candidate $build."
}
running() {
  systemctl --user start "$unit"
  ready
  rpc | jq -e '.rpc.ok' >/dev/null
  local before
  before="$(field InvocationID)"
  test -n "$before"
  reinstall --no-prompt --no-onboard --verify
  candidate_cli
  ready
  rpc | jq -e --arg build "$build" '.rpc.ok and .rpc.server.buildId == $build'
  test "$(field ActiveState)" = active
  test "$(field InvocationID)" != "$before"
  if grep -F 'Gateway restart failed' "$HOME/installer.log"; then
    echo 'Installer reported restart failure although the replacement Gateway is ready and serving RPC.' >&2
    return 1
  fi
  echo "Running: replacement is ready and serving candidate $build on $port."
}

set +e
(
  set -e
  if [[ ${3:-} == --diagnose-stopped ]]; then
    # Observe errexit without putting stopped or its pipelines in a conditional.
    trap 'if (( $? != 0 )); then printf "Stopped assertion failed: %s\n" "$stopped_stage" >&2; fi' EXIT
  fi
  stopped
)
stopped_status=$?
set -e
printf 'Stopped snapshot exit: %s (unit: %s, PID: %s, enablement: %s)\n' \
  "$stopped_status" "$(field ActiveState)" "$(field MainPID)" "$(field UnitFileState)"
systemctl --user stop "$unit"
mkdir "$seed/after-stopped"
mv "$HOME/"{.local,.openclaw,.config} "$seed/after-stopped/"
mv "$seed/"{.local,.openclaw,.config} "$HOME/"
systemctl --user daemon-reload
running
test "$stopped_status" -eq 0
