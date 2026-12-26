#!/usr/bin/env bash

if [[ ${OSTYPE:-} == darwin* && $BASH != /bin/bash ]] && ((BASH_VERSINFO[0] > 5 || (BASH_VERSINFO[0] == 5 && BASH_VERSINFO[1] >= 3))); then
  exec /bin/bash "$0" "$@"
fi
set -euo pipefail

source scripts/lib/openclaw-e2e-instance.sh
source scripts/e2e/lib/upgrade-survivor/update-restart-auth.sh
source scripts/e2e/lib/prepublish-plugin-registry.sh
source scripts/lib/docker-e2e-logs.sh

if [ "${OPENCLAW_QA_ALLOW_UPDATE_FIRST_HOP:-0}" != "1" ]; then
  echo "blocked destructive package self-update; set OPENCLAW_QA_ALLOW_UPDATE_FIRST_HOP=1 to run" >&2
  exit 2
fi

SOURCE_PACKAGE=/tmp/openclaw-update-first-hop-source.tgz
SOURCE_BUILD=""
if [ -d /tmp/openclaw-first-hop-recorded ]; then
  SOURCE_PACKAGE=/tmp/openclaw-first-hop-recorded/source.tgz
  SOURCE_BUILD=/tmp/openclaw-first-hop-recorded/package/dist/build-info.json
fi
CANDIDATE_PACKAGE=/tmp/openclaw-update-first-hop-candidate.tgz
ORIGINAL_CANDIDATE_PACKAGE=/tmp/openclaw-update-first-hop-original.tgz
NEGATIVE_PACKAGE=/tmp/openclaw-update-first-hop-negative.tgz
FUTURE_PACKAGE=/tmp/openclaw-update-first-hop-future.tgz
UNSUPPORTED_ADMISSION_PACKAGE=/tmp/openclaw-update-first-hop-unsupported-admission.tgz
TARGET_BUILDS=/tmp/openclaw-update-first-hop-builds
ARTIFACT_DIR="${OPENCLAW_UPDATE_FIRST_HOP_ARTIFACT_DIR:-/tmp/openclaw-update-first-hop-artifacts}"
EXPECTED_MISSING_CHUNK="${OPENCLAW_UPDATE_FIRST_HOP_EXPECTED_MISSING_CHUNK-}"
ADMISSION_PROTOCOL="${OPENCLAW_UPDATE_FIRST_HOP_ADMISSION_PROTOCOL-}"
SCENARIO="${OPENCLAW_UPDATE_FIRST_HOP_SCENARIO:-all}"
BASE_PATH="$PATH"
ACCOUNT_HOME="$HOME"
mock_pid=""
trap 'openclaw_e2e_stop_process "${mock_pid:-}"' EXIT

export CI=true
export OPENCLAW_ALLOW_ROOT=1
export OPENCLAW_NO_ONBOARD=1
export OPENCLAW_NO_PROMPT=1
export OPENCLAW_SKIP_PROVIDERS=1
export npm_config_audit=false
export npm_config_fund=false
export npm_config_loglevel=error

required_packages=("$CANDIDATE_PACKAGE" "$FUTURE_PACKAGE")
if [ "$SCENARIO" != "missing-load-path" ]; then
  required_packages+=("$SOURCE_PACKAGE" "$ORIGINAL_CANDIDATE_PACKAGE" "$NEGATIVE_PACKAGE" "$ARTIFACT_DIR/source.json")
fi
for package_path in "${required_packages[@]}"; do
  if [ ! -f "$package_path" ]; then
    echo "missing package input: $package_path" >&2
    exit 2
  fi
done
mkdir -p "$ARTIFACT_DIR"
candidate_source_version="${OPENCLAW_UPDATE_FIRST_HOP_ORIGINAL_VERSION:?}"
if [ "$SCENARIO" = "missing-load-path" ]; then
  source_version="$(node -p 'require(process.argv[1]).sourceVersion' "$ARTIFACT_DIR/second-hop-fixture.json")"
else
  source_version="$(node -p 'require(process.argv[1]).version' "$ARTIFACT_DIR/source.json")"
fi

