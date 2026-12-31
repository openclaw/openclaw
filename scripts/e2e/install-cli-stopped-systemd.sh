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
published_endpoint() {
  local pid="$1" expected_version="$2" expected_build="$3"
  rpc | jq -sce --argjson pid "$pid" --arg unit "$unit" --argjson port "$port" \
    --arg root "${build_info%/dist/build-info.json}" --slurpfile disk "$build_info" \
    --arg version "$expected_version" --arg build "$expected_build" '
    select(length == 1) | .[0] |
    select(.rpc.ok == true and .rpc.server.version == $version and
      (.rpc.server.buildId | type == "string" and length > 0) and
      ($build == "" or .rpc.server.buildId == $build)) |
    {build: .rpc.server.buildId, owned: (
      $pid > 0 and .service.loaded == true and .service.runtime.state == "active" and
      .service.runtime.status == "running" and .service.runtime.pid == $pid and
      .service.runtime.systemd.scope == "user" and .service.runtime.systemd.unit == $unit and
      (.service.runtime.inspectionFailure | not) and (.service.command.foreignServiceAccount | not) and
      (.service.installationDrift | not) and .service.layout.packageRootReal == $root and
      ($disk | length) == 1 and $disk[0].version == $version and $disk[0].buildId == .rpc.server.buildId and
      .gateway.port == $port and .gateway.portSource == "service args" and
      .port.port == $port and .port.status == "busy" and (.port.listeners | type) == "array" and
      (.port.listeners | length) > 0 and all(.port.listeners[]; .pid == $pid))}'
}
verify_published_handoff() {
  node --input-type=module - "$unit" "$(id -u)" "$before" "$before_pid" "$after" "$after_pid" "$build" "$old_endpoint" "$new_endpoint" <<'NODE'
import { readFileSync, statSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
const [unit, uid, before, oldPid, after, newPid, build, oldEndpoint, newEndpoint] = process.argv.slice(2);
const { build: previous, owned: oldOwned } = JSON.parse(oldEndpoint);
const { owned: newOwned } = JSON.parse(newEndpoint);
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
function linked(pid, id) {
  const matches = row => row._SYSTEMD_USER_UNIT === unit && row._PID === String(pid);
  if (rows.some(row => matches(row) && (row._UID !== uid || row._SYSTEMD_INVOCATION_ID !== id))) return -1;
  return rows.findIndex(matches);
}
const [first, second] = starts.map(row => rows.indexOf(row));
const middle = linked(replacement?.pid, invocations[0]);
const native = starts.length === 2 && starts.every(row => row.USER_UNIT === unit && row._UID === uid) &&
  ids.every(id => typeof id === 'string' && /^[a-f0-9]{32}$/.test(id)) && new Set(ids).size === 3 &&
  invocations[1] === after && first < middle && middle < second && second < linked(newPid, after);
const failures = [];
const prefix = 'gateway.installation_replaced: Installation replaced: running ';
const expected = `${prefix}2026.11.33 build ${previous}; on-disk `;
const chunks = `${expected}runtime chunks unavailable.`;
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
  if (!old.reason) failures.push('reason:missing');
  else if (!old.reason.startsWith(prefix)) failures.push('reason:unexpected');
  else if (!old.reason.startsWith(expected)) failures.push('running:mismatch');
  else if (old.reason.startsWith(chunks)) failures.push('disk:chunks-unavailable');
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
function startedBetween(start, exited, booted) {
  if (typeof start.__REALTIME_TIMESTAMP !== 'string' || !/^[0-9]+$/.test(start.__REALTIME_TIMESTAMP)) return false;
  const at = Number(start.__REALTIME_TIMESTAMP);
  return Number.isSafeInteger(at) && exited.completed_at_ms <= Math.floor(at / 1000) &&
    Math.floor(at / 1000) <= booted.started_at_ms;
}
const endpoints = oldOwned && newOwned && previous !== build &&
  [previous, build].every(value => typeof value === 'string' && /^[a-z0-9._-]+$/i.test(value) && value !== 'unknown');
const triggered = failures.length === 1 && failures[0] === 'disk:chunks-unavailable' &&
  old.reason === `${chunks}; restart (SIGUSR2: ${chunks})` && replacement.reason === 'stop (SIGTERM)';
const ordered = native && boots.length === 3 && startedBetween(starts[0], old, replacement) &&
  startedBetween(starts[1], replacement, current);
const handoff = ordered && endpoints && triggered && doctor &&
  log.filter(line => /^(?:Started|Restarted) systemd service:/.test(line)).length === 1 &&
  !log.some(line => /Gateway daemon detected; restarting|Gateway restart failed|Could not confirm Gateway restoration/.test(line));
const stopEvents = rows.slice(first + 1, second).filter(row => row._COMM === 'systemd' &&
  ['de5b426a63be47a7b6ac3eaac82e2f6f', '9d1aaa27d60140bd96365438aad20286'].includes(row.MESSAGE_ID));
const [begin, end] = stopEvents;
const pairedOwner = stopEvents.length === 2 &&
  begin.MESSAGE_ID === 'de5b426a63be47a7b6ac3eaac82e2f6f' && end.MESSAGE_ID === '9d1aaa27d60140bd96365438aad20286' &&
  stopEvents.every(row => row.USER_UNIT === unit && row._UID === uid && row.USER_INVOCATION_ID === invocations[0]);
const pairedJob = pairedOwner && typeof begin.JOB_ID === 'string' && /^[1-9][0-9]*$/.test(begin.JOB_ID) &&
  begin.JOB_ID === end.JOB_ID && end.JOB_RESULT === 'done';
// A service can exit before recording a boot. Do not assign rows by position or infer a handoff.
if (!handoff && starts.length === 2) {
  const manager = starts.every(row => row.USER_UNIT === unit && row._UID === uid);
  const distinct = ids.every(id => typeof id === 'string' && /^[a-f0-9]{32}$/.test(id)) &&
    new Set(ids).size === 3 && invocations[1] === after;
  const inFirst = pid => {
    const index = linked(pid, invocations[0]);
    return distinct && first < index && index < second;
  };
  const seen = new Set(rows.slice(first + 1, second).filter(row =>
    row._SYSTEMD_USER_UNIT === unit && row._UID === uid && row._SYSTEMD_INVOCATION_ID === invocations[0] &&
    typeof row._PID === 'string' && /^[1-9][0-9]*$/.test(row._PID)).map(row => row._PID));
  const firstProcess = seen.size === 1 && inFirst(seen.values().next().value);
  const finalProcess = distinct && second < linked(newPid, after);
  const roles = boots.map(({pid}) => String(pid) === oldPid ? 'old' : String(pid) === newPid ? 'current' :
    Number.isSafeInteger(pid) && pid > 0 && inFirst(pid) ? 'middle' : 'other');
  console.error(`Published-running: rejected manager=${manager} invocations=${distinct} first-process=${firstProcess} final-process=${finalProcess} boot-roles=${roles.join(',') || 'none'} stop-pair=${manager && distinct && pairedJob}`);
}
if (lifecycle) {
  const disk = `${expected}2026.11.34 build ${build}.`;
  const diskTrigger = old.reason === `${disk}; restart (SIGUSR2: ${disk.slice(0, 200)})`;
  const middleTerm = replacement.reason === 'stop (SIGTERM)';
  const repair = ['Doctor: maintenance begin', markers[1], 'Doctor: maintenance finish',
    markers[2], markers[3], 'Doctor: maintenance release'];
  const doctorRepair = repair.every((line, i) => log.indexOf(line) > (i ? log.indexOf(repair[i-1]) : -1) &&
    log.indexOf(line) === log.lastIndexOf(line));
  const stopOwner = ordered && pairedOwner;
  const stopJob = ordered && pairedJob;
  const managerStop = stopJob && rows.indexOf(begin) > middle &&
    stopEvents.every(row => typeof row.__REALTIME_TIMESTAMP === 'string' && /^[0-9]+$/.test(row.__REALTIME_TIMESTAMP)) &&
    Math.floor(Number(begin.__REALTIME_TIMESTAMP) / 1000) >= replacement.started_at_ms &&
    Math.floor(Number(begin.__REALTIME_TIMESTAMP) / 1000) <= replacement.completed_at_ms &&
    Math.floor(Number(end.__REALTIME_TIMESTAMP) / 1000) >= replacement.completed_at_ms &&
    Number(end.__REALTIME_TIMESTAMP) <= Number(starts[1].__REALTIME_TIMESTAMP);
  console.error(`Published-running: disk-trigger=${diskTrigger} middle-sigterm=${middleTerm} doctor-repair=${doctorRepair} stop-events=${stopEvents.length} stop-owner=${stopOwner} stop-job=${stopJob} manager-stop=${managerStop}`);
}
console.error(`Published-running: starts=${starts.length} boots=${boots.length} native=${native} endpoints=${endpoints} triggered=${triggered} ordered=${ordered} lifecycle=${lifecycle} lifecycle-failures=${failures.join(',') || 'none'} doctor=${doctor} replacement-correlated=${native && lifecycle && doctor} handoff-evidence=${handoff}`);
if (!handoff) process.exitCode = 1;
NODE
}
# Called only after the published-running gate has rejected fallback. Never emit raw rows.
fallback_summary() {
  printf 'Published-running: fallback old-owned=%s new-owned=%s\n' \
    "$(jq -r '.owned == true' <<< "$old_endpoint")" "$(jq -r '.owned == true' <<< "$new_endpoint")"
  timeout 5s journalctl --user -u "$unit" --after-cursor "$cursor" --no-pager -o json \
    --output-fields=_COMM,_UID,USER_UNIT,USER_INVOCATION_ID,MESSAGE_ID,JOB_ID,JOB_RESULT | \
    head -n 4097 | head -c 4194305 > "$HOME/starts.json" || return 1
  test "$(wc -c < "$HOME/starts.json")" -le 4194304 || return 1
  jq -sr --arg unit "$unit" --arg uid "$(id -u)" --arg after "$after" --arg before "$before" '
    if length > 4096 then error("oversize") else . end |
    map(select(._COMM == "systemd")) |
    def owned: .USER_UNIT == $unit and ._UID == $uid;
    def start: .MESSAGE_ID == "39f53479d3a045ac8e11786248231fbf";
    def stopping: .MESSAGE_ID == "de5b426a63be47a7b6ac3eaac82e2f6f";
    def stopped: .MESSAGE_ID == "9d1aaa27d60140bd96365438aad20286";
    map(select(start or stopping or stopped)) as $events |
    map(select(start)) as $starts |
    map(select(stopping or stopped)) as $stops |
    ([$before] + ($starts | map(.USER_INVOCATION_ID))) as $ids |
    (($starts | length) > 0 and all($starts[]; owned) and
      all($ids[]; type == "string" and test("^[a-f0-9]{32}$")) and
      ($ids | unique | length) == ($ids | length) and $ids[-1] == $after) as $linked |
    ($linked and ($stops | length) == 2 and ($starts | length) <= 2 and
      ($events[-3] | stopping) and ($events[-2] | stopped) and ($events[-1] | start) and
      all($stops[]; owned and .USER_INVOCATION_ID == $ids[-2]) and
      ($stops[0].JOB_ID | type == "string" and test("^[1-9][0-9]*$")) and
      $stops[0].JOB_ID == $stops[1].JOB_ID and $stops[1].JOB_RESULT == "done") as $job |
    "Published-running: fallback starts=\($starts | length) linked=\($linked) stop-events=\($stops | length) stop-job=\($job)"' "$HOME/starts.json"
}
running() {
  systemctl --user start "$unit"
  ready
  local cursor before_pid after_pid after old_endpoint new_endpoint starts
  if [[ $baseline == 2026.11.33 ]]; then
    check_published_unit
    local initial_invocation
    initial_invocation="$(field InvocationID)"
    before_pid="$(field MainPID)"
    old_endpoint="$(published_endpoint "$before_pid" "$baseline" "")" || return 1
    test "$(field MainPID)" = "$before_pid"
    cursor="$(journalctl --user -u "$unit" -n 1 --show-cursor -o cat | sed -n 's/^-- cursor: //p')"
    test -n "$cursor"
  else
    rpc | jq -e '.rpc.ok' >/dev/null
  fi
  local before
  before="$(field InvocationID)"
  test -n "$before"
  if [[ $baseline == 2026.11.33 ]]; then test "$before" = "$initial_invocation"; fi
  if [[ $baseline == 2026.11.33 ]]; then
    # Diagnostic comparison only. The installer must not use this value for restoration.
    OPENCLAW_DIAGNOSTIC_EXPECTED_BUILD="$build" reinstall --no-prompt --no-onboard --verify
  else
    reinstall --no-prompt --no-onboard --verify
  fi
  candidate_cli
  ready
  if [[ $baseline == 2026.11.33 ]]; then
    after_pid="$(field MainPID)"
    after="$(field InvocationID)"
    new_endpoint="$(published_endpoint "$after_pid" "$version" "$build")" || return 1
  else
    rpc | jq -e --arg build "$build" '.rpc.ok and .rpc.server.buildId == $build'
  fi
  test "$(field ActiveState)" = active
  test "$(field InvocationID)" != "$before"
  if [[ $baseline == 2026.11.33 ]]; then
    check_published_unit
    if grep -Fq 'Gateway daemon detected; restarting' "$HOME/installer.log"; then
      echo 'Unexpected installer fallback after published Gateway upgrade.' >&2
      fallback_summary >&2 2>/dev/null || echo 'Published-running: fallback journal unavailable' >&2
      return 1
    fi
    journalctl --user -u "$unit" --after-cursor "$cursor" --no-pager -o json \
      --output-fields=__REALTIME_TIMESTAMP,_COMM,_UID,_PID,USER_UNIT,USER_INVOCATION_ID,_SYSTEMD_USER_UNIT,_SYSTEMD_INVOCATION_ID,MESSAGE_ID,JOB_ID,JOB_RESULT | \
      head -n 4097 > "$HOME/starts.json"
    test "$(wc -l < "$HOME/starts.json")" -le 4096
    starts="$(jq -s '[.[] | select(._COMM == "systemd" and .MESSAGE_ID == "39f53479d3a045ac8e11786248231fbf")] | length' "$HOME/starts.json")"
    if [[ $starts != 1 ]]; then
      if [[ $starts != 2 ]] || ! verify_published_handoff; then
        echo "Expected one published-running systemd start, observed $starts" >&2
        return 1
      fi
      test "$(field InvocationID)" = "$after"
      test "$(field MainPID)" = "$after_pid"
      echo "Published-running: supervisor-handoff=true" >&2
    fi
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
