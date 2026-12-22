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
check_published_unit() {
  local command
  command="$(field ExecStart)"
  [[ "$command" == *"$HOME/.local/lib/node_modules/openclaw/"* && "$command" != *openclaw-launcher.mjs* ]]
  [[ " $command " == *" --port $port "* ]]
  test "$(field FragmentPath)" = "$HOME/.config/systemd/user/$unit"
}
explain_published_starts() {
  node --input-type=module - "$unit" "$(id -u)" "$before" "$before_pid" "$(field InvocationID)" "$(field MainPID)" "$build" "$predecessor_build" <<'NODE'
import { readFileSync, statSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
const [unit, uid, before, oldPid, after, newPid, build, previous] = process.argv.slice(2);
function bounded(name) {
  const file = `${process.env.HOME}/${name}`;
  if (statSync(file).size > 4 * 1024 * 1024) throw new Error('Oversize published-running evidence');
  return readFileSync(file, 'utf8');
}
const rows = bounded('starts.json').trim().split('\n').map(line => JSON.parse(line));
const starts = rows.filter(row => row._COMM === 'systemd' && row.MESSAGE_ID === '39f53479d3a045ac8e11786248231fbf');
const db = new DatabaseSync(`${process.env.HOME}/.openclaw/state/openclaw.sqlite`, { readOnly: true });
const boots = db.prepare(`SELECT pid, started_at_ms, completed_at_ms, outcome, reason
  FROM gateway_boot_lifecycle ORDER BY started_at_ms LIMIT 4`).all();
db.close();
const [old, replacement, current] = boots;
const invocations = starts.map(row => row.USER_INVOCATION_ID);
const ids = [before, ...invocations];
const linked = (pid, id) => rows.some(row => row._SYSTEMD_USER_UNIT === unit && row._UID === uid &&
  row._SYSTEMD_INVOCATION_ID === id && row._PID === String(pid));
const native = starts.length === 2 && starts.every(row => row.USER_UNIT === unit && row._UID === uid) &&
  ids.every(id => typeof id === 'string' && /^[a-f0-9]{32}$/.test(id)) && new Set(ids).size === 3 &&
  invocations[1] === after && linked(replacement?.pid, invocations[0]) && linked(newPid, after);
const failures = [];
function outcome(label, actual, expected) {
  if (actual === expected) return;
  const known = ['planned_restart', 'clean_stop', 'forced_stop', 'startup_failed', 'startup_failure_repaired'];
  failures.push(`${label}-outcome:${actual == null ? 'missing' : known.includes(actual) ? actual : 'other'}`);
}
function timing(label, row, next) {
  if (row.completed_at_ms == null) failures.push(`${label}-end:missing`);
  else if (!(row.started_at_ms < row.completed_at_ms)) failures.push(`${label}-duration:invalid`);
  else if (row.completed_at_ms > next.started_at_ms) {
    failures.push(label === 'old' ? 'old-to-middle:overlap' : 'middle-to-current:overlap');
  }
}
if (boots.length !== 3) {
  failures.push(boots.length < 3 ? 'rows:missing' : 'rows:extra');
} else {
  if (!boots.every(row => Number.isSafeInteger(row.pid) && row.pid > 0)) failures.push('pid:invalid');
  if (new Set(boots.map(row => row.pid)).size !== 3) failures.push('pid:duplicate');
  if (String(old.pid) !== oldPid) failures.push('old-pid:mismatch');
  if (String(current.pid) !== newPid) failures.push('current-pid:mismatch');
  outcome('old', old.outcome, 'planned_restart');
  outcome('middle', replacement.outcome, 'clean_stop');
  const prefix = 'gateway.installation_replaced: Installation replaced: running ';
  const expected = `${prefix}2026.11.33 build ${previous}; on-disk `;
  if (!old.reason) failures.push('reason:missing');
  else if (!old.reason.startsWith(prefix)) failures.push('reason:unexpected');
  else if (!old.reason.startsWith(expected)) failures.push('running:mismatch');
  else if (old.reason.startsWith(`${expected}runtime chunks unavailable.`)) failures.push('disk:chunks-unavailable');
  else if (!old.reason.startsWith(`${expected}2026.11.34 build ${build}.`)) failures.push('disk:mismatch');
  if (!boots.every(row => Number.isSafeInteger(row.started_at_ms))) failures.push('start:invalid');
  timing('old', old, replacement);
  timing('middle', replacement, current);
  if (current.outcome !== null) failures.push('current-outcome:present');
  if (current.completed_at_ms !== null) failures.push('current-end:present');
}
const lifecycle = failures.length === 0;
const log = bounded('installer.log').split(/\r?\n/);
const markers = [
  'WARNING: The running Gateway restarted itself for the replaced installation during this stop; its service was inspected again and the restarted process is drained and stopped instead.',
  'Stopped the managed Gateway for Doctor repair.',
  `Restarted systemd service: ${unit}`,
  'Gateway restarted and verified after Doctor maintenance.',
  `Warning: Replaced stale Gateway PID ${oldPid} through its service manager; verified 2026.11.34 build ${build} after Doctor maintenance.`,
];
const doctor = markers.every((line, i) => log.indexOf(line) > (i ? log.indexOf(markers[i-1]) : -1) &&
  log.indexOf(line) === log.lastIndexOf(line));
const observed = ids.map(id => typeof id === 'string' && /^[a-f0-9]{32}$/.test(id) ? id.slice(0, 8) : 'unknown');
console.error(`Published-running: invocations=${observed.join('->')} starts=${starts.length} boots=${boots.length} native=${native} lifecycle=${lifecycle} lifecycle-failures=${failures.join(',') || 'none'} doctor=${doctor} replacement-correlated=${native && lifecycle && doctor}`);
NODE
}
running() {
  systemctl --user start "$unit"
  ready
  local cursor before_pid predecessor_build starts
  if [[ $baseline == 2026.11.33 ]]; then
    check_published_unit
    before_pid="$(field MainPID)"
    predecessor_build="$(rpc | jq -er --arg version "$baseline" 'select(.rpc.ok and .rpc.server.version == $version) | .rpc.server.buildId | select(type == "string" and length > 0)')"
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
  if [[ $baseline == 2026.11.33 ]]; then
    rpc | jq -e --arg build "$build" --arg version "$version" '.rpc.ok and .rpc.server.buildId == $build and .rpc.server.version == $version'
  else
    rpc | jq -e --arg build "$build" '.rpc.ok and .rpc.server.buildId == $build'
  fi
  test "$(field ActiveState)" = active
  test "$(field InvocationID)" != "$before"
  if [[ $baseline == 2026.11.33 ]]; then
    check_published_unit
    if grep -Fq 'Gateway daemon detected; restarting' "$HOME/installer.log"; then
      echo 'Unexpected installer fallback after published Gateway upgrade.' >&2
      return 1
    fi
    journalctl --user -u "$unit" --after-cursor "$cursor" --no-pager -o json \
      --output-fields=_COMM,_UID,_PID,USER_UNIT,USER_INVOCATION_ID,_SYSTEMD_USER_UNIT,_SYSTEMD_INVOCATION_ID,MESSAGE_ID | \
      head -n 4097 > "$HOME/starts.json"
    test "$(wc -l < "$HOME/starts.json")" -le 4096
    starts="$(jq -s '[.[] | select(._COMM == "systemd" and .MESSAGE_ID == "39f53479d3a045ac8e11786248231fbf")] | length' "$HOME/starts.json")"
    if [[ $starts == 2 ]]; then explain_published_starts; fi
    if [[ $starts != 1 ]]; then echo "Expected one published-running systemd start, observed $starts" >&2; fi
    test "$starts" = 1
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