package_root() {
  local resident="$OPENCLAW_STATE_DIR/git-install/openclaw"
  if [ -f "$resident/package.json" ]; then
    printf '%s\n' "$resident"
    return
  fi
  printf '%s/lib/node_modules/openclaw\n' "$npm_config_prefix"
}

first_hop_timing() {
  printf 'first-hop timing: %s %ss\n' "$1" "$((SECONDS - $2))"
}



update_channel_args() {
  local version version_pattern='^[1-9][0-9]{3}\.([1-9]|1[0-2])\.([1-9][0-9]*)$'
  version="$(node -p 'require(process.argv[1]).version' "$(package_root)/package.json")"
  if [[ "$version" =~ $version_pattern ]] && ((10#${BASH_REMATCH[2]} >= 33)); then
    printf '%s\n' --channel stable
  fi
}

run_update() {
  local started=$SECONDS
  local output="$ARTIFACT_DIR/$1" target="$2" update_status=0
  local arg update_args=(--yes)
  while IFS= read -r arg; do
    update_args+=("$arg")
  done < <(update_channel_args)
  cp "$(package_root)/package.json" "$output-source-package.json"
  printf '%q ' env "PATH=$PATH" "npm_config_prefix=$npm_config_prefix" \
    "OPENCLAW_UPDATE_PACKAGE_SPEC=$target" openclaw \
    update "${update_args[@]}" "--tag=$target" --json >"$output-command.txt"
  printf '\n' >>"$output-command.txt"
  OPENCLAW_UPDATE_PACKAGE_SPEC="$target" \
    openclaw update "${update_args[@]}" "--tag=$target" --json \
    >"$output.stdout" 2>"$output.stderr" || update_status="$?"
  printf '%s\n' "$update_status" >"$output.exit"
  node - "$output.stdout" <<'TIMINGS'
const fs = require("node:fs");
try {
  const raw = fs.readFileSync(process.argv[2], "utf8");
  const result = JSON.parse(raw.slice(raw.indexOf("{")));
  console.log("first-hop update steps:", JSON.stringify({
    durationMs: result.durationMs,
    steps: result.steps?.map(({ name, durationMs }) => ({ name, durationMs })),
    retention: result.run?.steps
      ?.filter(({ step }) => step.includes("updater-runtime-retention"))
      .map(({ step, startedAtMs, endedAtMs }) => ({ step, startedAtMs, endedAtMs })),
  }));
} catch (error) {
  console.error("first-hop timing JSON unavailable:", error.message);
}
TIMINGS
  if [ "$update_status" -ne 0 ]; then
    echo "package update $1 exited with status $update_status" >&2
    docker_e2e_print_log "$output.stdout" >&2
    docker_e2e_print_log "$output.stderr" >&2
  fi
  first_hop_timing "$1 update" "$started"
  return "$update_status"
}

assert_admission() {
  local output="$ARTIFACT_DIR/$1" owner="$2" warning="${3:-}"
  node --input-type=module - "$output" "$owner" "$warning" <<'ADMISSION'
import assert from "node:assert/strict";
import fs from "node:fs";
import { assertCompletedUpdate, assertTerminalUpdateReceipt } from "./scripts/lib/update-receipt.mjs";
const [output, owner, warning] = process.argv.slice(2);
const raw = fs.readFileSync(`${output}.stdout`, "utf8");
const result = JSON.parse(raw.slice(raw.indexOf("{")));
const source = JSON.parse(fs.readFileSync(`${output}-source-package.json`, "utf8"));
assert.equal(source.openclaw?.updateAdmissionProtocol, 1, "Source must support candidate admission");
if (result.phase !== undefined) {
  const admission = result.origin?.releaseAdmission;
  const checks = result.steps.filter(({ step }) => step === "candidate-release-check");
  if (owner === "candidate") {
    assertCompletedUpdate(result);
    assert.equal(admission?.owner, "candidate");
    assert.equal(admission.candidateVersion, result.target?.version);
    assert.equal(admission.candidateVersion, result.after?.version);
    assert.equal(admission.verdict, "admit");
    assert.equal(admission.reason, undefined);
    assert.deepEqual(checks.map(({ status }) => status), ["completed"]);
    if (warning) {
      assert(admission.warnings.some((entry) => entry.code === warning), "Missing candidate warning " + warning);
    }
  } else {
    assertTerminalUpdateReceipt(result, "failed");
    assert.equal(result.reason, "release-updates-unsupported");
    assert(result.target?.version, "Refusal must identify the requested target");
    assert.notEqual(result.target?.version, source.version);
    assert.equal(result.before?.version, source.version);
    assert.equal(admission, undefined, "Unsupported target must not execute the release check");
    assert.deepEqual(checks, []);
  }
  fs.writeFileSync(output + "-admission.json", JSON.stringify({ status: result.status, admission, reason: result.reason }, null, 2) + "\n");
  process.exit(0);
}
assert.equal(result.status, "ok");
assert.equal(result.run?.admission?.owner, owner);
const verdict = result.run.origin?.candidateAdmission;
if (owner === "candidate") {
  assert.equal(result.run.admission.protocol, 1);
  assert.equal(verdict?.protocol, 1);
  assert.equal(verdict.verdict, "admit");
  assert.deepEqual(verdict.reasons, []);
  assert.equal(result.run.admission.candidateVersion, verdict.facts.candidateVersion);
  assert.deepEqual(result.run.admission.checks, verdict.facts.checks);
  assert(result.run.steps.some(step => step.step === "candidate-admission"));
  if (warning) {
    assert(verdict.warnings.some(entry => entry.code === warning), `Missing candidate warning ${warning}`);
    assert(verdict.facts.checks.some(check => check.status === "warn"), "Candidate checks omitted warning status");
  }
} else {
  assert.equal(verdict, undefined, "Unsupported target must not execute candidate admission");
  assert.equal(warning, "update-admission-unsupported-target");
  assert.equal(result.run.steps.filter(step => step.step === `warning:${warning}`).length, 1);
}
fs.writeFileSync(`${output}-admission.json`, `${JSON.stringify({ status: result.status, admission: result.run.admission, verdict }, null, 2)}\n`);
ADMISSION
}

update_restart_route() {
  node --input-type=module - "$ARTIFACT_DIR/$1.stdout" <<'UPDATE_RESTART_ROUTE'
import assert from "node:assert/strict";
import fs from "node:fs";
import { assertCompletedUpdate } from "./scripts/lib/update-receipt.mjs";
const raw = fs.readFileSync(process.argv[2], "utf8");
const result = JSON.parse(raw.slice(raw.indexOf("{")));
if (assertCompletedUpdate(result)) {
  const { after, steps, target, verification } = result;
  assert(after?.version && after.buildId, "Update did not identify the activated build");
  assert.equal(after.version, target?.version);
  assert.equal(after.version, verification?.runningVersion);
  assert.equal(after.buildId, verification?.runningBuildId);
  assert(verification.booted && verification.serviceRunning && verification.coreReady && verification.versionMatch);
  assert(steps.some(({ step, status }) => step === "activating" && status === "completed"));
  console.log("resident");
} else {
  console.log("legacy");
}
UPDATE_RESTART_ROUTE
}

record_residue() {
  local output="$1"
  find "$npm_config_prefix/lib/node_modules" -maxdepth 2 \
    \( -name '.openclaw-update-*' -o -name '.openclaw.update-stage-*' \
      -o -name '.openclaw.package-backup-*' -o -name 'openclaw.backup-*' -o -name '*.rollback-*' \) \
    -print | sort >"$output"
}

assert_no_residue() {
  local file="$1"
  shift
  if [ ! -s "$file" ]; then
    return 0
  fi
  if [ "$#" -eq 0 ]; then
    echo "update left transaction residue" >&2
    cat "$file" >&2
    return 1
  fi
  openclaw update cleanup --dry-run --json >"$file-cleanup.json" 2>"$file-cleanup.stderr" || return "$?"
  node --input-type=module - "$file" "$@" <<'RESIDUE'
import assert from "node:assert/strict";
import fs from "node:fs";
import { assertCompletedUpdate, assertTerminalUpdateReceipt } from "./scripts/lib/update-receipt.mjs";
const [file, ...receipts] = process.argv.slice(2);
const completedRuns = new Set(receipts.map(receipt => {
  const raw = fs.readFileSync(receipt, "utf8");
  const result = JSON.parse(raw.slice(raw.indexOf("{")));
  assertCompletedUpdate(result);
  const run = result.run ?? result;
  assertTerminalUpdateReceipt(run, "succeeded");
  return run.runId;
}));
const cleanup = JSON.parse(fs.readFileSync(`${file}-cleanup.json`, "utf8"));
assert.equal(cleanup.dryRun, true);
assert.equal(cleanup.status, "preview");
const retained = new Set(cleanup.artifacts.filter(item =>
  item.kind === "database-snapshot" && item.outcome === "protected" &&
  item.reason === "awaiting-later-verified-update" &&
  item.runs.length === 1 && completedRuns.has(item.runs[0])
).map(item => item.path));
const residue = fs.readFileSync(file, "utf8").trim().split("\n");
assert.deepEqual(residue.filter(entry => !retained.has(entry)), [], "update left transaction residue");
console.log("Retained current update database snapshots:", residue);
RESIDUE
}

wait_service_active() {
  for _ in $(seq 1 300); do
    if systemctl --user is-active openclaw-gateway.service >/dev/null 2>&1; then
      return 0
    fi
    sleep 0.1
  done
  echo "managed service did not become active" >&2
  return 1
}

record_service_state() {
  local output="$1"
  systemctl --user show \
    --property=Id,LoadState,ActiveState,SubState,Result,NRestarts,StartLimitBurst,MainPID,ExecMainStatus,ExecMainCode,KillMode,TasksCurrent,MemoryCurrent \
    openclaw-gateway.service >"$output"
}

assert_installed_build() {
  local expected_package="$1" output="$2"
  local expected_build="${3:-}"
  if [ -z "$expected_build" ]; then
    if [ "$expected_package" = "$CANDIDATE_PACKAGE" ]; then
      expected_build="$TARGET_BUILDS/candidate-build-info.json"
    elif [ "$expected_package" = "$FUTURE_PACKAGE" ] && [ "$ADMISSION_PROTOCOL" = 1 ] && [ "$SCENARIO" != missing-load-path ]; then
      expected_build="$TARGET_BUILDS/future-archive.json"
    fi
  fi
  if [ -n "$expected_build" ]; then
    cp "$expected_build" "$output.expected" 2>"$output.tar.stderr"
  else
    tar -xOf "$expected_package" package/dist/build-info.json \
      >"$output.expected" 2>"$output.tar.stderr"
  fi
  cp "$(package_root)/dist/build-info.json" "$output"
  if ! cmp -s "$output.expected" "$output"; then
    echo "installed package build did not match selected candidate" >&2
    diff -u "$output.expected" "$output" >&2 || true
    return 1
  fi
}

setup_lane() {
  local started=$SECONDS install_started=$SECONDS
  local lane="$1" port="$2" source_package="${3:-$SOURCE_PACKAGE}" missing_path="${4:-0}"
  local runtime_root="/tmp/openclaw-update-first-hop-runtime/$lane"
  export HOME="$ACCOUNT_HOME"
  export OPENCLAW_STATE_DIR="$HOME/.openclaw"
  export OPENCLAW_CONFIG_PATH="$OPENCLAW_STATE_DIR/openclaw.json"
  export npm_config_prefix="$runtime_root/npm-prefix"
  export NPM_CONFIG_PREFIX="$npm_config_prefix"
  export npm_config_cache="$runtime_root/npm-cache"
  export NPM_CONFIG_CACHE="$npm_config_cache"
  export PATH="$npm_config_prefix/bin:$BASE_PATH"
  export OPENCLAW_UPGRADE_SURVIVOR_SYSTEMCTL_SHIM_LOG="$ARTIFACT_DIR/$lane-systemctl.log"
  export OPENCLAW_UPGRADE_SURVIVOR_SYSTEMCTL_SHIM_PID_FILE="$ARTIFACT_DIR/$lane-systemctl.pid"
  export OPENCLAW_UPGRADE_SURVIVOR_SYSTEMCTL_SHIM_DAEMON_LOG="$ARTIFACT_DIR/$lane-gateway.log"

  mkdir -p "$OPENCLAW_STATE_DIR" "$npm_config_prefix" "$npm_config_cache"
  npm install -g --prefix "$npm_config_prefix" "$source_package" --no-fund --no-audit \
    >"$ARTIFACT_DIR/$lane-install-source.log" 2>&1 || {
      docker_e2e_print_log "$ARTIFACT_DIR/$lane-install-source.log" >&2
      return 1
    }
  first_hop_timing "$lane install" "$install_started"
  openclaw --version >"$ARTIFACT_DIR/$lane-source-version.txt"
  local source_build=""
  if [ "$source_package" = "$SOURCE_PACKAGE" ]; then
    source_build="$SOURCE_BUILD"
  fi
  assert_installed_build "$source_package" "$ARTIFACT_DIR/$lane-source-build-info.json" "$source_build"


  install_update_restart_systemctl_shim absent
  openclaw config set gateway.mode local >"$ARTIFACT_DIR/$lane-config.log" 2>&1
  openclaw config set gateway.port "$port" >>"$ARTIFACT_DIR/$lane-config.log" 2>&1
  openclaw config set gateway.reload.mode off >>"$ARTIFACT_DIR/$lane-config.log" 2>&1
  case "$source_version" in
    2026.9.2 | 2026.9.3)
      node scripts/e2e/lib/release-scenarios/assertions.mjs configure-mock-openai 44212
      ;;
  esac
  if [ "$missing_path" = "1" ]; then
    export OPENCLAW_UPGRADE_SURVIVOR_RUNTIME_ROOT="$runtime_root"
    export OPENCLAW_UPGRADE_SURVIVOR_ARTIFACT_ROOT="$ARTIFACT_DIR/$lane"
    node scripts/e2e/lib/release-scenarios/assertions.mjs configure-mock-openai 44212
    node - "$OPENCLAW_CONFIG_PATH" <<'PLUGIN_CONFIG'
const fs = require("node:fs"), file = process.argv[2];
const config = JSON.parse(fs.readFileSync(file, "utf8"));
config.plugins.allow ??= [];
config.plugins.entries ??= {};
fs.writeFileSync(file, `${JSON.stringify(config, null, 2)}\n`);
PLUGIN_CONFIG
    node scripts/e2e/lib/upgrade-survivor/missing-load-path.mjs missing-load-path seed
  fi
  openclaw gateway install --force --json \
    >"$ARTIFACT_DIR/$lane-service-install.json" \
    2>"$ARTIFACT_DIR/$lane-service-install.err" || {
      docker_e2e_print_log "$ARTIFACT_DIR/$lane-service-install.json" >&2
      docker_e2e_print_log "$ARTIFACT_DIR/$lane-service-install.err" >&2
      return 1
    }
  wait_service_active
  cp "$OPENCLAW_UPGRADE_SURVIVOR_SYSTEMCTL_SHIM_PID_FILE" "$ARTIFACT_DIR/$lane-before.pid"
  record_service_state "$ARTIFACT_DIR/$lane-service-before.txt"
  openclaw_e2e_wait_gateway_ready \
    "$(cat "$OPENCLAW_UPGRADE_SURVIVOR_SYSTEMCTL_SHIM_PID_FILE")" \
    "$OPENCLAW_UPGRADE_SURVIVOR_SYSTEMCTL_SHIM_DAEMON_LOG" 300 "$port"
  if [ "$missing_path" = "1" ]; then
    node scripts/e2e/lib/upgrade-survivor/missing-load-path.mjs missing-load-path unavailable
  fi
  first_hop_timing "$lane setup" "$started"
}

stop_lane() {
  systemctl --user stop openclaw-gateway.service >/dev/null 2>&1 || true
}

reset_lane() {
  local started=$SECONDS
  local lane="${1:-negative}"
  openclaw gateway uninstall --json \
    >"$ARTIFACT_DIR/$lane-service-uninstall.json" \
    2>"$ARTIFACT_DIR/$lane-service-uninstall.err" || true
  rm -rf \
    "$HOME/.openclaw" \
    "$HOME/.config/systemd/user/openclaw-gateway.service" \
    "$HOME/.config/systemd/user/default.target.wants/openclaw-gateway.service"
  systemctl --user daemon-reload || return "$?"
  first_hop_timing "$lane reset" "$started"
}

run_negative_control() {
  local lane=negative
  openclaw_prepublish_plugin_registry_run_published setup_lane "$lane" 18791
  local update_status=0
  run_update "$lane-update" "$NEGATIVE_PACKAGE" || update_status="$?"
  local assert_started=$SECONDS
  assert_installed_build "$CANDIDATE_PACKAGE" "$ARTIFACT_DIR/$lane-installed-build-info.json"
  record_residue "$ARTIFACT_DIR/$lane-transaction-residue.txt"
  assert_no_residue "$ARTIFACT_DIR/$lane-transaction-residue.txt"

  if [ "$update_status" -ne 1 ]; then
    echo "negative control expected update exit 1, got $update_status" >&2
    return 1
  fi
  if ! grep -Fq "$EXPECTED_MISSING_CHUNK" \
    "$ARTIFACT_DIR/$lane-update.stdout" "$ARTIFACT_DIR/$lane-update.stderr"; then
    echo "negative control did not reproduce missing $EXPECTED_MISSING_CHUNK" >&2
    return 1
  fi
  if systemctl --user is-active openclaw-gateway.service >/dev/null 2>&1; then
    echo "negative control unexpectedly preserved the stopped service" >&2
    return 1
  fi
  record_service_state "$ARTIFACT_DIR/$lane-service-after.txt" || true
  first_hop_timing "$lane assertions" "$assert_started"
  stop_lane
  reset_lane
}

run_positive_hops() {
  local lane=positive
  openclaw_prepublish_plugin_registry_run_published setup_lane "$lane" 18792
  local previous_pid current_pid hop target assert_started route=""
  local completed_receipts=()
  local service_pids
  service_pids=("$(cat "$ARTIFACT_DIR/$lane-before.pid")")
  local first_target="$CANDIDATE_PACKAGE" bridge_free
  bridge_free="$(node -p 'require(process.argv[1]).bridgeFreeFirstHop === true' "$ARTIFACT_DIR/source.json")"
  if [ "$bridge_free" = true ]; then
    first_target="$NEGATIVE_PACKAGE"
  fi
  local hops=(first second)
  if [ "$ADMISSION_PROTOCOL" = "1" ]; then
    hops+=(unsupported-admission)
  fi
  for hop in "${hops[@]}"; do
    case "$hop" in
      first) target="$first_target" ;;
      second) target="$FUTURE_PACKAGE" ;;
      unsupported-admission) target="$UNSUPPORTED_ADMISSION_PACKAGE" ;;
    esac
    previous_pid="${service_pids[${#service_pids[@]} - 1]}"
    if [ "$hop" = unsupported-admission ] && [ "$route" = resident ]; then
      local refusal_status=0
      run_update "$lane-$hop" "$target" || refusal_status="$?"
      [ "$refusal_status" -eq 1 ] || return 1
      assert_admission "$lane-$hop" installed
      assert_installed_build "$FUTURE_PACKAGE" "$ARTIFACT_DIR/$lane-$hop-build-info.json" \
        "$ARTIFACT_DIR/$lane-second-build-info.json.expected"
      wait_service_active
      [ "$(cat "$OPENCLAW_UPGRADE_SURVIVOR_SYSTEMCTL_SHIM_PID_FILE")" = "$previous_pid" ] || return 1
      record_residue "$ARTIFACT_DIR/$lane-$hop-transaction-residue.txt"
      assert_no_residue "$ARTIFACT_DIR/$lane-$hop-transaction-residue.txt" "${completed_receipts[@]}"
      record_service_state "$ARTIFACT_DIR/$lane-service-after-$hop.txt"
      continue
    fi
    run_update "$lane-$hop" "$target"
    route="$(update_restart_route "$lane-$hop")" || return "$?"
    assert_started=$SECONDS
    if [ "$ADMISSION_PROTOCOL" = "1" ]; then
      case "$hop" in
        second) assert_admission "$lane-$hop" candidate ;;
        unsupported-admission) assert_admission "$lane-$hop" installed update-admission-unsupported-target ;;
      esac
    fi
    assert_installed_build "$target" "$ARTIFACT_DIR/$lane-$hop-build-info.json"
    if [ "$hop" = first ] && [ "$candidate_source_version" = "2026.9.3" ]; then
      node scripts/e2e/lib/external-package-transition.mjs schema 16 \
        >"$ARTIFACT_DIR/$lane-first-shared-schema.json"
    fi
    wait_service_active
    current_pid="$(cat "$OPENCLAW_UPGRADE_SURVIVOR_SYSTEMCTL_SHIM_PID_FILE")"
    if [ "$route" = legacy ] && [ "$current_pid" = "$previous_pid" ]; then
      echo "$hop hop did not replace the managed service process" >&2
      return 1
    fi
    if [ "$hop" != unsupported-admission ] && grep -Eq 'ERR_MODULE_NOT_FOUND|Cannot find module' \
      "$ARTIFACT_DIR/$lane-$hop.stdout" "$ARTIFACT_DIR/$lane-$hop.stderr"; then
      echo "$hop hop reported a missing runtime import" >&2
      return 1
    fi
    completed_receipts+=("$ARTIFACT_DIR/$lane-$hop.stdout")
    record_residue "$ARTIFACT_DIR/$lane-$hop-transaction-residue.txt"
    assert_no_residue "$ARTIFACT_DIR/$lane-$hop-transaction-residue.txt" "${completed_receipts[@]}"
    record_service_state "$ARTIFACT_DIR/$lane-service-after-$hop.txt"
    service_pids+=("$current_pid")
    if [ "$hop" = first ]; then
      node scripts/e2e/lib/release-scenarios/assertions.mjs configure-mock-openai 44212
    elif [ "$hop" = second ]; then
      printf '%s\n' "${service_pids[@]}" >"$ARTIFACT_DIR/$lane-service-pids.txt"
    fi
    first_hop_timing "$lane-$hop assertions" "$assert_started"
  done
  stop_lane
}

