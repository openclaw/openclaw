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
  install -d -m 755 -o "$uid" -g "$(id -g openclaw-e2e)" /home/openclaw-e2e/.local

  payload=/home/openclaw-e2e/installer-payload
  test_script="$0"
  test_args=("$payload/candidate.tgz" "$payload/install.sh")
  case "${3:-snapshots}" in
    snapshots) ;;
    published-running) test_args+=(published-running) ;;
    resident)
      test_script="$(dirname "$0")/install-npm-resident-systemd.sh"
      test_args=(2026.12.11 2026.12.12 "$payload/candidate.tgz" running "$payload/install.sh")
      ;;
    *) echo "Unknown installer scenario: $3" >&2; exit 1 ;;
  esac
  install -d -m 755 "$payload"
  install -m 644 "$test_script" "$payload/test.sh"
  install -m 644 "$1" "$payload/candidate.tgz"
  install -m 644 "$2" "$payload/install.sh"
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
    "${registry_env[@]}" bash "$payload/test.sh" "${test_args[@]}" </dev/null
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
  jq -e --arg build "$build" '.buildId == $build' "$build_info" >/dev/null
}

baseline=2026.10.34
if [[ ${3:-} == published-running ]]; then
  test "$version" = 2026.11.34
  baseline=2026.11.33
fi
npm install --global --no-audit --no-fund "openclaw@$baseline"
"$claw" config set gateway "$(jq -nc --argjson port "$port" --arg token "$token" \
  '{mode: "local", bind: "loopback", port: $port, auth: {mode: "token", token: $token}}')" --strict-json
"$claw" gateway install --force --runtime node --port "$port" --token "$token"