run_missing_path_admission() {
  local started=$SECONDS
  local lane=admission-missing-load-path route
  if [ "$SCENARIO" != "missing-load-path" ]; then
    reset_lane positive
  fi
  setup_lane "$lane" 18793 "$CANDIDATE_PACKAGE" 1
  run_update "$lane-update" "$FUTURE_PACKAGE"
  route="$(update_restart_route "$lane-update")" || return "$?"
  local assert_started=$SECONDS
  assert_admission "$lane-update" candidate configured-plugin-path-unavailable
  assert_installed_build "$FUTURE_PACKAGE" "$ARTIFACT_DIR/$lane-build-info.json"
  cp "$ARTIFACT_DIR/$lane-update.stdout" "$OPENCLAW_UPGRADE_SURVIVOR_ARTIFACT_ROOT/update.json"
  node scripts/e2e/lib/upgrade-survivor/missing-load-path.mjs missing-load-path post-update
  wait_service_active
  openclaw_e2e_wait_gateway_ready \
    "$(cat "$OPENCLAW_UPGRADE_SURVIVOR_SYSTEMCTL_SHIM_PID_FILE")" \
    "$OPENCLAW_UPGRADE_SURVIVOR_SYSTEMCTL_SHIM_DAEMON_LOG" 300 18793
  stop_lane
  openclaw doctor --fix --non-interactive \
    >"$ARTIFACT_DIR/$lane-doctor.log" 2>&1
  local lint_exit=0
  openclaw doctor --lint --json --severity-min warning \
    --only core/doctor/final-config-validation \
    >"$OPENCLAW_UPGRADE_SURVIVOR_ARTIFACT_ROOT/missing-load-path/doctor-lint.json" \
    2>"$OPENCLAW_UPGRADE_SURVIVOR_ARTIFACT_ROOT/missing-load-path/doctor-lint.err" || lint_exit=$?
  [ "$lint_exit" -eq 1 ]
  node scripts/e2e/lib/upgrade-survivor/missing-load-path.mjs missing-load-path post-doctor

  systemctl --user stop openclaw-gateway.service
  node scripts/e2e/lib/upgrade-survivor/update-admission-entry-probe.mjs \
    "$(package_root)" "$ARTIFACT_DIR/$lane-entry-probe.json" "$route"
  record_residue "$ARTIFACT_DIR/$lane-transaction-residue.txt"
  assert_no_residue "$ARTIFACT_DIR/$lane-transaction-residue.txt" "$ARTIFACT_DIR/$lane-update.stdout"
  stop_lane
  first_hop_timing "$lane assertions" "$assert_started"
  first_hop_timing "$lane total" "$started"
}