stopped() {
  test "$(field ActiveState):$(field MainPID):$(field UnitFileState)" = inactive:0:enabled
  local last_start cursor reinstall_status=0
  cursor="$(journalctl --user -u "$unit" -n 1 --show-cursor -o cat | sed -n 's/^-- cursor: //p')"
  test -n "$cursor"
  journalctl --user -u "$unit" -o json | jq -se 'any(.[]; .MESSAGE_ID == "39f53479d3a045ac8e11786248231fbf")' >/dev/null
  last_start="$(field ExecMainStartTimestampMonotonic)"
  sed -i 's/^Description=.*/Description=Stale test description/' "$(field FragmentPath)"
  systemctl --user daemon-reload
  test "$(field Description)" = 'Stale test description'
  reinstall || reinstall_status=$?
  candidate_cli
  journalctl --user -u "$unit" --after-cursor "$cursor" -o json | \
    jq -se 'all(.[]; .MESSAGE_ID != "39f53479d3a045ac8e11786248231fbf" and .MESSAGE_ID != "7d4958e842da4a758f6c1cdc7b36dcc5")' >/dev/null
  test "$(field ActiveState):$(field MainPID):$(field UnitFileState)" = inactive:0:enabled
  test "$(field ExecMainStartTimestampMonotonic)" = "$last_start"
  test "$(field Description)" != 'Stale test description'
  test "$reinstall_status" -eq 0
  echo "Stopped: stayed inactive and enabled with candidate $build."
}
running() {
  systemctl --user start "$unit"
  ready
  local cursor command
  if [[ $baseline == 2026.11.33 ]]; then
    # Non-qualifying diagnostic only. Line anchors belong to this exact standalone renderer output.
    echo 'Resident: instrumented installer; not release evidence' >&2
    printf '%s  %s\n' 74d2c925ca31d9f8351d8a34eed0e144b79a4fbf86fae178ae3379c429d1b8b2 "$installer" | sha256sum --check --status
    (umask 077; : > "$HOME/resident-phases")
    # shellcheck disable=SC2016 # Expand only when the instrumented installer executes.
    sed '
      3968a printf "%s\\n" "$EPOCHREALTIME refresh_decision $mode" >> "$HOME/resident-phases"
      4619i printf "%s\\n" "$EPOCHREALTIME npm_begin" >> "$HOME/resident-phases"
      4619a printf "%s\\n" "$EPOCHREALTIME npm_end" >> "$HOME/resident-phases"
      4646i printf "%s\\n" "$EPOCHREALTIME refresh_probe" >> "$HOME/resident-phases"
      4646a printf "%s\\n" "$EPOCHREALTIME after_refresh" >> "$HOME/resident-phases"
      4671i printf "%s\\n" "$EPOCHREALTIME doctor" >> "$HOME/resident-phases"
      4671a printf "%s\\n" "$EPOCHREALTIME after_doctor" >> "$HOME/resident-phases"
      4705i printf "%s\\n" "$EPOCHREALTIME final_probe" >> "$HOME/resident-phases"
      4708i printf "%s\\n" "$EPOCHREALTIME final_decision $final_mode" >> "$HOME/resident-phases"
      4714i printf "%s\\n" "$EPOCHREALTIME restart" >> "$HOME/resident-phases"
      4718a printf "%s\\n" "$EPOCHREALTIME after_restart" >> "$HOME/resident-phases"
      4722i printf "%s\\n" "$EPOCHREALTIME verify" >> "$HOME/resident-phases"
    ' "$installer" > "$HOME/resident-installer.sh"
    installer="$HOME/resident-installer.sh"
    command="$(field ExecStart)"
    [[ -n "$command" && "$command" != *openclaw-launcher.mjs* ]]
    rpc | jq -e --arg version "$baseline" '.rpc.ok and .rpc.server.version == $version'
    cursor="$(journalctl --user -u "$unit" -n 1 --show-cursor -o cat | sed -n 's/^-- cursor: //p')"
    test -n "$cursor"
  else
    rpc | jq -e '.rpc.ok' >/dev/null
  fi
  local before
  before="$(field InvocationID)"
  test -n "$before"
  reinstall --no-prompt --no-onboard --verify
  candidate_cli
  ready
  rpc | jq -e --arg build "$build" '.rpc.ok and .rpc.server.buildId == $build'
  if [[ $baseline == 2026.11.33 ]]; then
    local status
    test "$(field ActiveState)" = active || {
      echo 'Resident: active=false failure=activity' >&2
      return 1
    }
    echo 'Resident: active=true' >&2
    test "$(field InvocationID)" != "$before" || {
      echo 'Resident: invocation_changed=false failure=invocation' >&2
      return 1
    }
    echo 'Resident: invocation_changed=true' >&2
    journalctl --user -u "$unit" --after-cursor "$cursor" -o json | \
      jq -se --rawfile phases "$HOME/resident-phases" --arg unit "$unit" --arg before "$before" '
        def valid_id: type == "string" and test("^[0-9a-f]{32}$") and . != "00000000000000000000000000000000";
        def started: ._COMM == "systemd" and .MESSAGE_ID == "39f53479d3a045ac8e11786248231fbf";
        [.[] | select(started)] as $starts |
        [$starts[] | select(.USER_UNIT == $unit) | .USER_INVOCATION_ID | select(valid_id)] as $ids |
        ("Resident: unit_id_records=\($ids|length) distinct_unit_ids=\($ids|unique|length)\n" | stderr | empty),
        # Named boundaries survive skipped calls. Journal receipt time is not causality.
        ("npm_begin npm_end refresh_probe refresh_decision after_refresh doctor after_doctor final_probe final_decision restart after_restart verify" | split(" ")) as $order |
        ($phases | split("\n") | map(select(length > 0) | split(" "))) as $rows |
        ($rows | map(.[1])) as $names |
        (if $names[:2] == ["npm_begin","npm_end"] and $names == [$order[] | select(. as $n | $names | index($n))] and
            all($rows[]; .[0] | test("^[0-9]{10}[.][0-9]{6}$")) and ($rows == ($rows|sort_by(.[0])))
          then [$rows[] | {time:(.[0]|sub("[.]";"")|tonumber), phase:.[1]}] else [] end) as $edges |
        def mode($key):
          if ($edges|length) == 0 or ($names|index($key)) == null then "unobserved"
          else $rows[$names|index($key)][2] | if . == "stage-running" or . == "stage" or . == "restart" or
            . == "restored" or . == "unknown" or . == "unloaded" then . else "unrecognized" end end;
        def wall:
          if ($edges|length) == 0 or (.__REALTIME_TIMESTAMP | type != "string" or (test("^[0-9]{16}$")|not)) then "unknown"
          else (.__REALTIME_TIMESTAMP|tonumber) as $ts | ([$edges[] | select(.time <= $ts)][-1].phase // "pre") end;
        ("Resident: refresh=\(mode("refresh_decision")) final=\(mode("final_decision")) boundaries=\($edges|map(.phase))\n" | stderr | empty),
        # Only service output carries the process invocation; manager records describe a USER_UNIT.
        def owner($id):
          if ($id|valid_id|not) then "unknown" elif $id == $before then "predecessor"
          elif ($ids|index($id)) != null then "start_\(($ids|index($id))+1)" else "unmatched" end;
        # Distinguish a quiet invocation from missing service output. Never print journal text or IDs.
        ([.[] | select(._SYSTEMD_USER_UNIT == $unit) | owner(._SYSTEMD_INVOCATION_ID)] |
          group_by(.)[] | "Resident: invocation=\(.[0]) service_records=\(length)\n" | stderr | empty),
        def event:
          (.MESSAGE | if type == "string" then . else "" end) as $m |
          if ._COMM == "systemd" and .USER_UNIT == $unit then
            if started then "started"
            elif ($m|contains("Scheduled restart job, restart counter is at ")) then "scheduled_restart"
            elif .EXIT_CODE == "exited" and .EXIT_STATUS == "0" then "exit_zero"
            elif .EXIT_CODE == "exited" and (.EXIT_STATUS | tostring | test("^[1-9][0-9]{0,2}$")) then "exit_nonzero"
            elif .EXIT_CODE == "killed" or .EXIT_CODE == "dumped" then "signal_exit"
            else empty end
          elif ._SYSTEMD_USER_UNIT == $unit then
            if ($m|test("Installation replaced: running [^ ]+ build [^ ]+; on-disk runtime chunks unavailable[.]")) then "chunks_missing"
            elif ($m|test("Installation replaced: running [^ ]+ build [^ ]+; on-disk [^ ]+ build [^ ]+[.]")) then "install_changed"
            elif ($m|contains("received SIGUSR2; restarting")) then "restart_request"
            elif ($m|contains("restart mode: full process restart (supervisor restart)")) then "supervisor_restart"
            elif ($m|contains("received SIGTERM; shutting down")) then "term_stop"
            else empty end
          else empty end;
        # Preserve first occurrence order, including events within a single wall interval.
        ([.[] | event as $event |
          [owner(if ._COMM == "systemd" then .USER_INVOCATION_ID else ._SYSTEMD_INVOCATION_ID end), wall, $event]] |
          to_entries | group_by(.value) | sort_by(.[0].key)[] | .[0].value as $v |
          "Resident: invocation=\($v[0]) wall=\($v[1]) event=\($v[2]) count=\(length)\n" | stderr | empty),
        $starts |
        length |
        ("Resident: post_cursor_starts=\(.)\n" | stderr | empty), (. == 1)' >/dev/null || {
      status=$?
      echo 'Resident: failure=start-proof' >&2
      return "$status"
    }
  else
    test "$(field ActiveState)" = active
    test "$(field InvocationID)" != "$before"
  fi
  if grep -F 'Gateway restart failed' "$HOME/installer.log"; then
    echo 'Installer reported restart failure although the replacement Gateway is ready and serving RPC.' >&2
    return 1
  fi
  echo "Running: replacement is ready and serving candidate $build on $port."
}

if [[ $baseline == 2026.11.33 ]]; then
  running
  exit 0
fi
systemctl --user start "$unit"
ready
systemctl --user stop "$unit"
seed="$(mktemp -d "$HOME/installer-seed.XXXXXXXX")"
cp -a --reflink=auto "$HOME/.local" "$HOME/.openclaw" "$HOME/.config" "$seed/"

set +e
(set -e; stopped)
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