export OPENAI_API_KEY="sk-openclaw-first-hop"
export MOCK_REQUEST_LOG="$ARTIFACT_DIR/openai-requests.jsonl"
mock_pid="$(openclaw_e2e_start_mock_openai 44212 "$ARTIFACT_DIR/mock-openai.log")"
openclaw_e2e_wait_mock_openai 44212
if [ "$SCENARIO" != "missing-load-path" ]; then
  if [ -n "$EXPECTED_MISSING_CHUNK" ]; then
    run_negative_control
  else
    echo "No deterministic missing-chunk restart control for $source_version; positive hops remain required."
  fi
  run_positive_hops
fi
if [ "$SCENARIO" != "source" ] && [ "$ADMISSION_PROTOCOL" = "1" ]; then
  run_missing_path_admission
elif [ "$SCENARIO" = "missing-load-path" ]; then
  echo "the missing-load-path scenario requires candidate admission protocol 1" >&2
  exit 2
fi

node -e '
  const fs = require("node:fs"), path = require("node:path");
  const [root, scenario] = process.argv.slice(1);
  const read = name => JSON.parse(fs.readFileSync(path.join(root, name), "utf8"));
  const summary = {};
  if (scenario !== "missing-load-path") {
    const source = read("source.json");
    const secondHopFixture = read("second-hop-fixture.json");
    const retainedLegacyCompatibilityChunks = secondHopFixture.retainedLegacyCompatibilityChunks ?? [];
    const [sourcePid, candidatePid, futurePid] = fs.readFileSync(path.join(root, "positive-service-pids.txt"), "utf8").trim().split("\n").map(Number);
    Object.assign(summary, {
      source,
      negativeControl: source.expectedMissingChunk
        ? { status: "passed", exit: 1, missingChunk: source.expectedMissingChunk }
        : source.negativeControl,
      firstHop: { exit: 0, method: "in-process-self-update", selfUpdatePassed: true, serviceIntent: "active", residueCount: 0, build: read("positive-first-build-info.json"), beforePid: sourcePid, afterPid: candidatePid },
      secondHop: { exit: 0, method: "in-process-self-update", legacyCompatibilityChunksPresent: retainedLegacyCompatibilityChunks.length > 0, retainedLegacyCompatibilityChunks, removedCompatibilityChunks: secondHopFixture.removedCompatibilityChunks ?? [], serviceIntent: "active", residueCount: 0, build: read("positive-second-build-info.json"), beforePid: candidatePid, afterPid: futurePid },
      admission: process.env.OPENCLAW_UPDATE_FIRST_HOP_ADMISSION_PROTOCOL === "1" ? {
        supportedTarget: read("positive-second-admission.json"),
        unsupportedTarget: read("positive-unsupported-admission-admission.json"),
      } : { status: "not-supported-by-candidate" },
    });
  }
  if (scenario !== "source" && process.env.OPENCLAW_UPDATE_FIRST_HOP_ADMISSION_PROTOCOL === "1") {
    summary.admission ??= {};
    summary.admission.missingLoadPath = {
      ...read("admission-missing-load-path-update-admission.json"),
      postDoctor: read("admission-missing-load-path/missing-load-path/post-doctor.json"),
      pendingLifecycleEntry: read("admission-missing-load-path-entry-probe.json"),
      sameHopPolicyOverrideDemonstrated: false,
    };
  }
  fs.writeFileSync(path.join(root, "summary.json"), `${JSON.stringify(summary, null, 2)}\n`);
' "$ARTIFACT_DIR" "$SCENARIO"

echo "Packaged updater first-hop compatibility E2E passed."
