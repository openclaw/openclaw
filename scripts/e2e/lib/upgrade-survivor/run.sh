#!/usr/bin/env bash
# Bash 5.3+ can deadlock writing heredoc pipes on macOS before the reader starts.
if [[ ${OSTYPE:-} == darwin* && $BASH != /bin/bash ]] && ((BASH_VERSINFO[0] > 5 || (BASH_VERSINFO[0] == 5 && BASH_VERSINFO[1] >= 3))); then
  exec /bin/bash "$0" "$@"
fi
set -Eeuo pipefail
# Phase markers and signal diagnostics must not corrupt redirected command artifacts.
exec 3>&1

source scripts/lib/openclaw-e2e-instance.sh
source scripts/e2e/lib/prepublish-plugin-registry.sh
source scripts/e2e/lib/upgrade-survivor/plugin-dependency-fixtures.sh
source scripts/e2e/lib/upgrade-survivor/backup-rollback.sh
source scripts/e2e/lib/upgrade-survivor/legacy-operator-plugin-policy.sh
source scripts/e2e/lib/upgrade-survivor/native-plugin-ui.sh
source scripts/e2e/lib/upgrade-survivor/missing-load-path.sh
source scripts/e2e/lib/upgrade-survivor/paths.sh

SCENARIO="${OPENCLAW_UPGRADE_SURVIVOR_SCENARIO:-base}"
BASELINE_MANAGER=npm
if [ "$SCENARIO" = "pnpm-first-hop" ]; then
  BASELINE_MANAGER=pnpm
  SCENARIO=base
  export OPENCLAW_UPGRADE_SURVIVOR_SCENARIO=base
fi
resident_install=0
WORKER_CELL=0
if [ "$SCENARIO" = "projects-doctor" ] || [ "$SCENARIO" = "projects-startup-migration" ] || [ "$SCENARIO" = "cron-owner-doctor" ] || [ "$SCENARIO" = "cron-requester-admission" ]; then
  WORKER_CELL=1
fi

export npm_config_loglevel=error
export npm_config_fund=false
export npm_config_audit=false
export CI=true
export OPENCLAW_NO_ONBOARD=1
export OPENCLAW_NO_PROMPT=1
export OPENCLAW_SKIP_PROVIDERS=1
export OPENCLAW_SKIP_CHANNELS=1
export OPENCLAW_DISABLE_BONJOUR=1
LIVE_MODEL_ROWS="$(node scripts/e2e/lib/upgrade-survivor/live-models.mjs rows)"
LIVE_ENABLED=0
[ -z "$LIVE_MODEL_ROWS" ] || LIVE_ENABLED=1
LIVE_OPENAI_API_KEY="${OPENAI_API_KEY:-}"
LIVE_ANTHROPIC_API_KEY="${ANTHROPIC_API_KEY:-}"
LIVE_GEMINI_API_KEY="${GEMINI_API_KEY:-}"
resolve_upgrade_survivor_paths
mkdir -p "$ARTIFACT_ROOT"
export OPENCLAW_UPGRADE_SURVIVOR_ARCHIVE_PROOF_ROOT="$ARTIFACT_ROOT/session-archives"
LIVE_MODELS_JSON="$ARTIFACT_ROOT/live-models.json"
node scripts/e2e/lib/upgrade-survivor/live-models.mjs init "$LIVE_MODELS_JSON"
export GATEWAY_AUTH_TOKEN_REF="upgrade-survivor-token"
if [ "$SCENARIO" = "mobile-pairing-reconnect" ]; then
  export GATEWAY_AUTH_PASSWORD_REF="$(
    node -e 'process.stdout.write(require("node:crypto").randomBytes(32).toString("hex"))'
  )"
fi
if [ "$SCENARIO" = "watchos-direct-node" ] || [ "$SCENARIO" = "mobile-pairing-reconnect" ] || [ "$SCENARIO" = "dreaming-cron-doctor" ] || [ "$WORKER_CELL" = "1" ]; then
  unset OPENAI_API_KEY ANTHROPIC_API_KEY GEMINI_API_KEY DISCORD_BOT_TOKEN TELEGRAM_BOT_TOKEN
else
  export OPENAI_API_KEY="sk-openclaw-upgrade-survivor"
  export ANTHROPIC_API_KEY="sk-ant-openclaw-upgrade-survivor"
  export GEMINI_API_KEY="upgrade-survivor-gemini-key"
  export DISCORD_BOT_TOKEN="upgrade-survivor-discord-token"
  export TELEGRAM_BOT_TOKEN="123456:upgrade-survivor-telegram-token"
fi
if [ "$SCENARIO" = "legacy-operator-state" ]; then
  # The local mock needs a key without enabling public provider discovery.
  unset OPENAI_API_KEY ANTHROPIC_API_KEY GEMINI_API_KEY
  export OPENCLAW_UPGRADE_SURVIVOR_API_KEY="sk-openclaw-upgrade-survivor"
fi
if [ "$SCENARIO" = "feishu-channel" ]; then
  export FEISHU_APP_SECRET="upgrade-survivor-feishu-secret"
fi
if [ "$SCENARIO" = "configured-plugin-installs" ] || [ "$SCENARIO" = "sqlite-volume" ]; then
  export MATRIX_ACCESS_TOKEN="upgrade-survivor-matrix-token"
  export BRAVE_API_KEY="BSA_upgrade_survivor_brave_key"
fi

STATE_HOME_ROOT="${OPENCLAW_UPGRADE_SURVIVOR_STATE_HOME_ROOT:-$RUNTIME_ROOT/state-home}"
mkdir -p "$RUNTIME_ROOT"
chmod 700 "$RUNTIME_ROOT"
export TMPDIR="${OPENCLAW_UPGRADE_SURVIVOR_TMPDIR:-$RUNTIME_ROOT/tmp}"
export OPENCLAW_TEST_STATE_TMPDIR="${OPENCLAW_UPGRADE_SURVIVOR_TEST_STATE_TMPDIR:-$RUNTIME_ROOT/state-tmp}"
mkdir -p "$TMPDIR" "$OPENCLAW_TEST_STATE_TMPDIR"
if [ "$WORKER_CELL" = "1" ] || [ "$SCENARIO" = "dreaming-cron-doctor" ]; then
  export XDG_CACHE_HOME="$RUNTIME_ROOT/xdg-cache"
  export OPENCLAW_SKIP_CRON=1
  export OPENCLAW_SKIP_STARTUP_MODEL_PREWARM=1
  mkdir -p "$XDG_CACHE_HOME"
fi
export npm_config_cache="${OPENCLAW_UPGRADE_SURVIVOR_NPM_CACHE:-$OPENCLAW_UPGRADE_SURVIVOR_RUNTIME_ROOT/npm-cache}"
export NPM_CONFIG_CACHE="$npm_config_cache"
export npm_config_tmp="$TMPDIR"
mkdir -p "$npm_config_prefix" "$npm_config_cache"
chmod 700 "$npm_config_cache" || true
export PATH="$BASELINE_BIN_DIR:$PATH"

PHASE_LOG="$ARTIFACT_ROOT/phases.jsonl"
BASELINE_RAW="${OPENCLAW_UPGRADE_SURVIVOR_BASELINE:?missing OPENCLAW_UPGRADE_SURVIVOR_BASELINE}"
CANDIDATE_KIND="${OPENCLAW_UPGRADE_SURVIVOR_CANDIDATE_KIND:-tarball}"
CANDIDATE_SPEC="${OPENCLAW_UPGRADE_SURVIVOR_CANDIDATE_SPEC:-${OPENCLAW_CURRENT_PACKAGE_TGZ:-}}"
UPDATE_RESTART_MODE="${OPENCLAW_UPGRADE_SURVIVOR_UPDATE_RESTART_MODE:-manual}"
OPENCLAW_UPGRADE_SURVIVOR_UPDATE_CHANNEL="stable"
if [ "$SCENARIO" = "prerelease-plugin-registry" ] ||
  { [ "$UPDATE_RESTART_MODE" = "auto-auth" ] &&
    [ -n "${OPENCLAW_PREPUBLISH_PLUGIN_REGISTRY_DIR:-}" ] &&
    [[ "${OPENCLAW_PREPUBLISH_PLUGIN_REGISTRY_CANDIDATE_VERSION:-}" =~ -beta\.[1-9][0-9]*$ ]]; }; then
  OPENCLAW_UPGRADE_SURVIVOR_UPDATE_CHANNEL="beta"
fi
export OPENCLAW_UPGRADE_SURVIVOR_UPDATE_CHANNEL
ROOT_MANAGED_VPS="${OPENCLAW_UPGRADE_SURVIVOR_ROOT_MANAGED_VPS:-0}"
COMMAND_TIMEOUT="${OPENCLAW_UPGRADE_SURVIVOR_COMMAND_TIMEOUT:-900s}"
CURRENT_PHASE="setup"
FAILURE_PHASE=""
FAILURE_MESSAGE=""
FAILURE_SIGNAL=""
gateway_pid=""
plugin_registry_pid=""
formerly_bundled_doctor_pid=""
candidate_selector_registry=0
missing_plugin_registry_pid=""
clawhub_fixture_pid=""
mock_openai_pid=""
native_assignment_pid=""
native_assignment_tarball=""
native_assignment_enabled=0
restart_mock_pid=""
restart_registry_pid=""
restart_runtime_evidence=""
restart_fixture_package=""
restart_inference=""
survival_assert_stage="survival"
baseline_spec=""
baseline_version=""
baseline_plugin_version=""
baseline_plugin_tarball=""
published_plugin_registry_args=()
baseline_companion_availability=""
baseline_version_expected="0"
candidate_version=""
candidate_contract=""
candidate_tarball=""
serving_candidate_identity=""
restart_fixture_version=""
restart_plugin_fixture_dir=""
installed_version=""
candidate_install_mode="updater"
HISTORICAL_MOBILE_PAIRING_CANDIDATE_SHA="ea806575e6450e4d1efdfc72c19f04be982a1b9b"
start_seconds=""
status_seconds=""
healthz_seconds=""
readyz_seconds=""
update_restart_seconds=""
update_restart_source=""
update_repair_required="0"
initial_update_observation_root=""
last_update_observation_root=""
workshop_doctor_observation_root=""
idempotence_seconds=""
idempotence_budget_seconds=""
run_completed="0"
update_exit_code=""

POST_UPDATE_VALIDATE_JSON="$ARTIFACT_ROOT/post-update-validate.json"
POST_UPDATE_VALIDATE_ERR="$ARTIFACT_ROOT/post-update-validate.err"
DOCTOR_LOG="$ARTIFACT_ROOT/doctor.log"
REPAIR_JSON="$ARTIFACT_ROOT/repair.json"
BASELINE_DOCTOR_LOG="$ARTIFACT_ROOT/baseline-doctor.log"
GATEWAY_LOG="$ARTIFACT_ROOT/gateway.log"
HEALTHZ_JSON="$ARTIFACT_ROOT/healthz.json"
READYZ_JSON="$ARTIFACT_ROOT/readyz.json"
STATUS_JSON="$ARTIFACT_ROOT/status.json"
STATUS_ERR="$ARTIFACT_ROOT/status.err"
BASELINE_CONFIG_VALIDATE_LOG="$ARTIFACT_ROOT/baseline-config-validate.log"
BASELINE_SERVICE_INSTALL_JSON="$ARTIFACT_ROOT/baseline-service-install.json"
BASELINE_SERVICE_INSTALL_ERR="$ARTIFACT_ROOT/baseline-service-install.err"
SYSTEMCTL_SHIM_LOG="$ARTIFACT_ROOT/systemctl-shim.log"
SYSTEMCTL_SHIM_PID_FILE="$ARTIFACT_ROOT/systemctl-shim.pid"
SYSTEMCTL_SHIM_DAEMON_LOG="$ARTIFACT_ROOT/systemctl-shim-gateway.log"
CONFIG_COVERAGE_JSON="$ARTIFACT_ROOT/config-recipe.json"
WATCH_RUNTIME_ROOT="$RUNTIME_ROOT/watchos-direct-node"
WATCH_STATE_JSON="$WATCH_RUNTIME_ROOT/state.json"
WATCH_SETUP_JSON="$WATCH_RUNTIME_ROOT/setup.json"
WATCH_NODES_JSON="$WATCH_RUNTIME_ROOT/nodes.json"
WATCH_DEVICES_JSON="$WATCH_RUNTIME_ROOT/devices.json"
WATCH_BASELINE_CONNECT_JSON="$ARTIFACT_ROOT/watchos-baseline-connect.json"
WATCH_BASELINE_STATE_JSON="$ARTIFACT_ROOT/watchos-baseline-state.json"
WATCH_CANDIDATE_CONNECT_JSON="$ARTIFACT_ROOT/watchos-candidate-connect.json"
WATCH_CANDIDATE_STATE_JSON="$ARTIFACT_ROOT/watchos-candidate-state.json"
WATCH_RESTART_CONNECT_JSON="$ARTIFACT_ROOT/watchos-restart-connect.json"
WATCH_RESTART_STATE_JSON="$ARTIFACT_ROOT/watchos-restart-state.json"
WATCH_TLS_ROOT="$WATCH_RUNTIME_ROOT/tls"
WATCH_TLS_CA_KEY="$WATCH_TLS_ROOT/ca-key.pem"
WATCH_TLS_CA_CERT="$WATCH_TLS_ROOT/ca-cert.pem"
WATCH_TLS_SERVER_KEY="$WATCH_TLS_ROOT/server-key.pem"
WATCH_TLS_SERVER_CSR="$WATCH_TLS_ROOT/server.csr"
WATCH_TLS_SERVER_CERT="$WATCH_TLS_ROOT/server-cert.pem"
WATCH_TLS_SERVER_EXT="$WATCH_TLS_ROOT/server.ext"
WATCH_GATEWAY_WS_URL="wss://localhost:18789"
WATCH_GATEWAY_HTTP_URL="https://localhost:18789"
MOBILE_PAIRING_ROOT="$RUNTIME_ROOT/mobile-pairing"
MOBILE_PAIRING_QR_JSON="$MOBILE_PAIRING_ROOT/qr.json"
MOBILE_PAIRING_QR_ERR="$MOBILE_PAIRING_ROOT/qr.err"
MOBILE_PAIRING_CREDENTIALS="$MOBILE_PAIRING_ROOT/credentials.json"
MOBILE_PAIRING_BASELINE_EVIDENCE="$ARTIFACT_ROOT/mobile-pairing-baseline.json"
MOBILE_PAIRING_CANDIDATE_FIRST_EVIDENCE="$ARTIFACT_ROOT/mobile-pairing-candidate-first.json"
MOBILE_PAIRING_CANDIDATE_RESTART_EVIDENCE="$ARTIFACT_ROOT/mobile-pairing-candidate-restart.json"
MOBILE_PAIRING_FINAL_EVIDENCE="$ARTIFACT_ROOT/mobile-pairing-final.json"
HISTORICAL_PACKAGE_REPLACEMENT_EVIDENCE="$ARTIFACT_ROOT/historical-package-replacement.json"
export OPENCLAW_UPGRADE_SURVIVOR_CONFIG_COVERAGE_JSON="$CONFIG_COVERAGE_JSON"
rm -f "$SUMMARY_JSON" "$CONFIG_COVERAGE_JSON" "$ARTIFACT_ROOT/backup-rollback.json" "$ARTIFACT_ROOT/baseline-companion.json"
: >"$PHASE_LOG"

normalize_baseline_spec() {
  node --input-type=module - "$1" <<'NODE'
import {
  assertSupportedUpgradeSurvivorBaselineSpec,
  normalizeUpgradeSurvivorBaselineSpec,
} from "./scripts/lib/upgrade-survivor-policy.mjs";
const spec = normalizeUpgradeSurvivorBaselineSpec(process.argv[2]);
if (!spec) throw new Error("OPENCLAW_UPGRADE_SURVIVOR_BASELINE cannot be empty");
assertSupportedUpgradeSurvivorBaselineSpec(spec);
process.stdout.write(spec);
NODE
}

normalize_baseline() {
  baseline_spec="$(normalize_baseline_spec "$BASELINE_RAW")" || return "$?"
  baseline_version="${baseline_spec#openclaw@}"
  case "$baseline_version" in
    latest | beta | alpha)
      baseline_version=""
      baseline_version_expected="0"
      ;;
    *)
      baseline_version_expected="1"
      ;;
  esac
}

validate_update_restart_mode() {
  case "$UPDATE_RESTART_MODE" in
    manual | auto-auth)
      ;;
    *)
      echo "OPENCLAW_UPGRADE_SURVIVOR_UPDATE_RESTART_MODE must be manual or auto-auth; got: $UPDATE_RESTART_MODE" >&2
      return 1
      ;;
  esac
  if [ "$SCENARIO" = "workshop-doctor-recovery" ] && {
    [ "$LIVE_ENABLED" != "0" ] || [ "$ROOT_MANAGED_VPS" != "0" ] ||
    [ "$UPDATE_RESTART_MODE" != "manual" ] || [ "$CANDIDATE_KIND" != "tarball" ];
  }; then
    echo "workshop-doctor-recovery requires a candidate tarball, manual restart, and no live provider or managed VPS" >&2
    return 1
  fi
}

json_event() {
  local phase="$1"
  local status="$2"
  PHASE_EVENT_PHASE="$phase" PHASE_EVENT_STATUS="$status" node <<'NODE' >>"$PHASE_LOG"
const event = {
  phase: process.env.PHASE_EVENT_PHASE,
  status: process.env.PHASE_EVENT_STATUS,
  at: new Date().toISOString(),
};
process.stdout.write(`${JSON.stringify(event)}\n`);
NODE
}

write_summary() {
  local status="$1"
  local message="${2:-}"
  mkdir -p "$(dirname "$SUMMARY_JSON")"
  SUMMARY_STATUS="$status" \
    SUMMARY_MESSAGE="$message" \
    SUMMARY_PHASE_LOG="$PHASE_LOG" \
    SUMMARY_JSON="$SUMMARY_JSON" \
    SUMMARY_BASELINE_SPEC="$baseline_spec" \
    SUMMARY_BASELINE_VERSION="$baseline_version" \
    SUMMARY_CANDIDATE_VERSION="$candidate_version" \
    SUMMARY_INSTALLED_VERSION="$installed_version" \
    SUMMARY_CANDIDATE_INSTALL_MODE="$candidate_install_mode" \
    SUMMARY_SCENARIO="$SCENARIO" \
    SUMMARY_MISSING_LOAD_PATH_APPLICABILITY="${missing_load_path_applicability:-}" \
    SUMMARY_UPDATE_RESTART_MODE="$UPDATE_RESTART_MODE" \
    SUMMARY_UPDATE_OUTCOME="${update_outcome:-unknown}" \
    SUMMARY_UPDATE_REPAIR_REQUIRED="$update_repair_required" \
    SUMMARY_UPDATE_RESTART_SOURCE="$update_restart_source" \
    SUMMARY_INITIAL_UPDATE_OBSERVATION_ROOT="$initial_update_observation_root" \
    SUMMARY_START_SECONDS="$start_seconds" \
    SUMMARY_UPDATE_RESTART_SECONDS="$update_restart_seconds" \
    SUMMARY_IDEMPOTENCE_SECONDS="$idempotence_seconds" \
    SUMMARY_IDEMPOTENCE_BUDGET_SECONDS="$idempotence_budget_seconds" \
    SUMMARY_HEALTHZ_SECONDS="$healthz_seconds" \
    SUMMARY_READYZ_SECONDS="$readyz_seconds" \
    SUMMARY_STATUS_SECONDS="$status_seconds" \
    SUMMARY_FAILURE_PHASE="$FAILURE_PHASE" \
    SUMMARY_CONFIG_COVERAGE="$CONFIG_COVERAGE_JSON" \
    SUMMARY_LIVE_MODELS="$LIVE_MODELS_JSON" \
    SUMMARY_WATCH_BASELINE_CONNECT="$WATCH_BASELINE_CONNECT_JSON" \
    SUMMARY_WATCH_BASELINE_STATE="$WATCH_BASELINE_STATE_JSON" \
    SUMMARY_WATCH_CANDIDATE_CONNECT="$WATCH_CANDIDATE_CONNECT_JSON" \
    SUMMARY_WATCH_CANDIDATE_STATE="$WATCH_CANDIDATE_STATE_JSON" \
    SUMMARY_WATCH_RESTART_CONNECT="$WATCH_RESTART_CONNECT_JSON" \
    SUMMARY_WATCH_RESTART_STATE="$WATCH_RESTART_STATE_JSON" \
    SUMMARY_HISTORICAL_PACKAGE_REPLACEMENT="$HISTORICAL_PACKAGE_REPLACEMENT_EVIDENCE" \
    SUMMARY_RESTART_RUNTIME_FIXTURE="$restart_runtime_evidence" \
    SUMMARY_RESTART_INFERENCE="$restart_inference" \
    SUMMARY_BACKUP_ROLLBACK="$ARTIFACT_ROOT/backup-rollback.json" \
    node --input-type=module <<'NODE'
import fs from "node:fs";
import path from "node:path";
import { readPostCoreSnapshot } from "./scripts/e2e/lib/upgrade-survivor/diagnostics.mjs";
const phaseLog = process.env.SUMMARY_PHASE_LOG;
const phases = fs.existsSync(phaseLog)
  ? fs.readFileSync(phaseLog, "utf8").trim().split("\n").filter(Boolean).map((line) => JSON.parse(line))
  : [];
const numberOrNull = (value) => {
  if (!value) return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
};
const readJsonOrNull = (file) => {
  if (!file || !fs.existsSync(file)) return null;
  return JSON.parse(fs.readFileSync(file, "utf8"));
};
const readArtifact = (name, scenario) =>
  scenario && process.env.SUMMARY_SCENARIO !== scenario
    ? undefined
    : readJsonOrNull(path.join(path.dirname(process.env.SUMMARY_JSON), name));
let firstHopPostCore = { availability: "unavailable" };
if (process.env.SUMMARY_INITIAL_UPDATE_OBSERVATION_ROOT) {
  try {
    const snapshot = readPostCoreSnapshot(process.env.SUMMARY_INITIAL_UPDATE_OBSERVATION_ROOT);
    if (snapshot !== null) firstHopPostCore = { availability: "captured", ...snapshot };
  } catch {
    // Missing initial evidence must not be replaced by a later recovery invocation.
  }
}
const summary = {
  status: process.env.SUMMARY_STATUS,
  baseline: {
    spec: process.env.SUMMARY_BASELINE_SPEC || null,
    version: process.env.SUMMARY_BASELINE_VERSION || null,
  },
  scenario: process.env.SUMMARY_SCENARIO || "base",
  missingLoadPath: process.env.SUMMARY_MISSING_LOAD_PATH_APPLICABILITY
    ? {
        applicability: process.env.SUMMARY_MISSING_LOAD_PATH_APPLICABILITY,
        reason: process.env.SUMMARY_MISSING_LOAD_PATH_APPLICABILITY === "unsupported-driver"
          ? "published-cli-rejects-invalid-config-before-staging" : null,
      }
    : null,
  candidate: {
    kind: process.env.OPENCLAW_UPGRADE_SURVIVOR_CANDIDATE_KIND || null,
    spec: process.env.OPENCLAW_UPGRADE_SURVIVOR_CANDIDATE_SPEC || process.env.OPENCLAW_CURRENT_PACKAGE_TGZ || null,
    version: process.env.SUMMARY_CANDIDATE_VERSION || null,
  },
  installedVersion: process.env.SUMMARY_INSTALLED_VERSION || null,
  candidateInstallMode: process.env.SUMMARY_CANDIDATE_INSTALL_MODE || "updater",
  updateRestartMode: process.env.SUMMARY_UPDATE_RESTART_MODE || "manual",
  updateOutcome: process.env.SUMMARY_UPDATE_OUTCOME || "unknown",
  baselineCompanion: readArtifact("baseline-companion.json"),
  updateRecovery: process.env.SUMMARY_UPDATE_REPAIR_REQUIRED === "1" ? "capability-consent" : null,
  updateRestartSource: process.env.SUMMARY_UPDATE_RESTART_SOURCE || null,
  firstHopPostCore,
  workshopDoctorRecovery: readArtifact("workshop-doctor-recovery.json", "workshop-doctor-recovery"),
  restartRuntimeFixture: readJsonOrNull(process.env.SUMMARY_RESTART_RUNTIME_FIXTURE),
  restartInference: process.env.SUMMARY_RESTART_INFERENCE || null,
  backupRollback: process.env.SUMMARY_SCENARIO === "legacy-operator-state"
    ? readJsonOrNull(process.env.SUMMARY_BACKUP_ROLLBACK)
    : undefined,
  backupSchedule: readArtifact("backup-schedule.json", "backup-schedule"),
  packageActivationRecovery: readJsonOrNull(path.join(path.dirname(process.env.SUMMARY_JSON), "package-activation-recovery.json")),
  nativeAssignmentEligibility: readArtifact("native-assignment-eligibility.json"),
  nativeAssignments: readArtifact("native-assignment-proof.json", "legacy-operator-state"),
  deferredSchemaDoctor: readArtifact("deferred-schema-doctor.json", "legacy-operator-state"),
  pluginPolicy: readArtifact("webhooks-only-policy/result.json", "legacy-operator-state"),
  nativePluginUi: readArtifact("native-ui-candidate-proof.json", "legacy-operator-state"),
  nativePluginUiOptOut: readArtifact("native-ui-opt-out/native-ui-candidate-proof.json", "legacy-operator-state"),
  timings: {
    startupSeconds: numberOrNull(process.env.SUMMARY_START_SECONDS),
    updateRestartSeconds: numberOrNull(process.env.SUMMARY_UPDATE_RESTART_SECONDS),
    idempotenceSeconds: numberOrNull(process.env.SUMMARY_IDEMPOTENCE_SECONDS),
    idempotenceBudgetSeconds: numberOrNull(process.env.SUMMARY_IDEMPOTENCE_BUDGET_SECONDS),
    healthzSeconds: numberOrNull(process.env.SUMMARY_HEALTHZ_SECONDS),
    readyzSeconds: numberOrNull(process.env.SUMMARY_READYZ_SECONDS),
    statusSeconds: numberOrNull(process.env.SUMMARY_STATUS_SECONDS),
  },
  config: readJsonOrNull(process.env.SUMMARY_CONFIG_COVERAGE),
  liveModels: readJsonOrNull(process.env.SUMMARY_LIVE_MODELS),
  recovery: readArtifact("recovery-evidence.json", "recovery-cleanup"),
  watchosDirectNode: process.env.SUMMARY_SCENARIO === "watchos-direct-node"
    ? {
        contract: {
          signature: "v3",
          clientId: "openclaw-watchos",
          clientMode: "node",
          protocolRange: [4, 4],
          stableInstanceId: "watchos-upgrade-survivor",
          bootstrapAuthField: "bootstrapToken",
          reconnectAuthField: "deviceToken",
        },
        baseline: {
          connect: readJsonOrNull(process.env.SUMMARY_WATCH_BASELINE_CONNECT),
          state: readJsonOrNull(process.env.SUMMARY_WATCH_BASELINE_STATE),
        },
        candidate: {
          connect: readJsonOrNull(process.env.SUMMARY_WATCH_CANDIDATE_CONNECT),
          state: readJsonOrNull(process.env.SUMMARY_WATCH_CANDIDATE_STATE),
        },
        restart: {
          connect: readJsonOrNull(process.env.SUMMARY_WATCH_RESTART_CONNECT),
          state: readJsonOrNull(process.env.SUMMARY_WATCH_RESTART_STATE),
        },
      }
    : undefined,
  historicalPackageReplacement:
    process.env.SUMMARY_CANDIDATE_INSTALL_MODE === "historical-package-replacement"
      ? readJsonOrNull(process.env.SUMMARY_HISTORICAL_PACKAGE_REPLACEMENT)
      : undefined,
  failure: process.env.SUMMARY_STATUS === "passed"
    ? null
    : {
        phase: process.env.SUMMARY_FAILURE_PHASE || null,
        message: process.env.SUMMARY_MESSAGE || null,
      },
  phases,
};
fs.writeFileSync(process.env.SUMMARY_JSON, `${JSON.stringify(summary, null, 2)}\n`);
NODE
}

stop_gateway() {
  if [ -s "$SYSTEMCTL_SHIM_PID_FILE" ]; then
    systemctl --user stop openclaw-gateway.service >/dev/null 2>&1 || true
  fi
  openclaw_e2e_terminate_gateways "${gateway_pid:-}"
  gateway_pid=""
  if [ -s "$SYSTEMCTL_SHIM_PID_FILE" ]; then
    local shim_pid
    shim_pid="$(cat "$SYSTEMCTL_SHIM_PID_FILE" 2>/dev/null || true)"
    if [[ "$shim_pid" =~ ^[0-9]+$ ]] && [ "$shim_pid" -gt 1 ]; then
      openclaw_e2e_terminate_gateways "$shim_pid"
    fi
  fi
  rm -f "$SYSTEMCTL_SHIM_PID_FILE"
}

watchos_gateway_call() {
  local method="$1"
  local params="$2"
  local output="$3"
  openclaw_e2e_maybe_timeout "$COMMAND_TIMEOUT" openclaw gateway call "$method" \
    --url "$WATCH_GATEWAY_WS_URL" \
    --token "$GATEWAY_AUTH_TOKEN_REF" \
    --params "$params" \
    --timeout 20000 \
    --json >"$output"
  chmod 600 "$output"
}

watchos_assert_gateway_state() {
  local label="$1"
  local output="$2"
  watchos_gateway_call node.list '{}' "$WATCH_NODES_JSON"
  watchos_gateway_call device.pair.list '{}' "$WATCH_DEVICES_JSON"
  node scripts/e2e/lib/upgrade-survivor/watchos-direct-node.mjs assert-state \
    --state "$WATCH_STATE_JSON" \
    --nodes "$WATCH_NODES_JSON" \
    --devices "$WATCH_DEVICES_JSON" \
    --out "$output" \
    --label "$label"
}

watchos_connect() {
  local mode="$1"
  local credential="$2"
  local output="$3"
  local label="$4"
  local args=(
    scripts/e2e/lib/upgrade-survivor/watchos-direct-node.mjs
    connect
    --mode "$mode"
    --state "$WATCH_STATE_JSON"
    --out "$output"
    --label "$label"
  )
  if [ "$mode" = "bootstrap" ]; then
    args+=(--credential "$credential")
  fi
  openclaw_e2e_maybe_timeout "$COMMAND_TIMEOUT" \
    node "${args[@]}"
}

watchos_pair_baseline() {
  mkdir -p "$WATCH_RUNTIME_ROOT"
  chmod 700 "$WATCH_RUNTIME_ROOT"
  start_gateway
  watchos_gateway_call device.pair.setupCode \
    '{"includeQr":false,"bootstrapProfile":"node","publicUrl":"wss://localhost:18789"}' \
    "$WATCH_SETUP_JSON"
  watchos_connect bootstrap "$WATCH_SETUP_JSON" "$WATCH_BASELINE_CONNECT_JSON" baseline
  watchos_assert_gateway_state baseline "$WATCH_BASELINE_STATE_JSON"
  stop_gateway
}

watchos_reconnect_candidate() {
  watchos_connect device "$WATCH_STATE_JSON" "$WATCH_CANDIDATE_CONNECT_JSON" candidate
  watchos_assert_gateway_state candidate "$WATCH_CANDIDATE_STATE_JSON"
}

watchos_reconnect_restarted_candidate() {
  watchos_connect device "$WATCH_STATE_JSON" "$WATCH_RESTART_CONNECT_JSON" restart
  watchos_assert_gateway_state restart "$WATCH_RESTART_STATE_JSON"
}

cleanup() {
  if [ -n "$formerly_bundled_doctor_pid" ]; then
    # Signal the responsive managed owner, then join before removing its dependencies.
    kill -TERM "$formerly_bundled_doctor_pid" 2>/dev/null || true
    wait "$formerly_bundled_doctor_pid" || true
    formerly_bundled_doctor_pid=""
  fi
  stop_gateway
  openclaw_e2e_stop_process "${plugin_registry_pid:-}"
  openclaw_e2e_stop_process "${missing_plugin_registry_pid:-}"
  openclaw_e2e_stop_process "${clawhub_fixture_pid:-}"
  openclaw_e2e_stop_process "${mock_openai_pid:-}"
  openclaw_e2e_stop_process "${native_assignment_pid:-}"
  openclaw_e2e_stop_process "${restart_mock_pid:-}"
  openclaw_e2e_stop_process "${cron_requester_pid:-}"
  openclaw_e2e_stop_process "${restart_registry_pid:-}"
}

on_error() {
  local status="$1"
  FAILURE_PHASE="${CURRENT_PHASE:-unknown}"
  FAILURE_MESSAGE="phase ${FAILURE_PHASE} failed with status ${status}"
  json_event "$FAILURE_PHASE" failed || true
  return "$status"
}

on_signal() {
  local signal="$1"
  local status="$2"
  trap - HUP INT TERM
  FAILURE_PHASE="${CURRENT_PHASE:-unknown}"
  FAILURE_MESSAGE="phase ${FAILURE_PHASE} interrupted by ${signal}"
  FAILURE_SIGNAL="$signal"
  exit "$status"
}

on_exit() {
  local status="$1"
  trap - ERR EXIT HUP INT TERM
  set +e
  if [ "$status" -eq 0 ] && [ "$run_completed" != "1" ]; then
    status=1
    FAILURE_MESSAGE="upgrade survivor exited before all phases completed"
  fi
  if [ "$SCENARIO" = "custom-plugin-siblings" ] &&
    ! node scripts/e2e/lib/upgrade-survivor/custom-plugin-siblings.mjs cleanup-refusal; then
    if [ "$status" -eq 0 ]; then
      status=1
      FAILURE_PHASE="sibling-refusal-cleanup"
      FAILURE_MESSAGE="sibling refusal cleanup incomplete; inspect retained process identities"
    fi
  fi
  # Capture before stop/cleanup can replace the first failing service evidence.
  if [ "$status" -ne 0 ]; then
    node scripts/e2e/lib/upgrade-survivor/diagnostics.mjs capture \
      "$ARTIFACT_ROOT" "${FAILURE_PHASE:-${CURRENT_PHASE:-unknown}}" "$status" "$FAILURE_SIGNAL" "$last_update_observation_root" ||
      echo "Upgrade survivor diagnostics missing; preserving original phase failure." >&3
  fi
  cleanup
  if [ "$status" -eq 0 ] && [ "$run_completed" = "1" ]; then
    write_summary passed ""
  else
    [ -n "$FAILURE_PHASE" ] || FAILURE_PHASE="${CURRENT_PHASE:-unknown}"
    [ -n "$FAILURE_MESSAGE" ] || FAILURE_MESSAGE="upgrade survivor failed with status $status"
    write_summary failed "$FAILURE_MESSAGE"
  fi
  echo "Upgrade survivor summary: $SUMMARY_JSON" >&3
  exit "$status"
}

trap 'on_error $?' ERR
trap 'on_exit $?' EXIT
trap 'on_signal SIGHUP 129' HUP
trap 'on_signal SIGINT 130' INT
trap 'on_signal SIGTERM 143' TERM

phase() {
  local name="$1" phase_status previous_phase="$CURRENT_PHASE" phase_started="$SECONDS"
  shift
  CURRENT_PHASE="$name"
  echo "==> upgrade-survivor:$name" >&3
  json_event "$name" started
  "$@"
  phase_status=$?
  [ "$phase_status" -eq 0 ] || return "$phase_status"
  # Timed-out containers lose phases.jsonl; the streamed log keeps the budget breakdown.
  echo "==> upgrade-survivor:$name passed $((SECONDS - phase_started))s (total ${SECONDS}s)" >&3
  json_event "$name" passed
  CURRENT_PHASE="$previous_phase"
}

companion_survivor_scenario() {
  [ "$SCENARIO" = "watchos-direct-node" ] || [ "$SCENARIO" = "mobile-pairing-reconnect" ]
}

run_plugin_fixture_phase() {
  companion_survivor_scenario && return 0
  [ "$SCENARIO" = "legacy-operator-state" ] && return 0
  phase "$@"
}

package_root() {
  if [ "${resident_install:-0}" = 1 ]; then
    realpath "$OPENCLAW_STATE_DIR/git-install/openclaw"
    return "$?"
  fi
  if [ "${BASELINE_MANAGER:-npm}" = pnpm ]; then
    corepack pnpm list --global --json | node -pe 'JSON.parse(require("node:fs").readFileSync(0, "utf8"))[0].dependencies.openclaw.path'
  else
    printf '%s\n' "$BASELINE_PACKAGE_ROOT"
  fi
}

legacy_runtime_deps_symlink_plugin() {
  local plugin="${OPENCLAW_UPGRADE_SURVIVOR_LEGACY_RUNTIME_DEPS_SYMLINK:-}"
  if [ -z "$plugin" ]; then
    return 1
  fi
  case "$plugin" in
    *[!A-Za-z0-9._-]*)
      echo "OPENCLAW_UPGRADE_SURVIVOR_LEGACY_RUNTIME_DEPS_SYMLINK must be a plugin id, got: $plugin" >&2
      return 2
      ;;
  esac
  printf '%s\n' "$plugin"
}

legacy_runtime_deps_symlink_target() {
  local plugin="$1"
  printf '%s/@openclaw-upgrade-survivor/%s-runtime-dep\n' "$(dirname "$(package_root)")" "$plugin"
}

legacy_runtime_deps_symlink_source() {
  local plugin="$1"
  printf '%s/.local/bundled-plugin-runtime-deps/%s-upgrade-survivor/node_modules\n' \
    "$(package_root)" \
    "$plugin"
}

configured_plugin_installs_enabled() {
  [ "$SCENARIO" = "configured-plugin-installs" ] || [ "$SCENARIO" = "sqlite-volume" ]
}

seed_source_only_plugin_shadow() {
  [ "$SCENARIO" = "stale-source-plugin-shadow" ] || return 0

  local shadow_root="$OPENCLAW_STATE_DIR/extensions/opik-openclaw"
  mkdir -p "$shadow_root/src"
  cat >"$shadow_root/package.json" <<'JSON'
{
  "name": "@opik/opik-openclaw",
  "version": "0.0.0-upgrade-survivor",
  "openclaw": {
    "extensions": ["./src/index.ts"]
  }
}
JSON
  cat >"$shadow_root/openclaw.plugin.json" <<'JSON'
{
  "id": "opik-openclaw",
  "activation": {
    "onStartup": false
  },
  "configSchema": {
    "type": "object",
    "additionalProperties": false,
    "properties": {}
  }
}
JSON
  cat >"$shadow_root/src/index.ts" <<'TS'
export default {
  id: "opik-openclaw",
  name: "Source-only Opik shadow",
  register() {},
};
TS
  echo "Seeded source-only plugin shadow: $shadow_root"
}

wait_for_fixture_port() {
  local pid="$1" port_file="$2" log_file="$3" label="$4"
  for _ in $(seq 1 100); do
    [ -s "$port_file" ] && return 0
    openclaw_e2e_process_alive "$pid" || break
    sleep 0.1
  done
  openclaw_e2e_print_log "$log_file" >&2
  echo "Timed out waiting for upgrade survivor $label." >&2
  return 1
}

configure_clawhub_fixture() {
  unset OPENCLAW_CLAWHUB_URL CLAWHUB_URL
  [ -z "${OPENCLAW_PREPUBLISH_PLUGIN_REGISTRY_DIR:-}" ] && return 0
  local stage="${1:-candidate}" manifest="$OPENCLAW_PREPUBLISH_PLUGIN_REGISTRY_DIR/prepublish-plugin-registry.json"
  local fixture_root="$ARTIFACT_ROOT/clawhub-fixture" port_file log_file port=0
  port_file="$fixture_root/port"
  log_file="$fixture_root/$stage-server.log"
  if [ -n "$clawhub_fixture_pid" ]; then
    # Recorded ClawHub sources retain this URL across the baseline/candidate handoff.
    port="$(cat "$port_file")"
    node --input-type=module - "http://127.0.0.1:$port" "$fixture_root/requests-baseline.json" <<'NODE'
import fs from "node:fs";
const response = await fetch(new URL("/__fixture__/requests", process.argv[2]));
if (!response.ok) throw new Error(`ClawHub fixture ledger HTTP ${response.status}`);
fs.writeFileSync(process.argv[3], `${JSON.stringify(await response.json(), null, 2)}\n`);
NODE
    openclaw_e2e_stop_process "$clawhub_fixture_pid"
  fi
  if [ "$stage" = "baseline" ]; then
    [ -n "$baseline_plugin_tarball" ] || return 0
    manifest="$(dirname "$baseline_plugin_tarball")/clawhub-baseline.json"
    node --input-type=module - "$baseline_plugin_tarball" "$baseline_plugin_version" "$manifest" <<'NODE'
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
const [archive, version, manifest] = process.argv.slice(2);
fs.writeFileSync(manifest, `${JSON.stringify({ packages: [{
  name: "@openclaw/discord", version, tarball: path.basename(archive),
  sha256: createHash("sha256").update(fs.readFileSync(archive)).digest("hex"),
}] }, null, 2)}\n`);
NODE
  fi
  mkdir -p "$fixture_root" && rm -f "$port_file"
  node "${OPENCLAW_UPGRADE_SURVIVOR_CLAWHUB_FIXTURE_SERVER:-scripts/e2e/lib/clawhub-fixture-server.cjs}" \
    prepublish-artifacts "$port_file" \
    "$manifest" "$port" >"$log_file" 2>&1 &
  clawhub_fixture_pid="$!"
  wait_for_fixture_port "$clawhub_fixture_pid" "$port_file" "$log_file" "ClawHub fixture"
  export OPENCLAW_CLAWHUB_URL="http://127.0.0.1:$(cat "$port_file")"
}

assert_prepublish_fixture_idle() {
  [ -n "${OPENCLAW_PREPUBLISH_PLUGIN_REGISTRY_DIR:-}" ] || return 0
  node "${OPENCLAW_UPGRADE_SURVIVOR_CLAWHUB_FIXTURE_SERVER:-scripts/e2e/lib/clawhub-fixture-server.cjs}" \
    assert-no-requests "$OPENCLAW_CLAWHUB_URL"
}

prepublish_capability_consent_supported=""
assert_prepublish_plugin_install() {
  local allow_pending="${1:-0}" expected_version="${2:-$candidate_version}"
  local expected_archive_root="${3:-}" plugin_id="whatsapp" help consent
  local pending_args=("" "" "") published_companion_tarball=""
  if [ "$SCENARIO" = "legacy-operator-state" ]; then
    [ "$baseline_companion_availability" != "unavailable" ] || return 0
    plugin_id="discord"
  elif configured_plugin_installs_enabled; then
    plugin_id="matrix"
  fi
  if [ -z "$prepublish_capability_consent_supported" ]; then
    help="$(openclaw_e2e_maybe_timeout "$COMMAND_TIMEOUT" openclaw plugins install --help)" || return "$?"
    consent="$(printf '%s' "$help" | node scripts/e2e/lib/package-compat.mjs fixture-consent)" || return "$?"
    prepublish_capability_consent_supported=0
    [ -z "$consent" ] || prepublish_capability_consent_supported=1
  fi
  if [ "$allow_pending" = "1" ] && [ "$update_repair_required" = "1" ]; then
    pending_args=("$UPDATE_JSON" "$initial_update_observation_root" "$baseline_version")
  fi
  if [ -n "$expected_archive_root" ]; then
    published_companion_tarball="$expected_archive_root/$plugin_id.tgz"
  elif [ -n "$baseline_plugin_tarball" ] && [ "$baseline_plugin_version" = "$expected_version" ]; then
    published_companion_tarball="$baseline_plugin_tarball"
  fi
  local index
  for ((index = 0; index < ${#published_plugin_registry_args[@]}; index += 3)); do
    if [ "${published_plugin_registry_args[index]}" = "@openclaw/$plugin_id" ] &&
      [ "${published_plugin_registry_args[index + 1]}" = "$expected_version" ]; then
      published_companion_tarball="${published_plugin_registry_args[index + 2]}"
    fi
  done
  # Verify the selected archive, including a retained published companion. An empty
  # ClawHub ledger alone cannot prove that the npm primary installed successfully.
  node scripts/e2e/lib/upgrade-survivor/assertions.mjs \
    assert-npm-plugin-install "$plugin_id" "@openclaw/$plugin_id" "$expected_version" \
    "$prepublish_capability_consent_supported" "${pending_args[@]}" "$published_companion_tarball" \
    "$candidate_version" || return "$?"
  [ "$SCENARIO" = "legacy-operator-state" ] && return 0
  assert_prepublish_fixture_idle
}

configure_plugin_registry() {
  local stage="${1:-candidate}"
  local fixture_root="$ARTIFACT_ROOT/plugin-registry"
  local package_dir="$fixture_root/package"
  local tarball="$fixture_root/openclaw-brave-plugin-${candidate_version}.tgz"
  local registry_args=()
  local registry_dist_tags="${OPENCLAW_NPM_REGISTRY_DIST_TAGS-}"
  local baseline_plugin="discord"
  if [ "$SCENARIO" = "legacy-operator-state" ]; then
    if [ "$stage" = "baseline" ]; then
      mkdir -p "$fixture_root/baseline"
      # A moving selector preserves ordinary plugin updates; an exact spec is a pin.
      # Numeric core corrections retain the base release's plugin cohort, as
      # declared by release-version.ts and the shipped correction manifests.
      baseline_plugin_version="$(node --input-type=module - "$baseline_version" <<'NODE'
import { parseReleaseVersion } from "./scripts/lib/release-version.mjs";
const release = parseReleaseVersion(process.argv[2]);
if (!release) throw new Error("Invalid baseline release version");
process.stdout.write(release.correctionNumber === undefined ? release.version : release.baseVersion);
NODE
      )"
      local lookup_status=0
      openclaw_e2e_maybe_timeout "$COMMAND_TIMEOUT" npm view "@openclaw/$baseline_plugin@$baseline_plugin_version" version \
        --registry=https://registry.npmjs.org --json >"$fixture_root/baseline/availability.json" \
        2>"$fixture_root/baseline/availability.err" || lookup_status=$?
      baseline_companion_availability="$(node --input-type=module - \
        "$fixture_root/baseline/availability.json" "$lookup_status" "$baseline_plugin" \
        "$baseline_plugin_version" "$SCENARIO" "$ARTIFACT_ROOT/baseline-companion.json" <<'NODE'
import fs from "node:fs";
const [file, status, plugin, version, scenario, receipt] = process.argv.slice(2);
const result = JSON.parse(fs.readFileSync(file, "utf8"));
const unavailable = status !== "0" && result?.error?.code === "E404" && scenario === "legacy-operator-state";
if (!unavailable && (status !== "0" || result !== version)) {
  throw new Error(`Could not verify published companion @openclaw/${plugin}@${version} (npm exit ${status})`);
}
const availability = unavailable ? "unavailable" : "available";
fs.writeFileSync(receipt, `${JSON.stringify({
  package: `@openclaw/${plugin}`, version, availability,
  reason: unavailable ? "Exact companion version is not published on npm (E404)." : null,
}, null, 2)}\n`);
process.stdout.write(availability);
NODE
      )" || return "$?"
      local baseline_tarball
      if [ "$baseline_companion_availability" = "available" ]; then
        baseline_tarball="$(npm pack "@openclaw/$baseline_plugin@$baseline_plugin_version" \
          --registry=https://registry.npmjs.org --pack-destination "$fixture_root/baseline" --silent)"
        baseline_plugin_tarball="$fixture_root/baseline/$baseline_tarball"
      fi
      if [ "$native_assignment_enabled" = "1" ]; then
        # Keep the real released Codex writer under a moving selector, so its distinct
        # candidate cohort is installed by the updater through the existing registry.
        native_assignment_tarball="$fixture_root/baseline/$(npm pack "@openclaw/codex@$baseline_plugin_version" \
          --registry=https://registry.npmjs.org --pack-destination "$fixture_root/baseline" --ignore-scripts --silent)"
      fi
      registry_dist_tags="latest=$baseline_plugin_version,beta=$baseline_plugin_version,alpha=$baseline_plugin_version"
    else
      registry_dist_tags="latest=$candidate_version,beta=$candidate_version,alpha=$candidate_version"
    fi
    # Published name/version pairs keep their archive across registry phases.
    if [ -n "$baseline_plugin_tarball" ]; then
      registry_args+=("@openclaw/$baseline_plugin" "$baseline_plugin_version" "$baseline_plugin_tarball")
    fi
    if [ -n "$native_assignment_tarball" ]; then
      registry_args+=("@openclaw/codex" "$baseline_plugin_version" "$native_assignment_tarball")
    fi
    registry_args+=("openclaw" "$candidate_version" "$CANDIDATE_SPEC")
  elif [ "$stage" = "candidate" ] && extended_stable_selector_update "$candidate_version"; then
    prepare_candidate_tarball || return "$?"
    registry_args+=("openclaw" "$candidate_version" "$candidate_tarball")
  fi

  if native_plugin_ui_upgrade_enabled; then
    registry_args+=("openclaw-survivor-native-ui" "1.0.0" "$ARTIFACT_ROOT/native-ui-fixture.tgz")
  fi

  if configured_plugin_installs_enabled; then
    mkdir -p "$package_dir"
    FIXTURE_PACKAGE_DIR="$package_dir" FIXTURE_PACKAGE_VERSION="$candidate_version" \
      node scripts/e2e/lib/fixture.mjs brave-plugin
    tar -czf "$tarball" -C "$fixture_root" package
    registry_args+=("@openclaw/brave-plugin" "$candidate_version" "$tarball")
  fi

  if [ "${#registry_args[@]}" -eq 0 ]; then
    [ -n "${OPENCLAW_PREPUBLISH_PLUGIN_REGISTRY_DIR:-}" ] || return 0
  fi

  if [ "$stage" = "candidate" ] && [ -n "${OPENCLAW_PREPUBLISH_PLUGIN_REGISTRY_DIR:-}" ]; then
    local published_rows package_name package_version package_tarball
    published_rows="$(openclaw_e2e_maybe_timeout "$COMMAND_TIMEOUT" \
      node scripts/e2e/lib/upgrade-survivor/published-plugin-registry.mjs \
      "$OPENCLAW_PREPUBLISH_PLUGIN_REGISTRY_DIR" "$fixture_root/published")" || return "$?"
    published_plugin_registry_args=()
    if [ -n "$published_rows" ]; then
      while IFS=$'\t' read -r package_name package_version package_tarball; do
        published_plugin_registry_args+=("$package_name" "$package_version" "$package_tarball")
      done <<<"$published_rows"
      registry_args+=("${published_plugin_registry_args[@]}")
    fi
  fi

  # Extended-stable updaters resolve the candidate through their own selector.
  local selector_registry=0
  if [ "$stage" = "candidate" ] && is_extended_stable_release_version "$candidate_version" &&
    { [ "$SCENARIO" = "legacy-operator-state" ] || extended_stable_selector_update "$candidate_version"; }; then
    selector_registry=1
    if [ "$SCENARIO" != "legacy-operator-state" ] && [ -z "${OPENCLAW_NPM_REGISTRY_DIST_TAGS+x}" ]; then
      registry_dist_tags="beta=$candidate_version"
    fi
    registry_dist_tags+="${registry_dist_tags:+,}extended-stable=$candidate_version"
  fi
  if [ "$SCENARIO" = "legacy-operator-state" ] || [ "$selector_registry" = "1" ]; then
    export OPENCLAW_NPM_REGISTRY_DIST_TAGS="$registry_dist_tags"
  fi
  openclaw_prepublish_plugin_registry_start \
    "${OPENCLAW_PREPUBLISH_PLUGIN_REGISTRY_DIR:-}" \
    "${OPENCLAW_DOCKER_E2E_SELECTED_SHA:-}" \
    "$candidate_version" \
    "${OPENCLAW_PREPUBLISH_PLUGIN_REGISTRY_MANIFEST_SHA256:-}" \
    "$fixture_root" \
    plugin_registry_pid \
    ${registry_args[@]+"${registry_args[@]}"} || return "$?"
  candidate_selector_registry="$selector_registry"
  if [ "$SCENARIO" = "legacy-operator-state" ]; then
    configure_clawhub_fixture "$stage"
  fi
}

seed_legacy_runtime_deps_symlink() {
  local plugin
  plugin="$(legacy_runtime_deps_symlink_plugin)" || {
    local status=$?
    [ "$status" -eq 1 ] && return 0
    return "$status"
  }

  local plugin_dir
  plugin_dir="$(package_root)/dist/extensions/$plugin"
  if [ ! -d "$plugin_dir" ]; then
    echo "cannot seed legacy runtime deps symlink; packaged plugin is missing: $plugin_dir" >&2
    return 1
  fi

  local source_dir
  local target_dir
  source_dir="$(legacy_runtime_deps_symlink_source "$plugin")"
  target_dir="$(legacy_runtime_deps_symlink_target "$plugin")"
  mkdir -p "$source_dir"
  mkdir -p "$(dirname "$target_dir")"
  printf '{"name":"openclaw-upgrade-survivor-legacy-runtime-deps","version":"0.0.0"}\n' \
    >"$source_dir/package.json"
  rm -rf "$target_dir"
  ln -s "$source_dir" "$target_dir"
  if [ ! -L "$target_dir" ]; then
    echo "failed to create legacy runtime deps symlink: $target_dir" >&2
    return 1
  fi
  echo "Seeded legacy runtime deps symlink for $plugin: $target_dir -> $source_dir"
}

assert_legacy_runtime_deps_symlink_repaired() {
  local plugin
  plugin="$(legacy_runtime_deps_symlink_plugin)" || {
    local status=$?
    [ "$status" -eq 1 ] && return 0
    return "$status"
  }

  local target_dir source_dir
  target_dir="$(legacy_runtime_deps_symlink_target "$plugin")"
  source_dir="$(legacy_runtime_deps_symlink_source "$plugin")"
  if [ -e "$source_dir" ]; then
    if [ ! -L "$target_dir" ] || [ "$(readlink "$target_dir")" != "$source_dir" ]; then
      echo "valid runtime deps symlink was changed during update/doctor: $target_dir" >&2
      return 1
    fi
  elif [ -L "$target_dir" ]; then
    echo "dangling runtime deps symlink survived update/doctor: $target_dir" >&2
    return 1
  fi
  echo "Runtime deps symlink preserved or repaired according to target existence for $plugin."
}

read_installed_version() {
  if [ "${resident_install:-0}" = 1 ]; then
    node "$OPENCLAW_STATE_DIR/git-install/openclaw/openclaw.mjs" --version |
      sed -nE 's/^OpenClaw ([^ ]+).*/\1/p'
    return "$?"
  fi
  if [ "${1:-}" = "resident" ]; then
    openclaw --version | sed -nE 's/^OpenClaw ([^ ]+).*/\1/p'
    return "$?"
  fi
  node -p 'JSON.parse(require("node:fs").readFileSync(process.argv[1] + "/package.json", "utf8")).version' "$(package_root)"
}

storage_preflight() {
  echo "Storage preflight:"
  df -h "$ARTIFACT_ROOT" "$TMPDIR" /tmp || true
}

rm_rf_retry() {
  local attempt
  for attempt in 1 2 3 4 5; do
    rm -rf "$@" && return 0
    sleep "$attempt"
  done
  rm -rf "$@"
}

reset_run_state() {
  rm_rf_retry "$npm_config_prefix" "$TMPDIR" "$OPENCLAW_TEST_STATE_TMPDIR" "$STATE_HOME_ROOT" "$RUNTIME_ROOT/backup-rollback" "$RUNTIME_ROOT/webhooks-only-policy" "$RUNTIME_ROOT/native-ui-fixture" "$RUNTIME_ROOT/native-ui-opt-out"
  rm -f "$SYSTEMCTL_SHIM_PID_FILE" "$SYSTEMCTL_SHIM_DAEMON_LOG"
  mkdir -p "$npm_config_prefix" "$npm_config_cache" "$TMPDIR" "$OPENCLAW_TEST_STATE_TMPDIR"
}

install_baseline() {
  normalize_baseline
  echo "Installing baseline package with ${BASELINE_MANAGER:-npm}: $baseline_spec"
  local install_args=(npm install -g --prefix "$npm_config_prefix" "$baseline_spec" --no-fund --no-audit)
  if [ "${BASELINE_MANAGER:-npm}" = pnpm ]; then
    export PNPM_HOME="$RUNTIME_ROOT/pnpm-home"
    export PATH="$PNPM_HOME/bin:$PATH"
    install_args=(corepack pnpm add --global "$baseline_spec")
  fi
  if ! openclaw_prepublish_plugin_registry_run_published openclaw_e2e_maybe_timeout "${OPENCLAW_E2E_NPM_INSTALL_TIMEOUT:-600s}" "${install_args[@]}" >"$BASELINE_INSTALL_LOG" 2>&1; then
    echo "baseline ${BASELINE_MANAGER:-npm} install failed" >&2
    openclaw_e2e_print_log "$BASELINE_INSTALL_LOG" >&2
    return 1
  fi
  if [ "${BASELINE_MANAGER:-npm}" = pnpm ]; then
    openclaw_prepublish_plugin_registry_run_published openclaw_e2e_maybe_timeout "$COMMAND_TIMEOUT" \
      corepack pnpm approve-builds --global "$baseline_spec" >>"$BASELINE_INSTALL_LOG" 2>&1 || return "$?"
  fi
  if ! command -v openclaw >/dev/null; then
    echo "baseline install did not expose openclaw on PATH" >&2
    echo "PATH=$PATH" >&2
    find "$npm_config_prefix" -maxdepth 3 -type f -o -type l >&2 || true
    return 1
  fi
  installed_version="$(read_installed_version)"
  normalize_baseline_spec "$installed_version" >/dev/null || return "$?"
  if [ "$baseline_version_expected" = "1" ] && [ "$installed_version" != "$baseline_version" ]; then
    echo "baseline package version mismatch: expected $baseline_version, got $installed_version" >&2
    cat "$(package_root)/package.json" >&2 || true
    return 1
  fi
  baseline_version="$installed_version"
  local version_output
  if ! version_output="$(openclaw_e2e_maybe_timeout "$COMMAND_TIMEOUT" openclaw --version 2>&1)"; then
    echo "baseline openclaw --version failed" >&2
    echo "$version_output" >&2
    return 1
  fi
  if [[ "$version_output" != *"$baseline_version"* ]]; then
    echo "baseline openclaw --version mismatch: expected output to include $baseline_version" >&2
    echo "$version_output" >&2
    return 1
  fi
}

initialize_state() {
  local account_home=""
  openclaw_e2e_eval_test_state_from_b64 "${OPENCLAW_TEST_STATE_FUNCTION_B64:?missing OPENCLAW_TEST_STATE_FUNCTION_B64}"
  if [ "$ROOT_MANAGED_VPS" = "1" ]; then
    if [ "$(id -u)" -ne 0 ]; then
      echo "root-managed VPS survivor mode must run as uid 0" >&2
      return 1
    fi
    rm -rf /root/.openclaw /root/workspace
    openclaw_test_state_create /root minimal
  else
    openclaw_test_state_create "$STATE_HOME_ROOT" minimal
  fi
  if [ "$UPDATE_RESTART_MODE" = "auto-auth" ] || [ "$SCENARIO" = "git-release" ]; then
    account_home="$(getent passwd "$(id -u)" | cut -d: -f6)"
    if [ -z "$account_home" ]; then
      echo "Could not resolve the current account home" >&2
      return 1
    fi
    export HOME="$account_home"
    export USERPROFILE="$account_home"
    unset OPENCLAW_HOME
    export OPENCLAW_STATE_DIR="$account_home/.openclaw"
    export OPENCLAW_CONFIG_PATH="$OPENCLAW_STATE_DIR/openclaw.json"
  fi
  export OPENCLAW_UPGRADE_SURVIVOR_BASELINE_VERSION="$baseline_version"
}

seed_state() {
  node scripts/e2e/lib/upgrade-survivor/assertions.mjs seed "$(package_root)"
}

apply_baseline_config_recipe() {
  if [ "$SCENARIO" = "legacy-operator-state" ]; then
    node scripts/e2e/lib/upgrade-survivor/assertions.mjs seed-legacy-operator
    return
  fi
  # Source recipes need the runner's native tsx, not a host dependency mount.
  openclaw_e2e_run_script_entrypoint \
    scripts/e2e/lib/upgrade-survivor/config-recipe apply \
    --summary "$CONFIG_COVERAGE_JSON" \
    --baseline-version "$baseline_version"
}

install_companion_plugins() {
  local plugin="${1:-discord}" tag="latest"
  if [ "$baseline_companion_availability" = "unavailable" ]; then
    echo "Skipping baseline companion @openclaw/$plugin@$baseline_plugin_version: exact version is not published on npm (E404); see baseline-companion.json."
    return 0
  fi
  if [[ "$baseline_plugin_version" =~ -(alpha|beta)\.[1-9][0-9]*$ ]]; then
    tag="${BASH_REMATCH[1]}"
  fi
  openclaw_e2e_fixture_plugin_command openclaw -- \
    plugins install "@openclaw/$plugin@$tag" --force
  node scripts/e2e/lib/upgrade-survivor/assertions.mjs assert-baseline-plugin "$baseline_plugin_version" "$plugin" "$tag"
}

start_legacy_operator_mock() {
  export MOCK_REQUEST_LOG="$ARTIFACT_ROOT/legacy-operator-requests.jsonl"
  local log="$ARTIFACT_ROOT/legacy-operator-mock.log"
  mock_openai_pid="$(openclaw_e2e_start_mock_openai 0 "$log")"
  OPENCLAW_UPGRADE_SURVIVOR_MOCK_PORT="$(openclaw_e2e_wait_mock_openai 0 80 400 "" "$mock_openai_pid" "$log")" || return "$?"
  export OPENCLAW_UPGRADE_SURVIVOR_MOCK_PORT
}

prepare_native_assignment_proof() {
  native_assignment_enabled="$(node scripts/e2e/lib/upgrade-survivor/native-assignments.mjs eligibility "$CANDIDATE_SPEC")"
}

start_native_assignment_fixture() {
  openclaw_e2e_fixture_plugin_command openclaw -- plugins install @openclaw/codex@latest --force
  node scripts/e2e/lib/upgrade-survivor/assertions.mjs assert-baseline-plugin "$baseline_version" codex latest
  rm -f "$ARTIFACT_ROOT/native-assignment-ready.json" "$ARTIFACT_ROOT/native-assignment-messages.jsonl"
  node scripts/e2e/lib/upgrade-survivor/native-assignment-app-server.mjs \
    --package-root "$(package_root)" \
    --ready-file "$ARTIFACT_ROOT/native-assignment-ready.json" \
    --phase-file "$ARTIFACT_ROOT/native-assignment-phase.json" \
    --log-file "$ARTIFACT_ROOT/native-assignment-messages.jsonl" \
    >"$ARTIFACT_ROOT/native-assignment-server.log" 2>&1 &
  native_assignment_pid="$!"
  wait_for_fixture_port "$native_assignment_pid" "$ARTIFACT_ROOT/native-assignment-ready.json" \
    "$ARTIFACT_ROOT/native-assignment-server.log" "native assignment server"
  node scripts/e2e/lib/upgrade-survivor/native-assignments.mjs configure
}

seed_legacy_operator_gateway() {
  start_gateway
  node scripts/e2e/lib/upgrade-survivor/assertions.mjs seed-legacy-operator-default-cron
  stop_gateway
  node scripts/e2e/lib/upgrade-survivor/assertions.mjs seed-legacy-operator-agent
  start_gateway
  node scripts/e2e/lib/upgrade-survivor/assertions.mjs seed-legacy-operator-gateway
  node scripts/e2e/lib/upgrade-survivor/assertions.mjs legacy-operator-turn baseline
  probe_native_plugin_ui_upgrade baseline
  stop_gateway
}

prepare_schema_expectation() {
  if [ "$CANDIDATE_KIND" != "tarball" ]; then
    echo "legacy-operator-state requires one packed candidate tarball" >&2
    return 1
  fi
  node scripts/e2e/lib/upgrade-survivor/schema-expectation.mjs \
    prepare "$baseline_version" "$CANDIDATE_SPEC" "$OPENCLAW_STATE_DIR" \
    "$ARTIFACT_ROOT/schema-before.json" "$OPENCLAW_CONFIG_PATH"
}

assert_schema_outcome() {
  node scripts/e2e/lib/upgrade-survivor/schema-expectation.mjs assert \
    "$ARTIFACT_ROOT/schema-before.json" "$update_exit_code" "$installed_version" "$update_outcome" \
    "$ARTIFACT_ROOT/schema-after.json"
}

observe_deferred_schema_doctor() (
  local observed doctor_status=0
  umask 077
  observed="$(node scripts/e2e/lib/upgrade-survivor/schema-expectation.mjs doctor-before \
    "$ARTIFACT_ROOT/schema-before.json" "$ARTIFACT_ROOT/deferred-schema-private.json")" || return "$?"
  if [ "$observed" = "observed" ]; then
    # Informational findings intentionally exit 1; the complete JSON owns acceptance.
    openclaw_e2e_maybe_timeout "$COMMAND_TIMEOUT" openclaw doctor --lint \
      --only core/doctor/database-engine --severity-min info --json \
      >"$ARTIFACT_ROOT/deferred-schema-doctor-private.json" \
      2>"$ARTIFACT_ROOT/deferred-schema-doctor-private.err" || doctor_status=$?
  fi
  node scripts/e2e/lib/upgrade-survivor/schema-expectation.mjs doctor-after \
    "$ARTIFACT_ROOT/deferred-schema-private.json" "$doctor_status" \
    "$ARTIFACT_ROOT/deferred-schema-doctor-private.json" "$ARTIFACT_ROOT/deferred-schema-doctor.json"
)

start_formerly_bundled_doctor() {
  echo "==> upgrade-survivor:formerly-bundled-doctor" >&3
  json_event formerly-bundled-doctor started
  node scripts/e2e/lib/upgrade-survivor/formerly-bundled-plugin-doctor.mjs \
    --managed "$candidate_version" >"$ARTIFACT_ROOT/formerly-bundled-doctor.log" 2>&1 &
  formerly_bundled_doctor_pid="$!"
}

join_formerly_bundled_doctor() {
  local previous_phase="$CURRENT_PHASE" doctor_status=0
  CURRENT_PHASE="formerly-bundled-doctor"
  wait "$formerly_bundled_doctor_pid" || doctor_status=$?
  formerly_bundled_doctor_pid=""
  cat "$ARTIFACT_ROOT/formerly-bundled-doctor.log" >&3
  [ "$doctor_status" -eq 0 ] || return "$doctor_status"
  json_event formerly-bundled-doctor passed
  CURRENT_PHASE="$previous_phase"
}

assert_legacy_operator_update_noop() {
  # An explicit tarball requests a refresh; the registry's exact candidate
  # version exercises the operator's already-current path without a reinstall.
  local update_args=(update --yes --no-restart --json)
  local update_env=(env)
  if is_extended_stable_release_version "$candidate_version"; then
    # Retain the inferred monthly channel and opt into its loopback selector.
    update_env+=(OPENCLAW_UPDATE_PACKAGE_SPEC=openclaw)
  else
    # Keep the exact-version resolver, but use the registry serving this candidate.
    update_env+=(
      "OPENCLAW_UPGRADE_SURVIVOR_NPM_REGISTRY=${NPM_CONFIG_REGISTRY:?candidate registry required}"
      OPENCLAW_UPGRADE_SURVIVOR_NPM_REGISTRY_CORE=1
      "NODE_OPTIONS=${NODE_OPTIONS:+$NODE_OPTIONS }--import=$PWD/scripts/e2e/lib/upgrade-survivor/plugin-registry-redirect.mjs"
    )
    update_args+=(--tag "$candidate_version")
  fi
  openclaw_e2e_maybe_timeout "$COMMAND_TIMEOUT" "${update_env[@]}" openclaw "${update_args[@]}" \
    >"$ARTIFACT_ROOT/update-noop.json" 2>"$ARTIFACT_ROOT/update-noop.err"
  node --input-type=module - "$ARTIFACT_ROOT/update-noop.json" <<'NODE'
import assert from "node:assert/strict";
import fs from "node:fs";
const text = fs.readFileSync(process.argv[2], "utf8");
const result = JSON.parse(text.slice(text.indexOf("{")));
assert.equal(result.status, "skipped", "second update was not a clean no-op");
assert.equal(result.reason, "already-current", "second update was not already current");
// Current release updaters return their lifecycle record; historical candidates
// still return command receipts, which retain their checks below.
if (Object.hasOwn(result, "phase")) {
  assert.equal(result.phase, "finished", "second update did not finish");
  assert.deepEqual(result.steps.map(({ step, status }) => ({ step, status })), [
    { step: "requested", status: "completed" },
    { step: "staging", status: "skipped" },
    { step: "plugins", status: "completed" },
  ], "second update executed mutations or did not finish plugin maintenance");
  assert.deepEqual(result.repair, [], "second update ran a repair");
  assert(!result.origin.nextAction, "second update requested repair");
} else {
  // The isolated state directory records a service refusal without running the suggested command.
  assert(Array.isArray(result.steps), "second update did not report its steps");
  // Already-current updates still retire verified recovery artifacts, never packages.
  const cleanups = result.steps.filter((step) => step.name === "recovery-artifact-cleanup");
  assert(cleanups.length <= 1, "second update repeated recovery cleanup");
  for (const { durationMs, diagnostics, ...step } of cleanups) {
    assert(Number.isFinite(durationMs) && durationMs >= 0, "invalid recovery cleanup duration");
    assert.deepEqual(step, {
      name: "recovery-artifact-cleanup", command: "openclaw update cleanup", cwd: "", exitCode: 0,
    }, "second update recovery cleanup did not finish cleanly");
    // The summary comes first; one line per removed or kept item may follow.
    // Earlier releases reported one fixed sentence.
    assert(Array.isArray(diagnostics) && diagnostics.length >= 1 &&
      diagnostics.every((line) => typeof line === "string") &&
      (/^Update backup cleanup removed \d+ items? \(\d+ logical bytes, [^)]+\)\./.test(diagnostics[0]) ||
        (diagnostics.length === 1 &&
          /^Recovery cleanup removed \d+ files \(\d+ logical bytes\); protected recovery artifacts were retained\.$/.test(diagnostics[0]))),
      "second update omitted its verified recovery cleanup outcome");
  }
  // Advisory guidance is product prose that releases reword; require one, not its text.
  const steps = result.steps.filter((step) => step.name !== "recovery-artifact-cleanup")
    .map(({ advisory, ...step }) => advisory ? {
    ...step,
    advisory: { kind: advisory.kind, explained: typeof advisory.message === "string" && advisory.message.trim() !== "" },
  } : step);
  const expectedSteps = steps.length === 0 ? [] : [{
    name: "managed-service-reconciliation",
    command: "openclaw gateway install --force",
    cwd: result.root ?? "",
    durationMs: 0,
    exitCode: 0,
    advisory: { kind: "recoverable-maintenance", explained: true },
  }];
  assert.deepEqual(steps, expectedSteps, "second update executed mutations or unexpected maintenance");
}
assert(!result.nextAction, "second update requested repair");
console.log("Second update: already-current, no package mutations or repair required.");
NODE
  assert_survival || return "$?"
  check_gateway_probes
}

assert_legacy_operator_doctor_clean() {
  local doctor_status=0
  openclaw_e2e_maybe_timeout "$COMMAND_TIMEOUT" openclaw doctor --lint --json \
    >"$ARTIFACT_ROOT/doctor-lint.json" 2>"$ARTIFACT_ROOT/doctor-lint.err" || doctor_status=$?
  node --input-type=module - \
    "$ARTIFACT_ROOT/doctor-lint.json" "$STATUS_JSON" "$candidate_version" "$doctor_status" \
    "$ARTIFACT_ROOT" "$baseline_version" <<'NODE'
import assert from "node:assert/strict";
import fs from "node:fs";
const report = JSON.parse(fs.readFileSync(process.argv[2], "utf8"));
const findings = report.findings;
const doctorStatus = Number(process.argv[5]);
assert(Array.isArray(findings), "Doctor report did not include findings");
const isLegacyAuthWarning = (finding) =>
  finding?.checkId === "core/doctor/browser" &&
  finding?.severity === "warning" &&
  finding?.message === "Legacy Browser Relay Authentication is enabled (browser.extensionRelay.allowLegacyAuth=true).";
const otherFindings = findings.filter((finding) => !isLegacyAuthWarning(finding));
let exactLegacyWarnings = findings.length === 1 && otherFindings.length === 0;
const [dreaming] = otherFindings;
if (process.argv[7] === "2026.12.1" && findings.length === 2 && otherFindings.length === 1 &&
    dreaming?.checkId === "core/doctor/cron-inference-accounts" && dreaming?.severity === "warning" &&
    dreaming?.requirement === "cron-inference-account") {
  // Only accept the same ownerless Dreaming job already present in the released baseline.
  const readJobs = (stage) => JSON.parse(fs.readFileSync(
    `${process.argv[6]}/legacy-operator-${stage}-cron.out`, "utf8",
  )).jobs;
  // Cron omits the stored agentId and reports an unresolved effective agent as null.
  const isOwnerlessDreamingJob = (job) => job.name === "Memory Dreaming Promotion" &&
    (job.agentId ?? null) === null && job.effectiveAgentId === null;
  const candidateJobs = readJobs("candidate");
  exactLegacyWarnings = readJobs("baseline").some((job) => {
    if (!isOwnerlessDreamingJob(job) ||
        !candidateJobs.some((candidate) => candidate.id === job.id && isOwnerlessDreamingJob(candidate))) {
      return false;
    }
    return dreaming.message === `Automation Memory Dreaming Promotion (${job.id}): inference account was not migrated: Select the job's execution agent before adopting an inference account. Inspect available accounts with openclaw models auth list. To choose the account, run openclaw automations edit ${job.id} --model '<provider/model>@<profileId>'.`;
  });
}
assert(
  (doctorStatus === 0 && report.ok === true && findings.length === 0) ||
    (doctorStatus === 1 && report.ok === false && exactLegacyWarnings),
  "Doctor reported an unexpected exit/payload combination",
);
assert(report.checksRun > 0, "Doctor did not run health checks");
const gateway = JSON.parse(fs.readFileSync(process.argv[3], "utf8"));
assert.equal(gateway.gateway.version, process.argv[4], "Gateway is not serving the candidate version");
console.log(`Doctor report accepted; Gateway serves candidate ${process.argv[4]}.`);
NODE
}

probe_legacy_operator_migration() {
  start_gateway
  node scripts/e2e/lib/upgrade-survivor/assertions.mjs \
    assert-legacy-operator-gateway post-update
  stop_gateway
}

configure_watchos_tls_fixture() {
  [ "${SCENARIO:-}" = "watchos-direct-node" ] || return 0
  command -v openssl >/dev/null || {
    echo "watchOS direct-node survivor requires openssl" >&2
    return 1
  }
  mkdir -p "$WATCH_TLS_ROOT"
  chmod 700 "$WATCH_TLS_ROOT"
  openssl req -x509 -newkey rsa:2048 -nodes -sha256 -days 1 \
    -subj "/CN=OpenClaw watchOS survivor CA" \
    -addext "basicConstraints=critical,CA:TRUE" \
    -addext "keyUsage=critical,keyCertSign,cRLSign" \
    -keyout "$WATCH_TLS_CA_KEY" \
    -out "$WATCH_TLS_CA_CERT" >/dev/null 2>&1
  openssl req -newkey rsa:2048 -nodes -sha256 \
    -subj "/CN=localhost" \
    -keyout "$WATCH_TLS_SERVER_KEY" \
    -out "$WATCH_TLS_SERVER_CSR" >/dev/null 2>&1
  printf '%s\n' \
    "basicConstraints=critical,CA:FALSE" \
    "subjectAltName=DNS:localhost,IP:127.0.0.1" \
    "keyUsage=critical,digitalSignature,keyEncipherment" \
    "extendedKeyUsage=serverAuth" >"$WATCH_TLS_SERVER_EXT"
  openssl x509 -req \
    -in "$WATCH_TLS_SERVER_CSR" \
    -CA "$WATCH_TLS_CA_CERT" \
    -CAkey "$WATCH_TLS_CA_KEY" \
    -CAcreateserial \
    -days 1 \
    -sha256 \
    -extfile "$WATCH_TLS_SERVER_EXT" \
    -out "$WATCH_TLS_SERVER_CERT" >/dev/null 2>&1
  chmod 600 "$WATCH_TLS_CA_KEY" "$WATCH_TLS_CA_CERT" "$WATCH_TLS_SERVER_KEY" \
    "$WATCH_TLS_SERVER_CSR" "$WATCH_TLS_SERVER_CERT" "$WATCH_TLS_SERVER_EXT"
  local tls_config
  tls_config="$(
    node -e '
      process.stdout.write(JSON.stringify({
        enabled: true,
        autoGenerate: false,
        certPath: process.argv[1],
        keyPath: process.argv[2],
      }));
    ' "$WATCH_TLS_SERVER_CERT" "$WATCH_TLS_SERVER_KEY"
  )"
  openclaw config set gateway.tls "$tls_config" --strict-json >/dev/null
  export NODE_EXTRA_CA_CERTS="$WATCH_TLS_CA_CERT"
}

validate_baseline_config() {
  if ! openclaw_e2e_maybe_timeout "$COMMAND_TIMEOUT" openclaw config validate >"$BASELINE_CONFIG_VALIDATE_LOG" 2>&1; then
    echo "generated baseline config failed baseline validation" >&2
    openclaw_e2e_print_log "$BASELINE_CONFIG_VALIDATE_LOG" >&2
    return 1
  fi
}

run_mobile_pairing_client() {
  openclaw_e2e_run_script_entrypoint \
    scripts/e2e/lib/upgrade-survivor/mobile-pairing-client \
    "$@"
}

bootstrap_mobile_pairing() {
  if [ "$SCENARIO" != "mobile-pairing-reconnect" ]; then
    return 0
  fi
  mkdir -p "$MOBILE_PAIRING_ROOT"
  chmod 700 "$MOBILE_PAIRING_ROOT"
  : >"$MOBILE_PAIRING_QR_JSON"
  : >"$MOBILE_PAIRING_QR_ERR"
  chmod 600 "$MOBILE_PAIRING_QR_JSON" "$MOBILE_PAIRING_QR_ERR"
  local qr_status=0
  openclaw_e2e_maybe_timeout "$COMMAND_TIMEOUT" \
    openclaw qr --json --url ws://127.0.0.1:18789 \
    >"$MOBILE_PAIRING_QR_JSON" 2>"$MOBILE_PAIRING_QR_ERR" || qr_status=$?
  if [ "$qr_status" -ne 0 ]; then
    rm -f "$MOBILE_PAIRING_QR_JSON" "$MOBILE_PAIRING_QR_ERR"
    echo "baseline mobile pairing QR bootstrap failed" >&2
    return "$qr_status"
  fi
  start_gateway
  local bootstrap_status=0
  run_mobile_pairing_client bootstrap \
    --package-root "$(package_root)" \
    --qr-json "$MOBILE_PAIRING_QR_JSON" \
    --credentials "$MOBILE_PAIRING_CREDENTIALS" \
    --evidence "$MOBILE_PAIRING_BASELINE_EVIDENCE" || bootstrap_status=$?
  local stop_status=0
  stop_gateway || stop_status=$?
  rm -f "$MOBILE_PAIRING_QR_JSON" "$MOBILE_PAIRING_QR_ERR"
  if [ "$bootstrap_status" -ne 0 ]; then
    return "$bootstrap_status"
  fi
  return "$stop_status"
}

mobile_pairing_expects_node_surface_reapproval() {
  case "$baseline_version" in
    2026.7.1 | 2026.7.1-*)
      return 0
      ;;
    *)
      return 1
      ;;
  esac
}

verify_mobile_pairing() {
  local phase_name="$1"
  local evidence_file="$2"
  local expect_known_node_surface_reapproval="false"
  if mobile_pairing_expects_node_surface_reapproval; then
    expect_known_node_surface_reapproval="true"
  fi
  run_mobile_pairing_client verify \
    --package-root "$(package_root)" \
    --credentials "$MOBILE_PAIRING_CREDENTIALS" \
    --evidence "$evidence_file" \
    --phase "$phase_name" \
    --expect-known-node-surface-reapproval "$expect_known_node_surface_reapproval"
}

verify_mobile_pairing_once() {
  local phase_name="$1"
  local evidence_file="$2"
  if [ "$SCENARIO" != "mobile-pairing-reconnect" ]; then
    return 0
  fi
  start_gateway || return "$?"
  local verify_status=0
  verify_mobile_pairing "$phase_name" "$evidence_file" || verify_status=$?
  local stop_status=0
  stop_gateway || stop_status=$?
  if [ "$verify_status" -ne 0 ]; then
    return "$verify_status"
  fi
  return "$stop_status"
}

source scripts/e2e/lib/upgrade-survivor/update-restart-auth.sh
export OPENCLAW_UPGRADE_SURVIVOR_SYSTEMCTL_SHIM_LOG="$SYSTEMCTL_SHIM_LOG"
export OPENCLAW_UPGRADE_SURVIVOR_SYSTEMCTL_SHIM_PID_FILE="$SYSTEMCTL_SHIM_PID_FILE"
export OPENCLAW_UPGRADE_SURVIVOR_SYSTEMCTL_SHIM_DAEMON_LOG="$SYSTEMCTL_SHIM_DAEMON_LOG"
export OPENCLAW_UPGRADE_SURVIVOR_BASELINE_SERVICE_INSTALL_JSON="$BASELINE_SERVICE_INSTALL_JSON"
export OPENCLAW_UPGRADE_SURVIVOR_BASELINE_SERVICE_INSTALL_ERR="$BASELINE_SERVICE_INSTALL_ERR"

write_update_restart_service_env() {
  mkdir -p "$OPENCLAW_STATE_DIR"
  local dotenv_path="$OPENCLAW_STATE_DIR/.env"
  local tmp_path="$dotenv_path.tmp.$$"
  if [ -f "$dotenv_path" ]; then
    grep -Ev '^(GATEWAY_AUTH_TOKEN_REF|OPENCLAW_CLAWHUB_URL|OPENCLAW_UPGRADE_SURVIVOR_API_KEY)=' "$dotenv_path" >"$tmp_path" || true
  else
    : >"$tmp_path"
  fi
  # Managed restarts resolve auth and fixture routing from service-owned durable env.
  printf 'GATEWAY_AUTH_TOKEN_REF=%s\n' "$GATEWAY_AUTH_TOKEN_REF" >>"$tmp_path"
  if [ "$SCENARIO" = "legacy-operator-state" ]; then
    printf 'OPENCLAW_UPGRADE_SURVIVOR_API_KEY=%s\n' "$OPENCLAW_UPGRADE_SURVIVOR_API_KEY" >>"$tmp_path"
  fi
  if [ -n "${OPENCLAW_CLAWHUB_URL:-}" ]; then
    printf 'OPENCLAW_CLAWHUB_URL=%s\n' "$OPENCLAW_CLAWHUB_URL" >>"$tmp_path"
  fi
  chmod 600 "$tmp_path"
  mv "$tmp_path" "$dotenv_path"
}

prepare_update_restart_probe() {
  if [ "$UPDATE_RESTART_MODE" != "auto-auth" ]; then
    return 0
  fi
  echo "Preparing configured-auth gateway for automatic update restart."
  install_update_restart_systemctl_shim
  local probe_status=0 restore_status=0
  local authored_config="$RUNTIME_ROOT/baseline-authored-openclaw.json"
  local parking_helper="${OPENCLAW_UPGRADE_SURVIVOR_CONFIG_PARKING_HELPER:-scripts/e2e/lib/upgrade-survivor/config-parking.mjs}"
  # Bootstrap only service auth; authored plugins must reach the actual updater unchanged.
  # The canonical path stays installed in the unit, with reload off until update owns restart.
  node "$parking_helper" \
    park-restart-probe "$OPENCLAW_CONFIG_PATH" "$authored_config" 18789 || probe_status=$?
  if [ "$probe_status" -eq 0 ]; then
    write_update_restart_service_env || probe_status=$?
  fi
  if [ "$probe_status" -eq 0 ]; then
    run_update_restart_probe_gateway install 18789 "$COMMAND_TIMEOUT" legacy-ready-log-ok || probe_status=$?
  fi
  if [ "$probe_status" -eq 0 ]; then
    local STATUS_JSON="$ARTIFACT_ROOT/baseline-status.json" STATUS_ERR="$ARTIFACT_ROOT/baseline-status.err"
    check_gateway_status || probe_status=$?
  fi
  if [ "$probe_status" -eq 0 ]; then
    if [ -n "${OPENCLAW_CLAWHUB_URL:-}" ]; then
      assert_prepublish_fixture_idle || probe_status=$?
    fi
  fi
  # The installed baseline must be offline before restoring authored config or seeding state.
  stop_update_restart_probe_gateway "$COMMAND_TIMEOUT" || return "$?"
  if [ -e "$authored_config" ]; then
    node "$parking_helper" restore "$OPENCLAW_CONFIG_PATH" "$authored_config" || restore_status=$?
  fi
  if [ "$restore_status" -ne 0 ]; then
    return "$restore_status"
  fi
  if [ "$probe_status" -ne 0 ]; then
    return "$probe_status"
  fi
}

assert_baseline_state() {
  local assertion
  for assertion in assert-exec-approvals assert-config assert-state; do
    OPENCLAW_UPGRADE_SURVIVOR_ASSERT_STAGE=baseline \
      node scripts/e2e/lib/upgrade-survivor/assertions.mjs "$assertion" || return "$?"
  done
}

resolve_candidate_version() {
  if [ -z "$CANDIDATE_SPEC" ]; then
    echo "missing OPENCLAW_UPGRADE_SURVIVOR_CANDIDATE_SPEC" >&2
    return 1
  fi
  candidate_contract=""
  case "$CANDIDATE_KIND" in
    tarball)
      candidate_contract="$(
        node -e '
          const assert = require("node:assert/strict");
          const { execFileSync } = require("node:child_process");
          const packageJson = execFileSync("tar", ["-xOf", process.argv[1], "package/package.json"], {
            encoding: "utf8",
          });
          const manifest = JSON.parse(packageJson);
          assert(typeof manifest.version === "string" && manifest.version.length > 0, "candidate package version is missing");
          const contract = { version: manifest.version };
          if (process.argv[2] === "2026.9.2" && manifest.version === "2026.9.3") {
            const stateVersion = manifest.openclaw?.schemaVersions?.state;
            assert(Number.isSafeInteger(stateVersion) && stateVersion >= 0, "invalid candidate state schema version");
            contract.stateSchemaVersion = stateVersion;
          }
          process.stdout.write(JSON.stringify(contract));
        ' "$CANDIDATE_SPEC" "$baseline_version"
      )" || return "$?"
      candidate_version="$(node -p 'JSON.parse(process.argv[1]).version' "$candidate_contract")" || return "$?"
      ;;
    npm)
      candidate_version="$(npm view "$CANDIDATE_SPEC" version --silent)"
      ;;
    *)
      echo "unknown candidate kind: $CANDIDATE_KIND" >&2
      return 1
      ;;
  esac
  if [ -z "$candidate_version" ]; then
    echo "could not resolve candidate version from $CANDIDATE_KIND:$CANDIDATE_SPEC" >&2
    return 1
  fi
}

resolve_candidate_install_mode() {
  candidate_install_mode="updater"
  if [ "$SCENARIO" = "mobile-pairing-reconnect" ] &&
    [ "$baseline_version" = "2026.7.1" ] &&
    [ "$candidate_version" = "2026.8.1" ] &&
    [ "${OPENCLAW_DOCKER_E2E_SELECTED_SHA:-}" = "$HISTORICAL_MOBILE_PAIRING_CANDIDATE_SHA" ]; then
    candidate_install_mode="historical-package-replacement"
  fi
}

prepare_candidate_tarball() {
  [ -n "$candidate_tarball" ] && return 0
  if [ "$CANDIDATE_KIND" = "tarball" ]; then
    candidate_tarball="${CANDIDATE_SPEC#file:}"
    return 0
  fi
  local package_dir
  package_dir="$(mktemp -d "$RUNTIME_ROOT/candidate-package.XXXXXX")" || return "$?"
  openclaw_e2e_maybe_timeout "$COMMAND_TIMEOUT" npm pack "$CANDIDATE_SPEC" \
    --ignore-scripts --json --pack-destination "$package_dir" >"$package_dir/pack.json" || return "$?"
  candidate_tarball="$(node - "$package_dir" "$candidate_version" <<'NODE'
const fs = require("node:fs");
const path = require("node:path");
const [dir, expected] = process.argv.slice(2);
const result = JSON.parse(fs.readFileSync(path.join(dir, "pack.json"), "utf8"));
if (!Array.isArray(result) || result.length !== 1 || result[0].name !== "openclaw" || result[0].version !== expected || typeof result[0].filename !== "string" || !result[0].filename.endsWith(".tgz") || path.basename(result[0].filename) !== result[0].filename) {
  throw new Error("Packed candidate identity differs from the selected release");
}
process.stdout.write(path.join(dir, result[0].filename));
NODE
  )" || return "$?"
}

candidate_update_spec() {
  if [ "$CANDIDATE_KIND" != "tarball" ]; then
    printf '%s\n' "$CANDIDATE_SPEC"
    return 0
  fi
  printf 'file:%s\n' "${CANDIDATE_SPEC#file:}"
}

is_extended_stable_release_version() {
  local version_pattern='^[1-9][0-9]{3}\.([1-9]|1[0-2])\.([1-9][0-9]*)$'
  [[ "$1" =~ $version_pattern ]] && ((10#${BASH_REMATCH[2]} >= 33))
}

candidate_requires_stable_channel() {
  is_extended_stable_release_version "$baseline_version" &&
    ! is_extended_stable_release_version "$1"
}

# Shipped extended-stable updaters refuse explicit targets, so an update between
# extended-stable releases resolves the candidate through the real selector.
extended_stable_selector_update() {
  is_extended_stable_release_version "$baseline_version" &&
    is_extended_stable_release_version "$1"
}

ensure_candidate_selector_registry() {
  [ "$candidate_selector_registry" = "1" ] && return 0
  if [ -n "$plugin_registry_pid" ]; then
    echo "candidate registry does not serve the extended-stable selector" >&2
    return 1
  fi
  prepare_candidate_tarball || return "$?"
  OPENCLAW_NPM_REGISTRY_DIST_TAGS="extended-stable=$candidate_version" \
    openclaw_prepublish_plugin_registry_start "" "" "$candidate_version" "" \
    "$ARTIFACT_ROOT/candidate-selector-registry" plugin_registry_pid \
    openclaw "$candidate_version" "$candidate_tarball" || return "$?"
  candidate_selector_registry=1
}

has_pending_update_activation() {
  node --input-type=module - "$1" <<'NODE'
import fs from "node:fs";
const result = JSON.parse(fs.readFileSync(process.argv[2], "utf8"));
process.exit(result.phase === "activating" && result.status === "running" && result.runId ? 0 : 1);
NODE
}

activate_pending_update() {
  local receipt="$1" expected_version="$2" before="$3" candidate_identity="$4"
  local status_json="${1}.status" settled_json="${1}.settled" probe_json="${1}.probe"
  local GATEWAY_LOG="$ARTIFACT_ROOT/pending-activation-launcher.log" serving_candidate_identity=""
  local fixture=scripts/e2e/lib/upgrade-survivor/first-hop-activation.mjs
  if [ -n "$before" ]; then
    node "$fixture" prepared "$before" "$receipt" "$expected_version" "$OPENCLAW_STATE_DIR" "${receipt}.trial" || return "$?"
  fi
  resident_install=1
  start_gateway || return "$?"
  node "$fixture" wait "$receipt" "$OPENCLAW_STATE_DIR" || return "$?"
  local cli=(node "$OPENCLAW_STATE_DIR/git-install/openclaw/openclaw.mjs")
  openclaw_e2e_maybe_timeout "$COMMAND_TIMEOUT" "${cli[@]}" update status --json \
    >"$status_json" || return "$?"
  openclaw_e2e_maybe_timeout "$COMMAND_TIMEOUT" "${cli[@]}" gateway probe \
    --url ws://127.0.0.1:18789 --token "$GATEWAY_AUTH_TOKEN_REF" --json \
    >"$probe_json" 2>"${probe_json}.err" || return "$?"
  cp "$OPENCLAW_STATE_DIR/git-install/releases/.trial" "${receipt}.trial.after" || return "$?"
  node "$fixture" activated "$receipt" "$status_json" "$probe_json" "$candidate_identity" \
    "${receipt}.trial.after" "$ARTIFACT_ROOT/pending-activation.json" "$settled_json" || return "$?"
  last_update_restart_route=resident
  # Core readiness does not join the post-ready plugin install that later
  # prepublish assertions check, so wait for it in every scenario. Only the base
  # fixture requires success; other scenarios assert their own plugin outcome.
  if [ -n "${OPENCLAW_CLAWHUB_URL:-}" ]; then
    local maintenance_status=0
    await_resident_plugin_maintenance first-hop "$receipt" "${cli[@]}" || maintenance_status=$?
    [ "$SCENARIO" != base ] || [ "$maintenance_status" -eq 0 ] || return "$maintenance_status"
  fi
  # Retain offline checks before the lane's normal serving probes.
  stop_gateway
}

update_candidate() {
  last_update_restart_route=""
  local after_repair="${1:-0}"
  local expected_version="${3:-$candidate_version}"
  local update_json="$UPDATE_JSON" update_err="$UPDATE_ERR"
  local observation_root
  # The old parent need not join its child. A fresh directory keeps a late exit
  # or the recovery update from substituting another invocation's observation.
  observation_root="$(mktemp -d "$ARTIFACT_ROOT/update-observation.XXXXXX")"
  last_update_observation_root="$observation_root"
  if [ "$after_repair" != "1" ]; then
    initial_update_observation_root="$observation_root"
  fi
  if [ "$after_repair" = "1" ]; then
    update_json="$ARTIFACT_ROOT/recovery-update.json"
    update_err="$ARTIFACT_ROOT/recovery-update.err"
  fi
  local update_spec
  update_spec="${2:-}"
  if [ -z "$update_spec" ]; then
    update_spec="$(candidate_update_spec)"
  fi
  local selected_tarball
  if [ -n "${2:-}" ]; then
    selected_tarball="${update_spec#file:}"
  else
    prepare_candidate_tarball || return "$?"
    selected_tarball="$candidate_tarball"
  fi
  local candidate_identity="$observation_root/candidate-build.json"
  tar -xOf "$selected_tarball" package/dist/build-info.json >"$candidate_identity" || return "$?"
  local selector_update=0
  if [ "$after_repair" != "1" ] && [ -z "${2:-}" ] && extended_stable_selector_update "$expected_version"; then
    selector_update=1
    echo "Updating baseline $baseline_spec to extended-stable selector $expected_version"
  else
    echo "Updating baseline $baseline_spec to target $CANDIDATE_KIND:$update_spec ($expected_version)"
  fi
  local update_start=""
  local update_end=""
  local restart_route=""
  local previous_service_pid="" previous_systemctl_lines=0 verify_restart=0
  if [ "$UPDATE_RESTART_MODE" = "auto-auth" ] && {
    [ "$after_repair" = "1" ] ||
    [ "$SCENARIO" = "legacy-operator-state" ]
  }; then
    verify_restart=1
    previous_service_pid="$(cat "$SYSTEMCTL_SHIM_PID_FILE")"
    previous_systemctl_lines="$(wc -l <"$SYSTEMCTL_SHIM_LOG")"
  fi
  local update_args=(update --tag "$update_spec" --yes --json)
  local switch_to_stable=0
  # Shipped extended-stable updaters reject --tag until the operator switches channels.
  if candidate_requires_stable_channel "$expected_version"; then
    update_args+=(--channel stable)
    switch_to_stable=1
  fi
  local update_env=(
    env
    -u OPENCLAW_GATEWAY_TOKEN
    -u OPENCLAW_GATEWAY_PASSWORD
    -u OPENCLAW_ALLOW_ROOT
  )
  if [ "$selector_update" = "1" ]; then
    ensure_candidate_selector_registry || return "$?"
    # Keep the inferred extended-stable channel; the bare package name admits
    # the loopback registry to the old updater's selector lookup.
    update_args=(update --yes --json)
    update_env+=(OPENCLAW_UPDATE_PACKAGE_SPEC=openclaw)
  elif [[ "$update_spec" == file:* ]]; then
    update_env+=("OPENCLAW_UPDATE_PACKAGE_SPEC=$update_spec")
  fi
  # Historical updaters can restart before reporting denied capabilities.
  # Prove migrations first; only the current updater performs the auth restart.
  if [ "$verify_restart" != "1" ]; then
    update_args+=(--no-restart)
  else
    update_start="$(node -e "process.stdout.write(String(Date.now()))")"
  fi
  if [ "$ROOT_MANAGED_VPS" != "1" ]; then
    update_env+=(OPENCLAW_ALLOW_ROOT=1)
  fi
  local update_node_options="${NODE_OPTIONS:+$NODE_OPTIONS }--import=$PWD/scripts/e2e/lib/upgrade-survivor/diagnostics.mjs"
  if [ -n "${OPENCLAW_UPGRADE_SURVIVOR_NPM_REGISTRY:-}" ]; then
    update_node_options+=" --import=$PWD/scripts/e2e/lib/upgrade-survivor/plugin-registry-redirect.mjs"
  fi
  if [ "$SCENARIO" = "legacy-operator-state" ]; then
    update_node_options+=" --import=$PWD/scripts/e2e/lib/upgrade-survivor/session-archive-proof.mjs"
  fi
  if [ "$SCENARIO" = "custom-plugin-siblings" ]; then
    update_node_options+=" --import=$ARTIFACT_ROOT/sibling-refusal-preload.mjs"
  fi
  if [ "$SCENARIO" = "workshop-doctor-recovery" ]; then
    update_node_options+=" --import=$PWD/scripts/e2e/lib/upgrade-survivor/workshop-doctor-recovery.mjs"
    update_env+=("OPENCLAW_UPGRADE_SURVIVOR_WORKSHOP_STATE_DIR=$OPENCLAW_STATE_DIR")
    update_env+=("OPENCLAW_UPGRADE_SURVIVOR_WORKSHOP_LEGACY_FIXTURE=$ARTIFACT_ROOT/workshop-legacy-seeded.json")
  fi
  if [ "$SCENARIO" = "dreaming-cron-doctor" ]; then
    update_node_options+=" --import=$PWD/scripts/e2e/lib/upgrade-survivor/dreaming-cron.mjs"
    update_env+=("OPENCLAW_UPGRADE_SURVIVOR_DREAMING_CRON_FIXTURE=$ARTIFACT_ROOT/dreaming-cron-fixture.json")
  fi
  if [ "$SCENARIO" = "cron-owner-doctor" ]; then
    update_node_options+=" --import=$PWD/scripts/e2e/lib/upgrade-survivor/cron-owner-doctor.mjs"
    update_env+=("OPENCLAW_UPGRADE_SURVIVOR_CRON_OWNER_FIXTURE=$ARTIFACT_ROOT/cron-owner-fixture.json")
  fi
  if [ "$SCENARIO" = "legacy-operator-state" ] && [ "$UPDATE_RESTART_MODE" = "manual" ] &&
    { [ "${baseline_version:-}" = "2026.9.3" ] || [ "${baseline_version:-}" = "2026.9.4" ]; }; then
    update_node_options+=" --import=$PWD/scripts/e2e/lib/upgrade-survivor/legacy-operator-cron-history.mjs"
    update_env+=("OPENCLAW_UPGRADE_SURVIVOR_CRON_HISTORY_FIXTURE=$ARTIFACT_ROOT/legacy-operator-cron-history.json")
  fi
  update_env+=(
    "OPENCLAW_UPGRADE_SURVIVOR_ARTIFACT_ROOT=$observation_root"
    "NODE_OPTIONS=$update_node_options"
  )
  local serving_before=""
  if [ "${OPENCLAW_UPGRADE_SURVIVOR_PUBLISHED_BASELINE:-0}" = 1 ] &&
    [ "${SCENARIO:-}" = base ] && [ "$UPDATE_RESTART_MODE" = manual ]; then
    local serving_root
    serving_root="$(realpath "$(package_root)")" || return "$?"
    serving_before="${update_json}.serving-before"
    node scripts/e2e/lib/upgrade-survivor/first-hop-activation.mjs snapshot \
      "$serving_root" "$OPENCLAW_STATE_DIR" "$serving_before" || return "$?"
  fi
  local update_status=0
  local update_phase="${CURRENT_PHASE:-}"
  # Keep outer phase events unchanged; failed recovery exposes only fixed coordinates.
  if [ "$after_repair" = "1" ]; then
    CURRENT_PHASE="recovery-update-command"
  fi
  update_outcome="failed"
  if [ "$SCENARIO" = "recovery-cleanup" ]; then
    # Keep sampler output outside the old updater's JSON and join its process group.
    openclaw_e2e_maybe_timeout "$COMMAND_TIMEOUT" node scripts/e2e/lib/plugin-lifecycle-matrix/measure.mjs \
      "$ARTIFACT_ROOT/recovery-resources.tsv" update -- bash -c \
      'out="$1"; err="$2"; shift 2; exec "$@" >"$out" 2>"$err"' recovery-update \
      "$update_json" "$update_err" "${update_env[@]}" openclaw "${update_args[@]}" \
      >"$ARTIFACT_ROOT/recovery-update-metrics.log" 2>&1 || update_status=$?
  elif [ "$SCENARIO" = "legacy-operator-state" ] && [ "$after_repair" != "1" ]; then
    openclaw_e2e_maybe_timeout "$COMMAND_TIMEOUT" node scripts/e2e/lib/upgrade-survivor/update-timeout-diagnostics.mjs \
      -- "${update_env[@]}" openclaw "${update_args[@]}" >"$update_json" 2>"$update_err" || update_status=$?
  else
    openclaw_e2e_maybe_timeout "$COMMAND_TIMEOUT" "${update_env[@]}" openclaw "${update_args[@]}" >"$update_json" 2>"$update_err" || update_status=$?
  fi
  # The package swap can precede a failed Doctor. Observe installed bytes before
  # classifying the result; an unreadable package must not retain the baseline.
  installed_version="$(read_installed_version)" || installed_version=""
  update_exit_code="$update_status"
  if [ "$verify_restart" != 1 ] && [ "$update_status" -eq 0 ] && [ -s "$update_json" ] && has_pending_update_activation "$update_json"; then
    activate_pending_update "$update_json" "$expected_version" "$serving_before" "$candidate_identity" || return "$?"
    update_json="${update_json}.settled"
    installed_version="$(read_installed_version)" || return "$?"
  fi
  node -e 'const steps = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8")).steps ?? [];
    console.log(`update steps: ${steps.map((s) => `${s.name}=${Math.round(s.durationMs / 1000)}s`).join(", ")}`);' \
    "$update_json" >&3 2>/dev/null || true
  # A nonzero command never runs the JSON assertion and must not be labeled as one.
  if [ "$after_repair" = "1" ] && [ "$update_status" -eq 0 ]; then
    CURRENT_PHASE="recovery-update-result-assertion"
  fi
  if [ "$after_repair" != "1" ] && [ "$update_status" -le 1 ] && node scripts/e2e/lib/upgrade-survivor/assertions.mjs \
    assert-recoverable-update-json "$update_json" "$expected_version" "$observation_root" "$baseline_version" >"$ARTIFACT_ROOT/update-result-check.log" 2>&1; then
    update_repair_required="1"
    update_outcome="recoverable"
  elif [ "$update_status" -eq 0 ] && restart_route="$(node scripts/e2e/lib/upgrade-survivor/assertions.mjs \
    assert-successful-update-json "$update_json" "$expected_version" "$observation_root" "$verify_restart")"; then
    update_outcome="success"
  else
    echo "openclaw update failed before the recoverable post-core boundary" >&2
    if [ "$SCENARIO" = "dreaming-cron-doctor" ]; then
      node scripts/e2e/lib/upgrade-survivor/dreaming-cron.mjs \
        report-update-failure "$update_json" "$(package_root)" ||
        echo "Dreaming cron candidate Gateway startup diagnostics unavailable." >&2
    fi
    local validate_status=0
    openclaw_e2e_maybe_timeout "$COMMAND_TIMEOUT" openclaw config validate --json >"$POST_UPDATE_VALIDATE_JSON" 2>"$POST_UPDATE_VALIDATE_ERR" || validate_status=$?
    echo "post-update config validation probe status=$validate_status" >&2
    openclaw_e2e_print_log "$POST_UPDATE_VALIDATE_ERR" >&2 || true
    openclaw_e2e_print_log "$POST_UPDATE_VALIDATE_JSON" >&2 || true
    openclaw_e2e_print_log "$update_err" >&2 || true
    openclaw_e2e_print_log "$update_json" >&2 || true
    [ "$update_status" -ne 0 ] || update_status=1
    return "$update_status"
  fi
  if [ "$verify_restart" = "1" ]; then
    update_end="$(node -e "process.stdout.write(String(Date.now()))")"
    update_restart_seconds=$(((update_end - update_start + 999) / 1000))
    # Accepted plugin warnings do not waive this invocation's restart proof.
    if [ "$after_repair" = "1" ]; then
      CURRENT_PHASE="recovery-update-service-replacement"
    fi
    if [ "$restart_route" = "resident" ]; then
      # The launcher stays resident; the authenticated serving proof below
      # still exercises the new Gateway, not the npm frontend it replaced.
      systemctl --user is-active --quiet openclaw-gateway.service || return 1
      resident_install=1
      installed_version="$(read_installed_version)" || return "$?"
    else
      assert_update_restart_service_replaced "$previous_service_pid" "$previous_systemctl_lines" || return 1
    fi
    last_update_restart_route="$restart_route"
    update_restart_source="candidate-update"
    if [ "$SCENARIO" = "legacy-operator-state" ]; then
      update_restart_source="baseline-update"
    elif [ "$update_repair_required" = "1" ]; then
      update_restart_source="candidate-after-repair"
    elif [ "$expected_version" != "$candidate_version" ]; then
      update_restart_source="candidate-to-future"
    fi
  fi
  if [ "$after_repair" = "1" ]; then
    CURRENT_PHASE="recovery-update-version-match"
  fi
  if [ "$installed_version" != "$expected_version" ]; then
    echo "update did not leave the selected target installed: $installed_version (expected $expected_version)" >&2
    return 1
  fi
  serving_candidate_identity="$candidate_identity"
  if [ "$verify_restart" = "1" ]; then
    check_gateway_status "$observation_root/serving-status" || return "$?"
  fi
  if [ "$switch_to_stable" = "1" ]; then
    node --input-type=module - "$OPENCLAW_CONFIG_PATH" <<'NODE' || return "$?"
import assert from "node:assert/strict";
import fs from "node:fs";
const config = JSON.parse(fs.readFileSync(process.argv[2], "utf8"));
assert.equal(config.update?.channel, "stable", "update channel was not persisted as stable");
NODE
  fi
  CURRENT_PHASE="$update_phase"
}

assert_sibling_published_refusal() {
  local refusal_exit=0
  node scripts/e2e/lib/upgrade-survivor/custom-plugin-siblings.mjs arm-refusal "$(package_root)" || return "$?"
  update_candidate || refusal_exit=$?
  cp "$UPDATE_JSON" "$ARTIFACT_ROOT/sibling-refusal-update.json"
  cp "$UPDATE_ERR" "$ARTIFACT_ROOT/sibling-refusal-update.err"
  node scripts/e2e/lib/upgrade-survivor/custom-plugin-siblings.mjs assert-refusal \
    "$(package_root)" "$refusal_exit"
}

assert_workshop_published_refusal() {
  local damage_kind="${1:-catalog}"
  local refusal_exit=0
  update_candidate || refusal_exit=$?
  node scripts/e2e/lib/upgrade-survivor/workshop-doctor-recovery.mjs refusal \
    "$initial_update_observation_root" "$(package_root)" "$refusal_exit" "$damage_kind" || return "$?"
  if [ "$damage_kind" = "physical" ]; then
    cp "$UPDATE_JSON" "$ARTIFACT_ROOT/physical-baseline-update.json"
    cp "$UPDATE_ERR" "$ARTIFACT_ROOT/physical-baseline-update.err"
  fi
  update_outcome="refused-before-candidate"
}

run_workshop_doctor() {
  local stage="$1" log="$2"
  workshop_doctor_observation_root="$(mktemp -d "$ARTIFACT_ROOT/workshop-$stage-doctor.XXXXXX")"
  local doctor_node_options="${NODE_OPTIONS:+$NODE_OPTIONS }--import=$PWD/scripts/e2e/lib/upgrade-survivor/diagnostics.mjs --import=$PWD/scripts/e2e/lib/upgrade-survivor/workshop-doctor-recovery.mjs"
  openclaw_e2e_maybe_timeout "$COMMAND_TIMEOUT" env -u OPENCLAW_UPDATE_IN_PROGRESS \
    "OPENCLAW_UPGRADE_SURVIVOR_WORKSHOP_STATE_DIR=$OPENCLAW_STATE_DIR" \
    "OPENCLAW_UPGRADE_SURVIVOR_WORKSHOP_LEGACY_FIXTURE=$ARTIFACT_ROOT/workshop-legacy-seeded.json" \
    "OPENCLAW_UPGRADE_SURVIVOR_ARTIFACT_ROOT=$workshop_doctor_observation_root" \
    "NODE_OPTIONS=$doctor_node_options" \
    openclaw doctor --fix --non-interactive >"$log" 2>&1
}

replace_historical_mobile_pairing_candidate() {
  local update_spec
  update_spec="$(candidate_update_spec)"
  local live_package
  live_package="$(package_root)"
  local npm_prefix
  npm_prefix="$(dirname "$(dirname "$(dirname "$live_package")")")"
  local install_status=0

  if [ "$live_package" != "$npm_prefix/lib/node_modules/openclaw" ]; then
    echo "historical package replacement could not derive the npm prefix" >&2
    return 1
  fi
  echo "Replacing baseline $baseline_spec with candidate $CANDIDATE_KIND:$update_spec through npm without updater or Doctor"
  openclaw_e2e_maybe_timeout "${OPENCLAW_E2E_NPM_INSTALL_TIMEOUT:-600s}" \
    npm install -g --prefix "$npm_prefix" "$update_spec" --no-fund --no-audit \
    >"$UPDATE_ERR" 2>&1 || install_status=$?
  if [ "$install_status" -ne 0 ]; then
    echo "historical mobile pairing package replacement failed" >&2
    openclaw_e2e_print_log "$UPDATE_ERR" >&2
    return "$install_status"
  fi

  installed_version="$(read_installed_version)"
  if [ "$installed_version" != "$candidate_version" ]; then
    echo "historical package replacement did not leave the candidate installed: $installed_version" >&2
    return 1
  fi
  UPDATE_BEFORE_VERSION="$baseline_version" \
    UPDATE_AFTER_VERSION="$installed_version" \
    node <<'NODE' >"$UPDATE_JSON"
const result = {
  status: "ok",
  mode: "historical-package-replacement",
  before: { version: process.env.UPDATE_BEFORE_VERSION },
  after: { version: process.env.UPDATE_AFTER_VERSION },
  updaterRun: false,
  doctorRun: false,
};
process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
NODE
  chmod 600 "$UPDATE_JSON" "$UPDATE_ERR"
}

update_candidate_for_install_mode() {
  case "$candidate_install_mode" in
    updater)
      update_candidate
      ;;
    historical-package-replacement)
      replace_historical_mobile_pairing_candidate
      ;;
    *)
      echo "unknown candidate install mode: $candidate_install_mode" >&2
      return 1
      ;;
  esac
}

assert_historical_package_replacement_prestart() {
  CONFIG_PATH="$OPENCLAW_CONFIG_PATH" \
    UPDATE_PATH="$UPDATE_JSON" \
    EVIDENCE_PATH="$HISTORICAL_PACKAGE_REPLACEMENT_EVIDENCE" \
    BASELINE_VERSION="$baseline_version" \
    CANDIDATE_VERSION="$candidate_version" \
    node <<'NODE'
const fs = require("node:fs");
const config = JSON.parse(fs.readFileSync(process.env.CONFIG_PATH, "utf8"));
const update = JSON.parse(fs.readFileSync(process.env.UPDATE_PATH, "utf8"));
if (
  update.status !== "ok" ||
  update.mode !== "historical-package-replacement" ||
  update.updaterRun !== false ||
  update.doctorRun !== false
) {
  throw new Error("historical package replacement evidence changed");
}
if (!Object.hasOwn(config.meta ?? {}, "lastTouchedAt")) {
  throw new Error("historical package replacement did not preserve the baseline metadata defect");
}
const evidence = {
  mode: "historical-package-replacement",
  baselineVersion: process.env.BASELINE_VERSION,
  candidateVersion: process.env.CANDIDATE_VERSION,
  updaterRun: false,
  doctorRunBeforeCandidateStart: false,
  legacyLastTouchedAtPresentBeforeCandidateStart: true,
  legacyLastTouchedAtPresentAfterCandidateStart: null,
  candidateStartupRepairObserved: null,
};
fs.writeFileSync(process.env.EVIDENCE_PATH, `${JSON.stringify(evidence, null, 2)}\n`, {
  mode: 0o600,
});
fs.chmodSync(process.env.EVIDENCE_PATH, 0o600);
NODE
}

assert_historical_package_replacement_startup_repair() {
  CONFIG_PATH="$OPENCLAW_CONFIG_PATH" \
    EVIDENCE_PATH="$HISTORICAL_PACKAGE_REPLACEMENT_EVIDENCE" \
    node <<'NODE'
const fs = require("node:fs");
const config = JSON.parse(fs.readFileSync(process.env.CONFIG_PATH, "utf8"));
if (Object.hasOwn(config.meta ?? {}, "lastTouchedAt")) {
  throw new Error("candidate startup did not repair retired meta.lastTouchedAt");
}
const evidence = JSON.parse(fs.readFileSync(process.env.EVIDENCE_PATH, "utf8"));
evidence.legacyLastTouchedAtPresentAfterCandidateStart = false;
evidence.candidateStartupRepairObserved = true;
fs.writeFileSync(process.env.EVIDENCE_PATH, `${JSON.stringify(evidence, null, 2)}\n`, {
  mode: 0o600,
});
fs.chmodSync(process.env.EVIDENCE_PATH, 0o600);
NODE
  assert_survival || return "$?"
}

assert_root_managed_vps_cli_usable() {
  if [ "$ROOT_MANAGED_VPS" != "1" ]; then
    return 0
  fi
  local root_cli_env=(
    env
    -u OPENCLAW_GATEWAY_TOKEN
    -u OPENCLAW_GATEWAY_PASSWORD
    -u OPENCLAW_ALLOW_ROOT
  )
  openclaw_e2e_maybe_timeout "$COMMAND_TIMEOUT" "${root_cli_env[@]}" openclaw config file >"$ARTIFACT_ROOT/root-vps-config-file.out" 2>"$ARTIFACT_ROOT/root-vps-config-file.err"
  openclaw_e2e_maybe_timeout "$COMMAND_TIMEOUT" "${root_cli_env[@]}" openclaw plugins >"$ARTIFACT_ROOT/root-vps-plugins.out" 2>"$ARTIFACT_ROOT/root-vps-plugins.err"
}

run_doctor() {
  if ! openclaw_e2e_maybe_timeout "$COMMAND_TIMEOUT" openclaw doctor --fix --non-interactive >"$DOCTOR_LOG" 2>&1; then
    echo "openclaw doctor failed" >&2
    openclaw_e2e_print_log "$DOCTOR_LOG" >&2
    return 1
  fi
}

prepare_restart_inference() {
  if [ "$LIVE_ENABLED" = "1" ] && [[ "$LIVE_MODEL_ROWS" == *$'\topenai\t'* ]]; then
    export OPENAI_API_KEY="$LIVE_OPENAI_API_KEY"
    restart_inference="live-openai"
    return 0
  fi
  restart_mock_pid="$(MOCK_REQUEST_LOG="$ARTIFACT_ROOT/restart-model-requests.jsonl" \
    openclaw_e2e_start_mock_openai 44213 "$ARTIFACT_ROOT/restart-model.log")" || return "$?"
  openclaw_e2e_wait_mock_openai 44213 || return "$?"
  node scripts/e2e/lib/release-scenarios/assertions.mjs configure-mock-openai 44213 || return "$?"
  if [ "$SCENARIO" = "base" ] && [ "$LIVE_ENABLED" = "0" ]; then
    # The first hop already proved the Anthropic config survives. This OpenAI-only
    # restart must not send the fake Anthropic credential to its public catalog.
    openclaw_e2e_maybe_timeout "$COMMAND_TIMEOUT" openclaw config set \
      plugins.entries.anthropic.enabled false --strict-json || return "$?"
  fi
  restart_inference="mock-openai"
}

prepare_restart_plugin_release_selectors() {
  local selector="latest" package_rows package_name
  [ "$OPENCLAW_UPGRADE_SURVIVOR_UPDATE_CHANNEL" != "beta" ] || selector="beta"
  package_rows="$(node --input-type=module - "${OPENCLAW_PREPUBLISH_PLUGIN_REGISTRY_DIR:?managed restart requires the candidate plugin registry}" "$candidate_version" <<'NODE'
import fs from "node:fs";
import path from "node:path";
import { readPluginInstallRecords } from "./scripts/e2e/lib/plugin-index-sqlite.mjs";
const [root, version] = process.argv.slice(2);
const manifest = JSON.parse(fs.readFileSync(path.join(root, "prepublish-plugin-registry.json"), "utf8"));
const published = new Set(manifest.packages.map((entry) => entry.name));
for (const record of Object.values(readPluginInstallRecords())) {
  const name = record.source === "npm" ? record.resolvedName : undefined;
  if (
    typeof name === "string" &&
    published.has(name) &&
    (record.resolvedVersion ?? record.version) === version &&
    record.spec === `${name}@${version}`
  ) {
    process.stdout.write(`${name}\n`);
  }
}
NODE
  )" || return "$?"
  while IFS= read -r package_name; do
    [ -n "$package_name" ] || continue
    # The first candidate update can persist a generated exact cohort target. Restore
    # its release-line intent before the synthetic future hop so this restart lane
    # tests managed cohort convergence instead of the operator-pin retention policy.
    openclaw_e2e_fixture_plugin_command openclaw -- \
      plugins update "$package_name@$selector" || return "$?"
  done <<<"$package_rows"
}

prepare_restart_fixture() {
  prepare_candidate_tarball || return "$?"
  local fixture_dir fixture_package plugin_rows package_name plugin_source plugin_id plugin_phase
  local registry_args=()
  fixture_dir="$(mktemp -d "$RUNTIME_ROOT/restart-fixture.XXXXXX")" || return "$?"
  fixture_package="$fixture_dir/future.tgz"
  phase prepare-restart-package openclaw_e2e_maybe_timeout "$COMMAND_TIMEOUT" \
    node scripts/e2e/lib/update-first-hop-package-fixtures.mjs future-tarball \
    "$candidate_tarball" "$fixture_package" >"$fixture_dir/receipt.json" || return "$?"
  restart_fixture_version="$(node -p 'require(process.argv[1]).targetVersion' "$fixture_dir/receipt.json")" || return "$?"
  restart_plugin_fixture_dir="$fixture_dir"
  # Keep the full inventory here; duplicating it can exceed the summary input cap.
  mv "$fixture_dir/receipt.json" "$ARTIFACT_ROOT/restart-fixture.json" || return "$?"
  restart_fixture_package="$fixture_package"
  plugin_rows="$(node --input-type=module - "${OPENCLAW_PREPUBLISH_PLUGIN_REGISTRY_DIR:?managed restart requires the candidate plugin registry}" "$candidate_version" <<'NODE'
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { readPluginInstallRecords } from "./scripts/e2e/lib/plugin-index-sqlite.mjs";
const [root, version] = process.argv.slice(2);
const manifest = JSON.parse(fs.readFileSync(path.join(root, "prepublish-plugin-registry.json"), "utf8"));
const names = new Set(Object.values(readPluginInstallRecords())
  .filter((record) => record.source === "npm")
  .map((record) => record.resolvedName));
names.add("@openclaw/codex");
const entries = manifest.packages.filter((item) => names.has(item.name) && item.name.startsWith("@openclaw/") && item.version === version);
if (!entries.some((entry) => entry.name === "@openclaw/codex")) {
  throw new Error("Sealed candidate registry is missing its matching Codex runtime");
}
for (const entry of entries) {
  const file = path.resolve(root, entry.tarball);
  if (crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex") !== entry.sha256) {
    throw new Error("Candidate plugin artifact digest differs from the sealed registry: " + entry.name);
  }
  process.stdout.write(entry.name + "\t" + file + "\n");
}
NODE
  )" || return "$?"
  while IFS=$'\t' read -r package_name plugin_source; do
    plugin_id="${package_name#@openclaw/}"
    plugin_phase="prepare-restart-plugin-$plugin_id"
    [ "$plugin_id" != codex ] || plugin_phase=prepare-restart-runtime
    phase "$plugin_phase" openclaw_e2e_maybe_timeout "$COMMAND_TIMEOUT" \
      node scripts/e2e/lib/update-first-hop-package-fixtures.mjs future-plugin-tarball \
      "$plugin_source" "$fixture_dir/$plugin_id.tgz" >"$ARTIFACT_ROOT/restart-$plugin_id-fixture.json" || return "$?"
    registry_args+=("$package_name" "$restart_fixture_version" "$fixture_dir/$plugin_id.tgz")
    if [ "$plugin_id" = codex ]; then
      mv "$ARTIFACT_ROOT/restart-codex-fixture.json" "$ARTIFACT_ROOT/restart-runtime-fixture.json" || return "$?"
      restart_runtime_evidence="$ARTIFACT_ROOT/restart-runtime-fixture.json"
    fi
  done <<<"$plugin_rows"
  # Installed official plugins, not just the runtime, follow the synthetic host
  # cohort. Keep the sealed candidate bytes and deliberately absent packages intact.
  OPENCLAW_NPM_REGISTRY_UPSTREAM="$NPM_CONFIG_REGISTRY" \
    OPENCLAW_NPM_REGISTRY_DIST_TAGS="beta=$restart_fixture_version,latest=$restart_fixture_version" \
    openclaw_prepublish_plugin_registry_start \
      "$OPENCLAW_PREPUBLISH_PLUGIN_REGISTRY_DIR" \
      "${OPENCLAW_DOCKER_E2E_SELECTED_SHA:-}" "$candidate_version" \
      "${OPENCLAW_PREPUBLISH_PLUGIN_REGISTRY_MANIFEST_SHA256:-}" \
      "$fixture_dir/registry" restart_registry_pid \
      "${registry_args[@]}" || return "$?"
  # Product diagnostics deliberately resolve official packages from public npm.
  # Project those reads onto this survivor-only synthetic future cohort without
  # weakening the production registry trust boundary.
  export OPENCLAW_UPGRADE_SURVIVOR_NPM_REGISTRY="$NPM_CONFIG_REGISTRY"
}

repair_update_restart_auth() {
  [ "$SCENARIO" = "legacy-operator-state" ] && return 0
  if [ "$UPDATE_RESTART_MODE" = "auto-auth" ]; then
    local membership_mode="${OPENCLAW_FROZEN_UPGRADE_SURVIVOR_MEMBERSHIP_MODE:-absent}"
    case "$membership_mode" in
      native | absent) ;;
      *) echo "invalid selected service membership mode: $membership_mode" >&2; return 2 ;;
    esac
    # Standalone Doctor may have started the service after the first update.
    phase stop-recovery-service stop_update_restart_probe_gateway "$COMMAND_TIMEOUT" || return "$?"
    # Historical preservation has already passed. This separate current-runtime
    # update needs a configured inference route for its real serving receipt.
    phase prepare-restart-inference prepare_restart_inference || return "$?"
    phase prepare-restart-plugin-selectors prepare_restart_plugin_release_selectors || return "$?"
    phase prepare-restart-fixture prepare_restart_fixture || return "$?"
    # New targets exercise absent containment and its warning. Frozen cuts
    # without that contract retain their original native-contained recovery.
    phase prepare-restart-manager install_update_restart_systemctl_shim "$membership_mode" || return "$?"
    # Start is preparation only. The following updater must replace this exact
    # supervisor itself; its existing replacement and auth assertions remain required.
    phase prepare-recovery-service run_update_restart_probe_gateway start 18789 "$COMMAND_TIMEOUT"
    local preparation_status=$?
    [ "$preparation_status" -eq 0 ] || return "$preparation_status"
    local STATUS_JSON="$ARTIFACT_ROOT/prepared-status.json" STATUS_ERR="$ARTIFACT_ROOT/prepared-status.err"
    phase prepared-gateway-auth check_gateway_status
    local auth_status=$?
    [ "$auth_status" -eq 0 ] || return "$auth_status"
    phase recovery-update-restart update_candidate 1 "file:$restart_fixture_package" "$restart_fixture_version"
    local recovery_status=$?
    [ "$recovery_status" -eq 0 ] || return "$recovery_status"
    if [ "${last_update_restart_route:-}" = resident ]; then
      # A resident Gateway finishes the core run before its watcher records plugin
      # maintenance; the plugin assertions below read that terminal result.
      phase await-recovery-plugin-maintenance await_resident_plugin_maintenance \
        recovery "$ARTIFACT_ROOT/recovery-update.json" openclaw || return "$?"
    fi
    if [ "$membership_mode" = absent ] && [ "${last_update_restart_route:-}" != resident ]; then
      phase recovery-membership-warning assert_managed_membership_warning || return "$?"
    fi
    if [ "$SCENARIO" != "watchos-direct-node" ] && [ "$SCENARIO" != "mobile-pairing-reconnect" ]; then
      phase assert-restart-serving-turn node scripts/e2e/lib/upgrade-survivor/assertions.mjs \
        assert-restart-serving-turn "$ARTIFACT_ROOT/restart-serving-turn.json" || return "$?"
      survival_assert_stage="post-inference"
    fi
    assert_survival || return "$?"
    if [ "$update_repair_required" = "1" ]; then
      node scripts/e2e/lib/upgrade-survivor/assertions.mjs \
        assert-recovered-plugin-installs "$UPDATE_JSON" "$candidate_version" "$initial_update_observation_root" "$baseline_version"
    fi
  fi
}

await_resident_plugin_maintenance() {
  local hop="$1" receipt="$2" state
  shift 2
  local status_json="$ARTIFACT_ROOT/$hop-plugin-status.json"
  local deadline=$((SECONDS + ${RECOVERY_PLUGIN_MAINTENANCE_TIMEOUT_SECONDS:-720}))
  while :; do
    state=pending
    if openclaw_e2e_maybe_timeout "$COMMAND_TIMEOUT" "$@" update status --json \
      >"$status_json" 2>"$ARTIFACT_ROOT/$hop-plugin-status.err"; then
      state="$(node --input-type=module - "$receipt" "$status_json" <<'NODE'
import fs from "node:fs";
const read = (file) => {
  const text = fs.readFileSync(file, "utf8");
  return JSON.parse(text.slice(text.indexOf("{")));
};
const { runId } = read(process.argv[2]);
if (!runId) throw new Error("update receipt has no runId");
let status;
try {
  status = read(process.argv[3]);
} catch {
  process.stdout.write("pending");
  process.exit(0);
}
const step = status.lastRun?.runId === runId
  ? status.lastRun.steps?.find((entry) => entry.step === "plugins")
  : undefined;
if (step?.detail) console.error(`resident plugin maintenance: ${step.detail}`);
process.stdout.write(step?.status === "completed" || step?.status === "failed" ? step.status : "pending");
NODE
)" || return "$?"
    fi
    case "$state" in
      completed) return 0 ;;
      failed)
        echo "Resident plugin maintenance failed for the $hop update" >&2
        return 1
        ;;
    esac
    if [ "$SECONDS" -ge "$deadline" ]; then
      echo "Resident plugin maintenance did not finish for the $hop update" >&2
      openclaw_e2e_print_log "$status_json" >&2
      return 1
    fi
    sleep 1
  done
}

assert_managed_membership_warning() {
  openclaw_e2e_maybe_timeout "$COMMAND_TIMEOUT" openclaw update status --json \
    >"$ARTIFACT_ROOT/recovery-update-status.json" 2>"$ARTIFACT_ROOT/recovery-update-status.err" || return "$?"
  node --input-type=module - "$ARTIFACT_ROOT/recovery-update.json" "$ARTIFACT_ROOT/recovery-update-status.json" <<'NODE'
import assert from "node:assert/strict";
import fs from "node:fs";
const read = (file) => {
  const text = fs.readFileSync(file, "utf8");
  return JSON.parse(text.slice(text.indexOf("{")));
};
const result = read(process.argv[2]);
const status = read(process.argv[3]);
const message = "Service membership unverifiable on this host; using managed stop/update/start.";
assert.equal(result.status, "ok");
assert(result.steps.some((step) => step.name === "managed-service-membership" &&
  step.exitCode === 0 && step.advisory?.kind === "recoverable-maintenance" && step.advisory.message === message));
assert.equal(status.lastRun?.runId, result.runId);
assert(status.lastRun.steps.some((step) => step.step === "warning:managed-service-membership" &&
  step.status === "completed" && step.detail === message));
console.log(JSON.stringify({ runId: result.runId, status: result.status, membershipWarning: message }));
NODE
}

repair_fixture_plugin_consent() {
  if [ "$update_repair_required" = "1" ]; then
    # Migration assertions run first: explicit fixture consent must not conceal a
    # broken doctor migration. The candidate owns staged-artifact acceptance.
    if ! openclaw_e2e_maybe_timeout "$COMMAND_TIMEOUT" openclaw update repair \
      --accept-capabilities --yes --no-restart --json >"$REPAIR_JSON" 2>"$ARTIFACT_ROOT/repair.err"; then
      echo "openclaw update repair failed" >&2
      openclaw_e2e_print_log "$ARTIFACT_ROOT/repair.err" >&2
      openclaw_e2e_print_log "$REPAIR_JSON" >&2
      return 1
    fi
    node scripts/e2e/lib/upgrade-survivor/assertions.mjs assert-repair-json "$REPAIR_JSON" || return "$?"
    node scripts/e2e/lib/upgrade-survivor/assertions.mjs \
      assert-recovered-plugin-installs "$UPDATE_JSON" "$candidate_version" "$initial_update_observation_root" "$baseline_version" || return "$?"
    assert_survival || return "$?"
  fi
  repair_update_restart_auth || return "$?"
  if [ -n "${OPENCLAW_CLAWHUB_URL:-}" ]; then
    if [ "$UPDATE_RESTART_MODE" = "auto-auth" ] && [ "$SCENARIO" != "legacy-operator-state" ]; then
      phase assert-prepublish-recovery-requests \
        assert_prepublish_plugin_install 0 "$restart_fixture_version" "$restart_plugin_fixture_dir" || return "$?"
    else
      phase assert-prepublish-recovery-requests assert_prepublish_plugin_install
    fi
  fi
}

assert_volume_idempotence() {
  local started_at
  idempotence_budget_seconds="$(node scripts/e2e/lib/upgrade-survivor/assertions.mjs \
    volume-doctor-budget "$ARTIFACT_ROOT/volume-doctor-budget.json")" || return "$?"
  started_at="$(date +%s)"
  if ! openclaw_e2e_maybe_timeout "$COMMAND_TIMEOUT" openclaw doctor --fix --non-interactive >>"$DOCTOR_LOG" 2>&1; then
    echo "openclaw idempotence doctor failed" >&2
    openclaw_e2e_print_log "$DOCTOR_LOG" >&2
    return 1
  fi
  idempotence_seconds=$(($(date +%s) - started_at))
  echo "SQLite volume idempotence doctor completed in ${idempotence_seconds}s (budget ${idempotence_budget_seconds}s)."
  if [ "$idempotence_seconds" -gt "$idempotence_budget_seconds" ]; then
    node scripts/lib/check-limits.mts scripts/e2e/lib/upgrade-survivor/run.sh "Upgrade idempotence budget" "SQLite volume idempotence exceeded budget: ${idempotence_seconds}s > ${idempotence_budget_seconds}s" || return "$?"
  fi
  OPENCLAW_UPGRADE_SURVIVOR_ASSERT_STAGE="$survival_assert_stage" \
    node scripts/e2e/lib/upgrade-survivor/assertions.mjs assert-state
}

validate_post_doctor_config() {
  if ! openclaw_e2e_maybe_timeout "$COMMAND_TIMEOUT" openclaw config validate >>"$DOCTOR_LOG" 2>&1; then
    echo "post-doctor config validation failed" >&2
    openclaw_e2e_print_log "$DOCTOR_LOG" >&2
    return 1
  fi
}

assert_survival() {
  node scripts/e2e/lib/upgrade-survivor/assertions.mjs assert-exec-approvals || return "$?"
  node scripts/e2e/lib/upgrade-survivor/assertions.mjs assert-config || return "$?"
  OPENCLAW_UPGRADE_SURVIVOR_ASSERT_STAGE="$survival_assert_stage" \
    node scripts/e2e/lib/upgrade-survivor/assertions.mjs assert-state || return "$?"
  installed_version="$(read_installed_version "${last_update_restart_route:-}")" || return "$?"
  if [ "$baseline_version" = "2026.9.2" ] && [ "$candidate_version" = "2026.9.3" ]; then
    local expected_state_schema
    if [ "$CANDIDATE_KIND" = "tarball" ]; then
      expected_state_schema="$(node --input-type=module - "$candidate_contract" "$candidate_version" <<'NODE'
import assert from "node:assert/strict";
const contract = JSON.parse(process.argv[2]);
assert.equal(contract.version, process.argv[3], "schema contract belongs to another candidate");
process.stdout.write(String(contract.stateSchemaVersion));
NODE
)" || return "$?"
    else
      # Published openclaw@2026.9.3 declares state schema 16.
      expected_state_schema=16
    fi
    node scripts/e2e/lib/external-package-transition.mjs schema "$expected_state_schema" \
      >"$ARTIFACT_ROOT/schema-after-update.json" || return "$?"
  fi
  local expected_version="${restart_fixture_version:-$candidate_version}"
  if [ "$installed_version" != "$expected_version" ]; then
    echo "selected package version mismatch: expected $expected_version, got $installed_version" >&2
    return 1
  fi
}

probe_gateway_endpoint() {
  local path="$1"
  local expect_kind="$2"
  local out_file="$3"
  shift 3
  local start_epoch
  local end_epoch
  local gateway_http_url="http://127.0.0.1:18789"
  if [ "${SCENARIO:-}" = "watchos-direct-node" ]; then
    gateway_http_url="$WATCH_GATEWAY_HTTP_URL"
  fi
  local args=(
    --base-url "$gateway_http_url"
    --path "$path"
    --expect "$expect_kind"
    "$@"
  )
  if [ -n "${OPENCLAW_UPGRADE_SURVIVOR_READYZ_ALLOW_FAILING:-}" ]; then
    args+=(--allow-failing "$OPENCLAW_UPGRADE_SURVIVOR_READYZ_ALLOW_FAILING")
  fi
  if [ "${OPENCLAW_UPGRADE_SURVIVOR_READYZ_ALLOW_DEGRADED:-}" = "1" ]; then
    args+=(--allow-degraded-ready)
  fi
  args+=(--out "$out_file")
  start_epoch="$(node -e "process.stdout.write(String(Date.now()))")"
  # Command substitution does not inherit errexit; preserve the probe failure.
  node scripts/e2e/lib/upgrade-survivor/probe-gateway.mjs "${args[@]}" || return "$?"
  end_epoch="$(node -e "process.stdout.write(String(Date.now()))")"
  printf '%s\n' "$(((end_epoch - start_epoch + 999) / 1000))"
}

start_gateway() {
  local port=18789
  local budget
  budget="$(openclaw_e2e_read_positive_int_env OPENCLAW_UPGRADE_SURVIVOR_START_BUDGET_SECONDS 300)" || return "$?"
  local start_epoch
  local ready_epoch
  start_epoch="$(node -e "process.stdout.write(String(Date.now()))")" || return "$?"
  local cli=(openclaw)
  if [ "${resident_install:-0}" = 1 ]; then
    cli=(node "$OPENCLAW_STATE_DIR/git-install/openclaw-launcher.mjs")
  fi
  env -u OPENCLAW_GATEWAY_TOKEN -u OPENCLAW_GATEWAY_PASSWORD OPENCLAW_GATEWAY_STARTUP_TRACE=1 \
    "${cli[@]}" gateway --port "$port" --bind loopback --allow-unconfigured >"$GATEWAY_LOG" 2>&1 &
  gateway_pid="$!"
  local readiness_mode="strict"
  if [ "${SCENARIO:-}" = "watchos-direct-node" ]; then
    readiness_mode="legacy-ready-log-ok"
  fi
  openclaw_e2e_wait_gateway_ready "$gateway_pid" "$GATEWAY_LOG" "$((10#$budget * 4))" "$port" "$readiness_mode" || return "$?"
  ready_epoch="$(node -e "process.stdout.write(String(Date.now()))")" || return "$?"
  if [ -n "$serving_candidate_identity" ] && [ "$SCENARIO" != "cron-requester-admission" ]; then
    check_gateway_status "$ARTIFACT_ROOT/${CURRENT_PHASE:-gateway-start}-serving" || return "$?"
  fi
  start_seconds=$(((ready_epoch - start_epoch + 999) / 1000))
  if [ "$start_seconds" -gt "$budget" ]; then
    if ! node scripts/lib/check-limits.mts scripts/e2e/lib/upgrade-survivor/run.sh "Upgrade startup budget" "gateway startup exceeded survivor budget: ${start_seconds}s > ${budget}s"; then
      openclaw_e2e_print_log "$GATEWAY_LOG" >&2
      return 1
    fi
  fi
}

ensure_gateway_started() {
  if [ "$UPDATE_RESTART_MODE" = "auto-auth" ]; then
    return 0
  fi
  start_gateway
}

check_gateway_probes() {
  healthz_seconds="$(probe_gateway_endpoint /healthz live "$HEALTHZ_JSON")"
  readyz_seconds="$(probe_gateway_endpoint /readyz ready "$READYZ_JSON")"
}

check_gateway_status() {
  if [ -n "${1:-}" ]; then
    local STATUS_JSON="$1.json" STATUS_ERR="$1.err"
  fi
  local port=18789
  local gateway_ws_url="ws://127.0.0.1:$port"
  if [ "${SCENARIO:-}" = "watchos-direct-node" ]; then
    gateway_ws_url="$WATCH_GATEWAY_WS_URL"
  fi
  local budget
  budget="$(openclaw_e2e_read_positive_int_env OPENCLAW_UPGRADE_SURVIVOR_STATUS_BUDGET_SECONDS 30)"
  local status_start
  local status_end
  status_start="$(node -e "process.stdout.write(String(Date.now()))")"
  local auth_args=(--token "$GATEWAY_AUTH_TOKEN_REF")
  if [ "$SCENARIO" = "mobile-pairing-reconnect" ]; then
    auth_args=(--password "$GATEWAY_AUTH_PASSWORD_REF")
  fi
  if ! openclaw_e2e_maybe_timeout "$COMMAND_TIMEOUT" openclaw gateway status --url "$gateway_ws_url" "${auth_args[@]}" --require-rpc --timeout 30000 --json >"$STATUS_JSON" 2>"$STATUS_ERR"; then
    echo "gateway status failed" >&2
    openclaw_e2e_print_log "$STATUS_ERR" >&2
    openclaw_e2e_print_log "$GATEWAY_LOG" >&2
    return 1
  fi
  status_end="$(node -e "process.stdout.write(String(Date.now()))")"
  status_seconds=$(((status_end - status_start + 999) / 1000))
  if [ "$status_seconds" -gt "$budget" ]; then
    if ! node scripts/lib/check-limits.mts scripts/e2e/lib/upgrade-survivor/run.sh "Upgrade status budget" "gateway status exceeded survivor budget: ${status_seconds}s > ${budget}s"; then
      openclaw_e2e_print_log "$STATUS_JSON" >&2
      return 1
    fi
  fi
  local trial_file=""
  if [ "${resident_install:-0}" = 1 ]; then
    trial_file="$OPENCLAW_STATE_DIR/git-install/releases/.trial"
  fi
  node scripts/e2e/lib/upgrade-survivor/assertions.mjs assert-status-json "$STATUS_JSON" "$serving_candidate_identity" "$trial_file"
}

run_live_models() {
  local marker="OPENCLAW_UPGRADE_SURVIVOR_LIVE_OK"
  local model provider key_env artifact timeout_seconds started ended turn_status failed=0
  timeout_seconds="$(
    openclaw_e2e_read_positive_int_env OPENCLAW_UPGRADE_SURVIVOR_LIVE_OPENAI_TIMEOUT_SECONDS 180
  )"
  stop_gateway
  while IFS=$'\t' read -r model provider key_env artifact; do
    turn_status=0
    started="$(node -e 'process.stdout.write(String(Date.now()))')"
    (
      unset OPENCLAW_SKIP_PROVIDERS
      case "$provider" in
        openai) export OPENAI_API_KEY="$LIVE_OPENAI_API_KEY" ;;
        anthropic) export ANTHROPIC_API_KEY="$LIVE_ANTHROPIC_API_KEY" ;;
        google) export GEMINI_API_KEY="$LIVE_GEMINI_API_KEY" ;;
      esac
      openclaw_e2e_maybe_timeout "${timeout_seconds}s" \
        openclaw agent \
        --local \
        --agent main \
        --session-id "upgrade-survivor-$artifact" \
        --model "$model" \
        --message "Reply with exactly $marker and no other text." \
        --timeout "$timeout_seconds" \
        --json
    ) >"$ARTIFACT_ROOT/$artifact.json" 2>"$ARTIFACT_ROOT/$artifact.err" || turn_status=$?
    ended="$(node -e 'process.stdout.write(String(Date.now()))')"
    if [ "$turn_status" -eq 0 ]; then
      node --input-type=module - "$marker" "$ARTIFACT_ROOT/$artifact.json" <<'NODE' || turn_status=$?
import { assertAgentReplyContainsMarker } from "./scripts/e2e/lib/agent-turn-output.mjs";
assertAgentReplyContainsMarker(process.argv[2], process.argv[3]);
NODE
    fi
    node scripts/e2e/lib/upgrade-survivor/live-models.mjs record \
      "$LIVE_MODELS_JSON" "$artifact" "$turn_status" "$((ended - started))"
    if [ "$turn_status" -ne 0 ]; then
      echo "live survivor turn failed for $model (exit $turn_status)" >&2
      openclaw_e2e_print_log "$ARTIFACT_ROOT/$artifact.err" >&2
      openclaw_e2e_print_log "$ARTIFACT_ROOT/$artifact.json" >&2
      [ "$failed" -ne 0 ] || failed="$turn_status"
    fi
  done <<<"$LIVE_MODEL_ROWS"
  return "$failed"
}

prepare_worker_cell_package() {
  node scripts/e2e/lib/upgrade-survivor/worker-cell-package.mjs candidate "$(package_root)" "$CANDIDATE_SPEC" \
    "$ARTIFACT_ROOT/baseline-package-identity.json"
  OPENCLAW_UPGRADE_SURVIVOR_CANDIDATE_COMMIT="$(node -e \
    'process.stdout.write(JSON.parse(require("node:fs").readFileSync(process.argv[1], "utf8")).buildInfo.commit)' \
    "$ARTIFACT_ROOT/candidate-package-identity.json")"
  export OPENCLAW_UPGRADE_SURVIVOR_CANDIDATE_COMMIT
}

assert_worker_cell_update() {
  if [ "$update_outcome" != "success" ] || [ "$update_repair_required" != "0" ]; then
    echo "$SCENARIO requires successful original-driver update without follow-up repair" >&2
    return 1
  fi
  node scripts/e2e/lib/upgrade-survivor/worker-cell-package.mjs installed "$(package_root)" "$CANDIDATE_SPEC"
}

run_projects_doctor() {
  local stage="$1"
  openclaw_e2e_maybe_timeout "$COMMAND_TIMEOUT" env \
    -u OPENCLAW_UPDATE_IN_PROGRESS \
    -u OPENCLAW_UPDATE_POST_CORE_CONVERGENCE \
    -u OPENCLAW_UPDATE_PARENT_SUPPORTS_DOCTOR_CONFIG_WRITE \
    -u OPENCLAW_UPDATE_DEFER_CONFIGURED_PLUGIN_INSTALL_REPAIR \
    openclaw doctor --lint --only core/doctor/project-clone-shape --json \
    >"$ARTIFACT_ROOT/projects-doctor-$stage.json" 2>"$ARTIFACT_ROOT/projects-doctor-$stage.err"
}

run_project_worktree_import() {
  local mode="$1" legacy_store
  legacy_store="$(node -e 'process.stdout.write(JSON.parse(require("node:fs").readFileSync(process.argv[1], "utf8")).legacyStore)' "$ARTIFACT_ROOT/project-worktree-fixture.json")"
  openclaw_e2e_maybe_timeout "$COMMAND_TIMEOUT" openclaw doctor \
    --session-sqlite "$mode" --session-sqlite-store "$legacy_store" \
    --session-sqlite-agent main --json \
    >"$ARTIFACT_ROOT/worktree-$mode.json" 2>"$ARTIFACT_ROOT/worktree-$mode.err"
}

backup_project_worktree_fixture() {
  openclaw_e2e_maybe_timeout "$COMMAND_TIMEOUT" openclaw backup create \
    --output "$ARTIFACT_ROOT/worktree-before-import.tar.gz" --verify --json \
    >"$ARTIFACT_ROOT/worktree-backup.json" 2>"$ARTIFACT_ROOT/worktree-backup.err"
}

prepare_project_worktree_startup_fixture() (
  # The parent phase owns failure and cleanup; this child only prepares published state.
  trap - ERR EXIT HUP INT TERM
  local published_identity="$ARTIFACT_ROOT/baseline-package-identity.json"
  ARTIFACT_ROOT="$ARTIFACT_ROOT/worktree-startup"
  export OPENCLAW_UPGRADE_SURVIVOR_ARTIFACT_ROOT="$ARTIFACT_ROOT"
  mkdir "$ARTIFACT_ROOT"
  cp "$published_identity" "$ARTIFACT_ROOT/baseline-package-identity.json"
  openclaw_test_state_create "$RUNTIME_ROOT/worktree-startup-state" minimal
  node scripts/e2e/lib/upgrade-survivor/project-worktree-startup.mjs seed "$(package_root)"
  backup_project_worktree_fixture
  run_project_worktree_import dry-run
  run_project_worktree_import import
  node scripts/e2e/lib/upgrade-survivor/project-worktree-startup.mjs assert-import "$ARTIFACT_ROOT/worktree-import.json"
  node scripts/e2e/lib/upgrade-survivor/project-worktree-startup.mjs snapshot published-import "$(package_root)" -
  openclaw_e2e_write_state_env "$ARTIFACT_ROOT/state-env"
)

run_project_worktree_startup_fixture() {
  OPENCLAW_UPGRADE_SURVIVOR_ARTIFACT_ROOT="$ARTIFACT_ROOT/worktree-startup" \
    node scripts/e2e/lib/upgrade-survivor/project-worktree-startup.mjs "$@"
}

run_project_worktree_doctor() {
  openclaw_e2e_maybe_timeout "$COMMAND_TIMEOUT" env \
    -u OPENCLAW_UPDATE_IN_PROGRESS \
    -u OPENCLAW_UPDATE_POST_CORE_CONVERGENCE \
    -u OPENCLAW_UPDATE_PARENT_SUPPORTS_DOCTOR_CONFIG_WRITE \
    -u OPENCLAW_UPDATE_DEFER_CONFIGURED_PLUGIN_INSTALL_REPAIR \
    openclaw doctor --fix --non-interactive \
    >"$ARTIFACT_ROOT/worktree-doctor.log" 2>&1
}

require_isolated_manual_baseline() {
  local expected_baseline="$1"
  if [ "${baseline_spec:-$BASELINE_RAW}" != "$expected_baseline" ] || [ "$CANDIDATE_KIND" != "tarball" ] ||
    [ "$UPDATE_RESTART_MODE" != "manual" ] || [ "$ROOT_MANAGED_VPS" != "0" ] || [ "$LIVE_ENABLED" != "0" ]; then
    echo "$SCENARIO requires published $expected_baseline, a candidate tarball, isolated manual restart, and no live provider" >&2
    exit 2
  fi
}

validate_worker_cell() {
  if [ "$WORKER_CELL" != "1" ]; then
    return 0
  fi
  local baseline_supported=0
  if { [ "$SCENARIO" != "cron-requester-admission" ] && [ "$BASELINE_RAW" = "openclaw@2026.9.4" ]; } ||
    { [ "$SCENARIO" = "cron-owner-doctor" ] && [ "$BASELINE_RAW" = "openclaw@2026.9.7" ]; } ||
    { [ "$SCENARIO" = "cron-requester-admission" ] && { [ "$BASELINE_RAW" = "openclaw@2026.11.5" ] || [ "$BASELINE_RAW" = "openclaw@2026.12.7" ]; }; }; then
    baseline_supported=1
  fi
  if [ "$baseline_supported" != "1" ] || [ "$CANDIDATE_KIND" != "tarball" ] ||
    [ "$UPDATE_RESTART_MODE" != "manual" ] || [ "$ROOT_MANAGED_VPS" != "0" ] || [ "$LIVE_ENABLED" != "0" ]; then
    echo "$SCENARIO requires its audited published baseline, a candidate tarball, isolated manual restart, and no live provider" >&2
    return 1
  fi
}

phase storage-preflight storage_preflight
phase validate-update-restart-mode validate_update_restart_mode
phase validate-worker-cell validate_worker_cell
if [ "$SCENARIO" = "secrets-backup-migration" ]; then
  test "${OPENCLAW_UPGRADE_SURVIVOR_PUBLISHED_BASELINE:-0}" = 1
  require_isolated_manual_baseline "$BASELINE_RAW"
fi
phase reset-run-state reset_run_state
if [ "$SCENARIO" = "git-release" ]; then
  source scripts/e2e/lib/upgrade-survivor/git-release.sh
  run_git_release_survivor
  run_completed="1"
  exit 0
fi
phase install-baseline install_baseline
phase initialize-state initialize_state
if [ "$SCENARIO" = "secrets-backup-migration" ]; then
  secrets_helper=scripts/e2e/lib/upgrade-survivor/secrets-backup-migration.mjs
  phase seed-secrets-backups node "$secrets_helper" seed "$(package_root)"
  phase resolve-secrets-candidate resolve_candidate_version
  phase secrets-candidate-package node scripts/e2e/lib/upgrade-survivor/worker-cell-package.mjs candidate "$(package_root)" "$CANDIDATE_SPEC"
  phase update-secrets-candidate update_candidate
  test "$update_outcome" = success
  test "$update_repair_required" = 0
  phase secrets-installed-package node scripts/e2e/lib/upgrade-survivor/worker-cell-package.mjs installed-resident "$(package_root)" "$CANDIDATE_SPEC"
  phase assert-secrets-backup-migration node "$secrets_helper" assert
  run_completed="1"
  echo "Secrets backup migration survived the published $baseline_version updater, preserved recovery history, and restored a writable config."
  exit 0
fi
if [ "$SCENARIO" = "boot-plugin-convergence" ]; then
  require_isolated_manual_baseline "$baseline_spec"
  boot_plugin_helper=scripts/e2e/lib/upgrade-survivor/boot-plugin-convergence.mjs
  phase prepare-boot-plugin node "$boot_plugin_helper" fixture
  for version in 1.0.0 2.0.0; do
    phase "pack-boot-plugin-$version" openclaw_e2e_maybe_timeout "$COMMAND_TIMEOUT" npm pack \
      "$RUNTIME_ROOT/boot-plugin-packages/$version" --ignore-scripts --pack-destination "$ARTIFACT_ROOT" --silent
  done
  # Use real npm archives and a moving selector, not fabricated install records or a pin.
  phase baseline-boot-plugin-registry openclaw_prepublish_plugin_registry_start \
    "" "" "1.0.0" "" "$RUNTIME_ROOT/boot-plugin-registry-v1" plugin_registry_pid \
    survivor-boot-plugin 1.0.0 "$ARTIFACT_ROOT/survivor-boot-plugin-1.0.0.tgz"
  phase install-boot-plugin-v1 openclaw_e2e_fixture_plugin_command openclaw -- \
    plugins install npm:survivor-boot-plugin@latest --force
  phase configure-boot-plugin node "$boot_plugin_helper" configure
  GATEWAY_LOG="$ARTIFACT_ROOT/boot-plugin-baseline-gateway.log"
  phase baseline-boot-plugin-start start_gateway
  phase baseline-boot-plugin-runtime node "$boot_plugin_helper" observe baseline 1.0.0
  phase baseline-boot-plugin-stop stop_gateway
  phase resolve-boot-plugin-candidate resolve_candidate_version
  # Deliberately bypass openclaw update, trial, and Doctor: replace only the installed core.
  phase manual-core-swap openclaw_e2e_maybe_timeout "$COMMAND_TIMEOUT" npm install \
    -g --prefix "$npm_config_prefix" "$CANDIDATE_SPEC" --no-fund --no-audit \
    >"$ARTIFACT_ROOT/boot-plugin-manual-core-swap.log" 2>&1
  installed_version="$(read_installed_version)"
  [ "$installed_version" = "$candidate_version" ] || { echo "Manual core swap installed the wrong candidate" >&2; exit 1; }
  candidate_install_mode="manual-core-swap"
  phase assert-boot-plugin-still-v1 node "$boot_plugin_helper" assert-preboot
  openclaw_e2e_stop_process "$plugin_registry_pid"
  phase candidate-boot-plugin-registry openclaw_prepublish_plugin_registry_start \
    "" "" "2.0.0" "" "$RUNTIME_ROOT/boot-plugin-registry-v2" plugin_registry_pid \
    survivor-boot-plugin 1.0.0 "$ARTIFACT_ROOT/survivor-boot-plugin-1.0.0.tgz" \
    survivor-boot-plugin 2.0.0 "$ARTIFACT_ROOT/survivor-boot-plugin-2.0.0.tgz"
  GATEWAY_LOG="$ARTIFACT_ROOT/boot-plugin-candidate-gateway.log"
  phase candidate-boot-plugin-start start_gateway
  phase candidate-boot-plugin-converged node "$boot_plugin_helper" observe candidate 2.0.0
  phase candidate-boot-plugin-stop stop_gateway
  run_completed="1"
  echo "Boot plugin convergence passed: real npm v1, manual core swap, live v2, operator data preserved."
  exit 0
fi
if [ "$SCENARIO" = "session-share" ]; then
  require_isolated_manual_baseline openclaw@2026.10.7
  phase configure-sharing-baseline node scripts/e2e/lib/upgrade-survivor/session-share.mjs configure "$(package_root)"
  phase prepare-sharing-baseline run_doctor
  phase start-sharing-baseline start_gateway
  phase seed-sharing-baseline node scripts/e2e/lib/upgrade-survivor/session-share.mjs seed "$(package_root)"
  phase stop-sharing-baseline stop_gateway
  phase resolve-sharing-candidate resolve_candidate_version
  phase sharing-candidate-package node scripts/e2e/lib/upgrade-survivor/worker-cell-package.mjs candidate "$(package_root)" "$CANDIDATE_SPEC"
  phase update-sharing-candidate update_candidate
  if [ "$update_outcome" != "success" ] || [ "$update_repair_required" != "0" ]; then
    echo "Session sharing upgrade requires successful native migration without manual repair." >&2
    exit 1
  fi
  phase sharing-installed-package node scripts/e2e/lib/upgrade-survivor/worker-cell-package.mjs installed "$(package_root)" "$CANDIDATE_SPEC"
  # Read the updater's result before Gateway startup or a standalone Doctor can repair it.
  phase inspect-sharing-first-hop node scripts/e2e/lib/upgrade-survivor/session-share.mjs inspect "$(package_root)"
  phase start-sharing-candidate start_gateway
  phase assert-sharing-candidate node scripts/e2e/lib/upgrade-survivor/session-share.mjs candidate "$(package_root)"
  run_completed="1"
  echo "Session sharing survivor passed: native update preserved published group-only settings, session identities, transcripts, and paired-node selection."
  exit 0
fi
if [ "$SCENARIO" = "package-publication-recovery" ] || [ "$SCENARIO" = "package-verification-recovery" ] || [ "$SCENARIO" = "package-stranded-first-hop" ]; then
  source scripts/e2e/lib/upgrade-survivor/package-activation-recovery.sh
  run_package_activation_recovery_survivor
  exit 0
fi
if [ "$SCENARIO" = "backup-schedule" ]; then
  require_isolated_manual_baseline openclaw@2026.9.7
  phase configure-backup-baseline node scripts/e2e/lib/upgrade-survivor/backup-schedule.mjs configure
  phase start-backup-baseline start_gateway
  phase seed-backup-schedule node scripts/e2e/lib/upgrade-survivor/backup-schedule.mjs seed "$(package_root)"
  phase stop-backup-baseline stop_gateway
  phase resolve-backup-candidate resolve_candidate_version
  phase backup-candidate-package-identity node scripts/e2e/lib/upgrade-survivor/worker-cell-package.mjs \
    candidate "$(package_root)" "$CANDIDATE_SPEC"
  phase update-backup-candidate update_candidate
  phase backup-installed-package-identity node scripts/e2e/lib/upgrade-survivor/worker-cell-package.mjs \
    installed "$(package_root)" "$CANDIDATE_SPEC"
  phase backup-doctor run_doctor
  phase validate-backup-post-doctor-config validate_post_doctor_config
  phase start-backup-candidate start_gateway
  phase backup-gateway-probes check_gateway_probes
  phase backup-gateway-status check_gateway_status
  phase assert-backup-schedule node scripts/e2e/lib/upgrade-survivor/backup-schedule.mjs assert "$(package_root)"
  run_completed="1"
  echo "Backup schedule survivor passed: published ${baseline_version} updater preserved Git declaration, argv, ledger, and health without enabling storage."
  exit 0
fi
if [ "$SCENARIO" = "cron-requester-admission" ]; then
  cron_requester_helper=scripts/e2e/lib/upgrade-survivor/cron-requester-admission.mjs
  phase cron-requester-published-package node "$cron_requester_helper" published "$(package_root)" "$baseline_version"
  phase configure-cron-requester node "$cron_requester_helper" configure
  node "$cron_requester_helper" serve >"$ARTIFACT_ROOT/cron-requester-services.log" 2>&1 &
  cron_requester_pid="$!"
  for _ in $(seq 1 80); do
    [ -s "$ARTIFACT_ROOT/cron-requester-service.json" ] && break
    kill -0 "$cron_requester_pid" || exit 1
    sleep 0.25
  done
  test -s "$ARTIFACT_ROOT/cron-requester-service.json"
  phase cron-requester-baseline-doctor openclaw_e2e_maybe_timeout "$COMMAND_TIMEOUT" openclaw doctor --fix --non-interactive >"$BASELINE_DOCTOR_LOG" 2>&1
  phase cron-requester-baseline-start start_gateway
  phase cron-requester-published-create node "$cron_requester_helper" seed "$(package_root)"
  phase cron-requester-baseline-stop stop_gateway
  if [ "$baseline_version" = "2026.11.5" ]; then
    cron_requester_intermediate="$(node "$cron_requester_helper" archive 2026.12.7)"
    phase cron-requester-published-update update_candidate 0 "file:$cron_requester_intermediate" 2026.12.7
    test "$update_outcome" = success
    test "$update_repair_required" = 0
    phase cron-requester-intermediate-package node "$cron_requester_helper" published "$(package_root)" 2026.12.7
    phase cron-requester-intermediate-start start_gateway
    phase cron-requester-owner-normalized node "$cron_requester_helper" normalized "$(package_root)"
    phase cron-requester-intermediate-stop stop_gateway
  fi
  phase resolve-cron-requester-candidate resolve_candidate_version
  phase cron-requester-candidate-package node "$cron_requester_helper" candidate "$(package_root)" "$CANDIDATE_SPEC"
  phase cron-requester-candidate-update update_candidate
  phase cron-requester-installed-package assert_worker_cell_update
  OPENCLAW_SKIP_CRON=0 phase cron-requester-candidate-start start_gateway
  phase cron-requester-candidate-startup probe_gateway_endpoint /startupz started "$ARTIFACT_ROOT/cron-requester-startup.json"
  phase cron-requester-runtime-proof openclaw_e2e_maybe_timeout "$COMMAND_TIMEOUT" node "$cron_requester_helper" prove "$(package_root)"
  phase cron-requester-candidate-stop stop_gateway
  openclaw_e2e_stop_process "$cron_requester_pid"
  cron_requester_pid=""
  run_completed="1"
  echo "Published $baseline_version automation survived update, denied its unsaved requester, and resumed through authenticated Control UI enable."
  exit 0
fi
if [ "$SCENARIO" = "cron-owner-doctor" ]; then
  phase cron-owner-baseline-package node scripts/e2e/lib/upgrade-survivor/worker-cell-package.mjs baseline "$(package_root)"
  phase configure-cron-owner-baseline node scripts/e2e/lib/upgrade-survivor/cron-owner-doctor.mjs configure
  phase prepare-cron-owner-baseline openclaw_e2e_maybe_timeout "$COMMAND_TIMEOUT" \
    openclaw doctor --fix --non-interactive >"$BASELINE_DOCTOR_LOG" 2>&1
  phase cron-owner-baseline-gateway-start start_gateway
  phase cron-owner-baseline-gateway-probes check_gateway_probes
  phase seed-cron-owner-session openclaw_e2e_maybe_timeout "$COMMAND_TIMEOUT" \
    node scripts/e2e/lib/upgrade-survivor/cron-owner-doctor.mjs seed-session
  phase cron-owner-baseline-gateway-stop stop_gateway
  phase resolve-cron-owner-candidate resolve_candidate_version
  phase cron-owner-candidate-package prepare_worker_cell_package
  phase seed-cron-owner-state node scripts/e2e/lib/upgrade-survivor/cron-owner-doctor.mjs seed
  phase backup-cron-owner-state openclaw_e2e_maybe_timeout "$COMMAND_TIMEOUT" \
    openclaw backup create --verify --output "$ARTIFACT_ROOT/cron-owner-before-update.tar.gz" --json \
    >"$ARTIFACT_ROOT/cron-owner-backup.json" 2>"$ARTIFACT_ROOT/cron-owner-backup.err"
  phase update-cron-owner-candidate update_candidate
  phase cron-owner-installed-package assert_worker_cell_update
  # Assert the installed driver's repair before any standalone candidate command.
  phase assert-cron-owner-update node scripts/e2e/lib/upgrade-survivor/cron-owner-doctor.mjs \
    assert-updated "$last_update_observation_root" "$(package_root)"
  phase cron-owner-repeat-doctor openclaw_e2e_maybe_timeout "$COMMAND_TIMEOUT" \
    openclaw doctor --fix --non-interactive >"$DOCTOR_LOG" 2>&1
  phase assert-cron-owner-idempotence node scripts/e2e/lib/upgrade-survivor/cron-owner-doctor.mjs assert-idempotent
  phase prepare-cron-owner-runtime node scripts/e2e/lib/upgrade-survivor/cron-owner-doctor.mjs prepare-runtime
  OPENCLAW_SKIP_CRON=0 phase cron-owner-candidate-gateway-start start_gateway
  # /readyz can precede optional-agent admission; continuity reads require settled startup.
  phase cron-owner-candidate-startup probe_gateway_endpoint /startupz started "$ARTIFACT_ROOT/cron-owner-startup.json"
  phase cron-owner-candidate-gateway-probes check_gateway_probes
  phase run-cron-owner-runtime openclaw_e2e_maybe_timeout "$COMMAND_TIMEOUT" \
    node scripts/e2e/lib/upgrade-survivor/cron-owner-doctor.mjs run-runtime
  phase cron-owner-candidate-gateway-stop stop_gateway
  phase assert-cron-owner-runtime node scripts/e2e/lib/upgrade-survivor/cron-owner-doctor.mjs assert-runtime
  run_completed="1"
  echo "Cron ownership survived the published $baseline_version updater, Doctor rerun, installed Gateway execution, and synthetic session readback; automatic supervisor restart was not exercised."
  exit 0
fi
if [ "$SCENARIO" = "dreaming-cron-doctor" ]; then
  require_isolated_manual_baseline openclaw@2026.9.6
  phase configure-dreaming-baseline node scripts/e2e/lib/upgrade-survivor/dreaming-cron.mjs configure
  phase prepare-dreaming-baseline openclaw_e2e_maybe_timeout "$COMMAND_TIMEOUT" \
    openclaw doctor --repair --non-interactive >"$BASELINE_DOCTOR_LOG" 2>&1
  phase resolve-dreaming-candidate resolve_candidate_version
  # Baseline Doctor must finish before the legacy specimen exists.
  phase seed-dreaming-cron node scripts/e2e/lib/upgrade-survivor/dreaming-cron.mjs \
    seed "$(package_root)" "$CANDIDATE_SPEC"
  phase update-dreaming-candidate update_candidate
  # Read SQLite directly before any standalone candidate Doctor or Gateway.
  phase assert-dreaming-update-child node scripts/e2e/lib/upgrade-survivor/dreaming-cron.mjs \
    assert-updated "$last_update_observation_root" "$(package_root)" "$CANDIDATE_SPEC"
  if [ "$update_outcome" != "success" ] || [ "$update_repair_required" != "0" ]; then
    echo "dreaming-cron-doctor requires the original updater to finish without follow-up repair" >&2
    exit 1
  fi
  phase dreaming-cron-repeat-doctor openclaw_e2e_maybe_timeout "$COMMAND_TIMEOUT" \
    openclaw doctor --repair --non-interactive >"$DOCTOR_LOG" 2>&1
  phase assert-dreaming-idempotence node scripts/e2e/lib/upgrade-survivor/dreaming-cron.mjs assert-idempotent
  phase prepare-dreaming-runtime node scripts/e2e/lib/upgrade-survivor/dreaming-cron.mjs prepare-runtime "$(package_root)"
  OPENCLAW_SKIP_CRON=0 phase dreaming-runtime-gateway-start start_gateway
  phase dreaming-runtime-gateway-probes check_gateway_probes
  phase wait-dreaming-runtime node scripts/e2e/lib/upgrade-survivor/dreaming-cron.mjs wait-runtime
  phase reload-dreaming-runtime openclaw_e2e_maybe_timeout "$COMMAND_TIMEOUT" \
    openclaw plugins reload memory-core --json \
    >"$ARTIFACT_ROOT/dreaming-cron-runtime-reload.json" 2>"$ARTIFACT_ROOT/dreaming-cron-runtime-reload.err"
  phase dreaming-runtime-gateway-stop stop_gateway
  phase assert-dreaming-runtime node scripts/e2e/lib/upgrade-survivor/dreaming-cron.mjs \
    assert-runtime "$GATEWAY_LOG"
  run_completed="1"
  echo "Dreaming cron survivor passed: published updater child repaired active and inactive partitions, retained a verified backup, repeated Doctor made no cron changes, and the installed Gateway converged despite an authored tagged row."
  exit 0
fi
if [ "$SCENARIO" = "channel-owner-policy" ]; then
  require_isolated_manual_baseline openclaw@2026.9.4
  phase policy-baseline-package node scripts/e2e/lib/upgrade-survivor/worker-cell-package.mjs baseline "$(package_root)"
  phase prepare-policy-database openclaw_e2e_maybe_timeout "$COMMAND_TIMEOUT" openclaw doctor --fix --non-interactive
  phase seed-channel-policy node scripts/e2e/lib/upgrade-survivor/channel-owner-policy.mjs seed
  phase validate-policy-config validate_baseline_config
  phase resolve-policy-candidate resolve_candidate_version
  phase policy-candidate-package prepare_worker_cell_package
  phase update-channel-policy update_candidate
  phase policy-installed-package assert_worker_cell_update
  phase assert-upgraded-policy node scripts/e2e/lib/upgrade-survivor/channel-owner-policy.mjs upgraded
  for startup in first second; do
    GATEWAY_LOG="$ARTIFACT_ROOT/policy-$startup-gateway.log"
    HEALTHZ_JSON="$ARTIFACT_ROOT/policy-$startup-healthz.json"
    READYZ_JSON="$ARTIFACT_ROOT/policy-$startup-readyz.json"
    phase "$startup-policy-gateway-start" start_gateway
    phase "$startup-policy-gateway-probes" check_gateway_probes
    phase "$startup-policy-gateway-stop" stop_gateway
    phase "assert-$startup-policy" node scripts/e2e/lib/upgrade-survivor/channel-owner-policy.mjs "$startup"
  done
  run_completed="1"
  echo "Channel owner policy survived the published updater and two candidate Gateway starts."
  exit 0
fi
if [ "$WORKER_CELL" = "1" ]; then
  phase worker-baseline-identity node scripts/e2e/lib/upgrade-survivor/worker-cell-package.mjs baseline "$(package_root)"
  if [ "$SCENARIO" = "projects-doctor" ]; then
    phase seed-projects-inventory node scripts/e2e/lib/upgrade-survivor/projects-doctor.mjs seed "$(package_root)"
  elif [ "$SCENARIO" = "projects-startup-migration" ]; then
    phase seed-project-worktree node scripts/e2e/lib/upgrade-survivor/project-worktree-startup.mjs seed "$(package_root)"
    phase backup-project-worktree backup_project_worktree_fixture
    phase dry-run-project-worktree-import run_project_worktree_import dry-run
    phase import-project-worktree run_project_worktree_import import
    phase assert-project-worktree-import node scripts/e2e/lib/upgrade-survivor/project-worktree-startup.mjs assert-import "$ARTIFACT_ROOT/worktree-import.json"
    phase snapshot-published-worktree node scripts/e2e/lib/upgrade-survivor/project-worktree-startup.mjs snapshot published-import "$(package_root)" -
    phase prepare-independent-worktree-startup prepare_project_worktree_startup_fixture
  fi
  phase validate-baseline-config validate_baseline_config
  phase resolve-worker-candidate resolve_candidate_version
  phase worker-candidate-identity prepare_worker_cell_package
  phase update-worker-candidate update_candidate
  phase assert-worker-installed-identity assert_worker_cell_update
  if [ "$SCENARIO" = "projects-doctor" ]; then
    phase projects-after-update node scripts/e2e/lib/upgrade-survivor/projects-doctor.mjs snapshot after-update "$(package_root)"
    phase projects-before-doctor node scripts/e2e/lib/upgrade-survivor/projects-doctor.mjs snapshot before-doctor "$(package_root)"
    phase projects-doctor run_projects_doctor first
    phase projects-after-doctor node scripts/e2e/lib/upgrade-survivor/projects-doctor.mjs snapshot after-doctor "$(package_root)"
    phase assert-projects-doctor node scripts/e2e/lib/upgrade-survivor/projects-doctor.mjs \
      assert-doctor "$ARTIFACT_ROOT/projects-doctor-first.json" before-doctor after-doctor
    phase projects-before-repeat node scripts/e2e/lib/upgrade-survivor/projects-doctor.mjs snapshot before-repeat "$(package_root)"
    phase projects-doctor-repeat run_projects_doctor repeat
    phase projects-after-repeat node scripts/e2e/lib/upgrade-survivor/projects-doctor.mjs snapshot after-repeat "$(package_root)"
    phase assert-projects-doctor-repeat node scripts/e2e/lib/upgrade-survivor/projects-doctor.mjs \
      assert-doctor "$ARTIFACT_ROOT/projects-doctor-repeat.json" before-repeat after-repeat
    phase assert-projects-preservation node scripts/e2e/lib/upgrade-survivor/projects-doctor.mjs assert-final
  elif [ "$SCENARIO" = "projects-startup-migration" ]; then
    phase assert-update-doctor-worktree-repair node scripts/e2e/lib/upgrade-survivor/project-worktree-startup.mjs \
      snapshot after-update "$(package_root)" "$OPENCLAW_UPGRADE_SURVIVOR_STARTUP_BINDINGS"
    cp "$ARTIFACT_ROOT/installed-package-identity.json" "$ARTIFACT_ROOT/worktree-startup/installed-package-identity.json"
    source "$ARTIFACT_ROOT/worktree-startup/state-env"
    export USERPROFILE="$HOME"
    phase snapshot-before-worktree-schema run_project_worktree_startup_fixture \
      snapshot before-schema "$(package_root)" "$OPENCLAW_UPGRADE_SURVIVOR_STARTUP_BINDINGS"
    phase prepare-worktree-schema run_project_worktree_startup_fixture \
      prepare-schema "$(package_root)" "$OPENCLAW_UPGRADE_SURVIVOR_STARTUP_BINDINGS"
    phase snapshot-before-worktree-startup run_project_worktree_startup_fixture \
      snapshot before-startup "$(package_root)" "$OPENCLAW_UPGRADE_SURVIVOR_STARTUP_BINDINGS"
    for startup in first second; do
      GATEWAY_LOG="$ARTIFACT_ROOT/worktree-$startup-gateway.log"
      HEALTHZ_JSON="$ARTIFACT_ROOT/worktree-$startup-healthz.json"
      READYZ_JSON="$ARTIFACT_ROOT/worktree-$startup-readyz.json"
      phase "$startup-worktree-gateway-start" start_gateway
      phase "$startup-worktree-gateway-probes" check_gateway_probes
      phase "$startup-worktree-gateway-stop" stop_gateway
      phase "assert-$startup-worktree-startup-log" run_project_worktree_startup_fixture \
        assert-logs "$startup" "$GATEWAY_LOG"
      phase "snapshot-$startup-worktree-stop" run_project_worktree_startup_fixture \
        snapshot "after-$startup-stop" "$(package_root)" "$OPENCLAW_UPGRADE_SURVIVOR_STARTUP_BINDINGS"
      if [ "$startup" = first ]; then
        phase repair-project-worktree run_project_worktree_doctor
        phase snapshot-after-worktree-doctor run_project_worktree_startup_fixture \
          snapshot after-doctor "$(package_root)" "$OPENCLAW_UPGRADE_SURVIVOR_STARTUP_BINDINGS"
      fi
    done
  fi
  run_completed="1"
  echo "Upgrade survivor Docker E2E passed baseline=${baseline_spec} scenario=${SCENARIO} candidate=${candidate_version}."
  exit 0
fi
if [ "$SCENARIO" = "update-report-recovery" ]; then
  require_isolated_manual_baseline openclaw@2026.9.6
  export OPENCLAW_E2E_COMMAND_TIMEOUT="$COMMAND_TIMEOUT"
  phase setup-report-baseline node scripts/e2e/lib/upgrade-survivor/update-report-recovery.mjs setup "$(package_root)"
  phase validate-report-baseline validate_baseline_config
  phase resolve-report-candidate resolve_candidate_version
  phase capture-report-candidate node scripts/e2e/lib/upgrade-survivor/worker-cell-package.mjs candidate "$(package_root)" "${CANDIDATE_SPEC#file:}"
  phase update-report-candidate update_candidate
  if [ "$update_outcome" != "success" ] || [ "$update_repair_required" != "0" ]; then
    echo "update-report-recovery requires successful original-driver replacement without follow-up repair" >&2
    exit 1
  fi
  phase assert-report-installed-package node scripts/e2e/lib/upgrade-survivor/worker-cell-package.mjs installed "$(package_root)" "${CANDIDATE_SPEC#file:}"
  phase prove-report-recovery node scripts/e2e/lib/upgrade-survivor/update-report-recovery.mjs run "$(package_root)"
  run_completed="1"
  echo "Update report recovery passed: published updater installed the candidate; rejected uploads retry and uncertain uploads only reconcile."
  exit 0
fi
if [ "$SCENARIO" = "workshop-doctor-recovery" ]; then
  if [ "$baseline_spec" != "openclaw@2026.9.4" ]; then
    echo "workshop-doctor-recovery requires the exact published openclaw@2026.9.4 baseline" >&2
    exit 2
  fi
  phase configure-workshop-baseline node scripts/e2e/lib/upgrade-survivor/workshop-doctor-recovery.mjs configure
  phase prepare-workshop-baseline openclaw_e2e_maybe_timeout "$COMMAND_TIMEOUT" openclaw doctor --fix --non-interactive
  phase resolve-workshop-candidate resolve_candidate_version
  phase capture-workshop-baseline node scripts/e2e/lib/upgrade-survivor/workshop-doctor-recovery.mjs baseline "$(package_root)"
  phase capture-workshop-published-package node scripts/e2e/lib/upgrade-survivor/worker-cell-package.mjs baseline "$(package_root)"
  phase capture-workshop-candidate node scripts/e2e/lib/upgrade-survivor/workshop-doctor-recovery.mjs candidate "$CANDIDATE_SPEC" "$candidate_version"
  phase capture-workshop-candidate-package node scripts/e2e/lib/upgrade-survivor/worker-cell-package.mjs candidate "$(package_root)" "$CANDIDATE_SPEC" \
    "$ARTIFACT_ROOT/baseline-package-identity.json"
  phase seed-physical-baseline-index node scripts/e2e/lib/upgrade-survivor/workshop-doctor-recovery.mjs physical-seed baseline
  phase assert-physical-baseline-refusal assert_workshop_published_refusal physical
  phase restore-physical-baseline-fixture node scripts/e2e/lib/upgrade-survivor/workshop-doctor-recovery.mjs physical-restore
  phase seed-workshop-baseline-index node scripts/e2e/lib/upgrade-survivor/workshop-doctor-recovery.mjs seed baseline
  phase assert-workshop-published-refusal assert_workshop_published_refusal
  phase repair-workshop-baseline run_workshop_doctor baseline "$ARTIFACT_ROOT/baseline-doctor.log"
  phase assert-workshop-baseline-repair node scripts/e2e/lib/upgrade-survivor/workshop-doctor-recovery.mjs doctor "$workshop_doctor_observation_root" baseline
  phase seed-workshop-legacy-proposals node scripts/e2e/lib/upgrade-survivor/workshop-doctor-recovery.mjs seed-legacy
  phase update-workshop-recovered-state update_candidate 1
  phase assert-workshop-installed-package node scripts/e2e/lib/upgrade-survivor/worker-cell-package.mjs installed "$(package_root)" "$CANDIDATE_SPEC"
  phase assert-workshop-recovered-upgrade node scripts/e2e/lib/upgrade-survivor/workshop-doctor-recovery.mjs upgrade "$last_update_observation_root" "$(package_root)"
  phase seed-physical-candidate-index node scripts/e2e/lib/upgrade-survivor/workshop-doctor-recovery.mjs physical-seed candidate
  phase repair-physical-candidate run_workshop_doctor candidate-physical "$ARTIFACT_ROOT/physical-candidate-doctor.log"
  phase assert-physical-candidate-repair node scripts/e2e/lib/upgrade-survivor/workshop-doctor-recovery.mjs physical-doctor "$workshop_doctor_observation_root" "$ARTIFACT_ROOT/physical-candidate-doctor.log"
  phase seed-workshop-candidate-index node scripts/e2e/lib/upgrade-survivor/workshop-doctor-recovery.mjs seed candidate
  phase repair-workshop-candidate run_workshop_doctor candidate "$DOCTOR_LOG"
  phase assert-workshop-candidate-repair node scripts/e2e/lib/upgrade-survivor/workshop-doctor-recovery.mjs doctor "$workshop_doctor_observation_root" candidate
  phase assert-workshop-recovery node scripts/e2e/lib/upgrade-survivor/workshop-doctor-recovery.mjs complete
  run_completed="1"
  echo "Workshop Doctor recovery passed: published updater refused unchanged malformed state; explicit baseline Doctor repaired it; the recovered upgrade exported pending proposal drafts and retired proposal storage; explicit candidate Doctor repaired and retired restored legacy state."
  exit 0
fi
if [ "$SCENARIO" = "custom-plugin-siblings" ]; then
  phase seed-sibling-plugin node scripts/e2e/lib/upgrade-survivor/custom-plugin-siblings.mjs seed
  phase validate-baseline-config validate_baseline_config
  phase baseline-sibling-runtime node scripts/e2e/lib/upgrade-survivor/custom-plugin-siblings.mjs baseline
  phase resolve-sibling-candidate resolve_candidate_version
  phase configure-sibling-plugin-registry configure_plugin_registry
  if [ "$baseline_version" = "2026.9.6" ]; then
    phase refuse-sibling-candidate assert_sibling_published_refusal
  fi
  # Isolate the successful update’s registrations from the baseline and refusal trial.
  : > "$ARTIFACT_ROOT/sibling-registrations.jsonl"
  phase update-sibling-candidate update_candidate
  sibling_update_receipt="$UPDATE_JSON"
  if [ "$last_update_restart_route" = resident ]; then
    sibling_update_receipt="${UPDATE_JSON}.settled"
  fi
  phase assert-sibling-update-imports node scripts/e2e/lib/upgrade-survivor/custom-plugin-siblings.mjs assert-update-imports "$sibling_update_receipt"
  phase candidate-sibling-runtime node scripts/e2e/lib/upgrade-survivor/custom-plugin-siblings.mjs candidate
  phase sibling-activation-previous-gateway-stop stop_gateway
  OPENCLAW_UPGRADE_SURVIVOR_CONTEXT_ACTIVATION=1 phase sibling-activation-gateway-start start_gateway
  phase sibling-activation-gateway-probes check_gateway_probes
  phase assert-sibling-activation node scripts/e2e/lib/upgrade-survivor/custom-plugin-siblings.mjs assert-activation
  phase sibling-activation-gateway-stop stop_gateway
  run_completed="1"
  echo "Upgrade survivor Docker E2E passed baseline=${baseline_spec} scenario=${SCENARIO} candidate=${candidate_version}."
  exit 0
fi
if [ "$SCENARIO" = "abandoned-update" ]; then
  source scripts/e2e/lib/upgrade-survivor/abandoned-update.sh
  run_abandoned_update_survivor
  run_completed="1"
  exit 0
fi
if [ "$SCENARIO" = "legacy-operator-state" ]; then
  # The baseline CLI must author the endpoint already owned by the model mock.
  phase start-legacy-operator-mock start_legacy_operator_mock
fi
phase apply-baseline-config-recipe apply_baseline_config_recipe
if [ "$SCENARIO" = "feishu-channel" ]; then
  # Release-aware first-hop upgrades start at 2026.12.1. Record this fresh
  # webhook with baseline Doctor before the updater adds historical-installation
  # evidence and the launcher starts the candidate.
  prepare_feishu_baseline="$(node --input-type=module -e '
    import { compareReleaseVersions } from "./scripts/lib/release-version.mjs";
    const comparison = compareReleaseVersions(process.argv[1], "2026.12.1");
    if (comparison === null) throw new Error("Invalid Feishu baseline version: " + process.argv[1]);
    console.log(comparison >= 0);
  ' -- "$baseline_version")"
  if [ "$prepare_feishu_baseline" = true ]; then
    DOCTOR_LOG="$BASELINE_DOCTOR_LOG" phase prepare-feishu-webhook-baseline run_doctor
  fi
fi
run_missing_load_path_fixture seed
if [ "$SCENARIO" = "watchos-direct-node" ]; then
  phase configure-watchos-tls configure_watchos_tls_fixture
fi
phase validate-baseline-config validate_baseline_config
run_missing_load_path_fixture baseline
phase resolve-candidate resolve_candidate_version
if [ "$SCENARIO" = base ] && [[ "$baseline_version" == *-beta.* ]] && [ "$CANDIDATE_KIND" = tarball ]; then
  phase prepare-first-hop-candidate node scripts/e2e/lib/upgrade-survivor/first-hop-candidate.mjs \
    package "$CANDIDATE_SPEC" "$baseline_version" "$RUNTIME_ROOT/first-hop" >"$ARTIFACT_ROOT/first-hop-fixture.json"
  CANDIDATE_SPEC="$(node -p 'require(process.argv[1]).tarball' "$ARTIFACT_ROOT/first-hop-fixture.json")"
  candidate_tarball="$CANDIDATE_SPEC"
  phase resolve-first-hop-candidate resolve_candidate_version
  first_hop_registry="$(node -p 'require(process.argv[1]).registryDir || ""' "$ARTIFACT_ROOT/first-hop-fixture.json")"
  if [ -n "$first_hop_registry" ]; then
    export OPENCLAW_PREPUBLISH_PLUGIN_REGISTRY_DIR="$first_hop_registry"
    OPENCLAW_PREPUBLISH_PLUGIN_REGISTRY_MANIFEST_SHA256="$(node -p 'require(process.argv[1]).manifestSha256' "$ARTIFACT_ROOT/first-hop-fixture.json")"
    export OPENCLAW_PREPUBLISH_PLUGIN_REGISTRY_MANIFEST_SHA256
    export OPENCLAW_PREPUBLISH_PLUGIN_REGISTRY_CANDIDATE_VERSION="$candidate_version"
  fi
fi
phase resolve-candidate-install-mode resolve_candidate_install_mode
if [ "$SCENARIO" = "legacy-operator-state" ] && [ "$baseline_version" = "2026.9.4" ] &&
  [ "$UPDATE_RESTART_MODE" = "manual" ] && [ "$CANDIDATE_KIND" = "tarball" ]; then
  phase prepare-native-assignment-proof prepare_native_assignment_proof
fi
if [ "$CANDIDATE_KIND" = "tarball" ] && [ -n "${OPENCLAW_DOCKER_E2E_SELECTED_SHA:-}" ] &&
  { [ "$SCENARIO" = "base" ] || [ "$SCENARIO" = "sqlite-volume" ] || [ "$SCENARIO" = "legacy-operator-state" ]; }; then
  phase candidate-package-identity node scripts/e2e/lib/upgrade-survivor/worker-cell-package.mjs \
    candidate "$(package_root)" "$CANDIDATE_SPEC"
fi
if [ "$SCENARIO" = "missing-configured-plugin-migration" ]; then
  source scripts/e2e/lib/upgrade-survivor/missing-configured-plugin-migration.sh
  run_missing_configured_plugin_migration
  run_completed="1"
  exit 0
fi
if companion_survivor_scenario || [ "$SCENARIO" = "legacy-operator-state" ]; then
  # Legacy binds ClawHub after acquiring the independent published companion.
  unset OPENCLAW_CLAWHUB_URL CLAWHUB_URL
else
  phase configure-clawhub-fixture configure_clawhub_fixture
fi
phase prepare-update-restart-probe prepare_update_restart_probe
phase bootstrap-mobile-pairing bootstrap_mobile_pairing
phase seed-state seed_state
if [ "$SCENARIO" = "legacy-operator-state" ]; then
  phase pack-native-plugin-ui-fixture pack_native_plugin_ui_fixture
  phase configure-baseline-plugin-registry configure_plugin_registry baseline
  phase install-companion-plugin install_companion_plugins
  phase prepare-native-plugin-ui-upgrade prepare_native_plugin_ui_upgrade
  phase seed-legacy-operator-gateway seed_legacy_operator_gateway
  if [ "$native_assignment_enabled" = "1" ]; then
    phase configure-native-assignment-fixture start_native_assignment_fixture
  fi
  openclaw_e2e_stop_process "$plugin_registry_pid"
  phase configure-candidate-plugin-registry configure_plugin_registry
fi
run_plugin_fixture_phase install-baseline-plugin-dependencies install_baseline_plugin_dependencies
run_plugin_fixture_phase seed-legacy-plugin-dependency-debris seed_legacy_plugin_dependency_debris
run_plugin_fixture_phase assert-legacy-plugin-dependency-debris assert_legacy_plugin_dependency_debris_present
run_plugin_fixture_phase seed-source-only-plugin-shadow seed_source_only_plugin_shadow
if [ "$SCENARIO" = "sqlite-volume" ]; then
  phase seed-baseline-shared-state node scripts/e2e/lib/upgrade-survivor/sqlite-volume-shared-state.mjs \
    seed-baseline-plugin-state "$(package_root)"
  phase seed-volume-state node scripts/e2e/lib/upgrade-survivor/assertions.mjs seed-volume "$(package_root)"
  phase validate-volume-baseline-config validate_baseline_config
fi
phase assert-baseline assert_baseline_state
if [ "$SCENARIO" = "watchos-direct-node" ]; then
  phase watchos-baseline-pair watchos_pair_baseline
fi
if [ "$SCENARIO" = "recovery-cleanup" ]; then
  phase seed-recovery-state node scripts/e2e/lib/upgrade-survivor/recovery-cleanup.mjs seed
fi
run_plugin_fixture_phase seed-legacy-runtime-deps-symlink seed_legacy_runtime_deps_symlink
if [ "$SCENARIO" = "recovery-cleanup" ]; then
  if [ "$CANDIDATE_KIND" != "tarball" ]; then
    echo "recovery-cleanup requires one packed candidate tarball" >&2
    exit 1
  fi
  phase recovery-package-evidence node scripts/e2e/lib/upgrade-survivor/recovery-cleanup.mjs packages "$baseline_spec" "$CANDIDATE_SPEC"
fi
run_plugin_fixture_phase configure-plugin-registry configure_plugin_registry
if [ "$SCENARIO" = "legacy-operator-state" ]; then
  if [ "$baseline_version" = "2026.9.4" ] && [ "$UPDATE_RESTART_MODE" = "manual" ]; then
    phase seed-restored-index node scripts/e2e/lib/upgrade-survivor/legacy-operator-restored-index.mjs seed "$(package_root)" "$CANDIDATE_SPEC"
    phase start-restored-index-baseline start_gateway
    if [ "$native_assignment_enabled" = "1" ]; then
      phase seed-native-assignments node scripts/e2e/lib/upgrade-survivor/native-assignments.mjs seed
    fi
    phase patch-restored-index node scripts/e2e/lib/upgrade-survivor/legacy-operator-restored-index.mjs patch
    phase stop-restored-index-baseline stop_gateway
    if [ "$native_assignment_enabled" = "1" ]; then
      phase handoff-native-assignments node scripts/e2e/lib/upgrade-survivor/native-assignments.mjs handoff
    fi
    phase restore-baseline-index node scripts/e2e/lib/upgrade-survivor/legacy-operator-restored-index.mjs restore
    # Do not restart the published Gateway after restoring stale metadata over its current SQLite state.
  fi
  phase prepare-schema-expectation prepare_schema_expectation
  phase capture-backup-rollback capture_backup_rollback
  if [ "$baseline_version" = "2026.9.2" ]; then
    phase capture-sole-plugin-policy legacy_operator_plugin_policy capture
  fi
  if [ "$UPDATE_RESTART_MODE" = "auto-auth" ]; then
    phase prepare-baseline-update-manager install_update_restart_systemctl_shim
    phase prepare-baseline-update-service run_update_restart_probe_gateway start 18789 "$COMMAND_TIMEOUT"
  fi
  # Reload is disabled: retain the serving baseline while reproducing missing-plugin config.
  phase seed-formerly-bundled-plugin node scripts/e2e/lib/upgrade-survivor/assertions.mjs \
    seed-legacy-operator-external-plugin
fi
run_missing_load_path_fixture unavailable
if [ "$SCENARIO" = "legacy-operator-state" ] && [ "$UPDATE_RESTART_MODE" = "manual" ] &&
  { [ "${baseline_version:-}" = "2026.9.3" ] || [ "${baseline_version:-}" = "2026.9.4" ]; }; then
  # Retained history is added after baseline/backup commands so only the real
  # updater and its candidate Doctor can consume this migration specimen.
  phase seed-retained-cron-history node scripts/e2e/lib/upgrade-survivor/legacy-operator-cron-history.mjs \
    seed "$(package_root)" "$CANDIDATE_SPEC"
fi
if [ "$native_assignment_enabled" = "1" ]; then
  phase capture-native-assignment-input node scripts/e2e/lib/upgrade-survivor/native-assignments.mjs before-update
fi
if [ "$SCENARIO" = "legacy-operator-state" ]; then
  # Seed after baseline CLI work so only the published update can consume this legacy input.
  phase seed-legacy-pending-delivery node scripts/e2e/lib/upgrade-survivor/assertions.mjs \
    seed-legacy-operator-pending-delivery
fi
if [ "$SCENARIO" = "legacy-operator-state" ]; then
  phase seed-legacy-doctor-repairs node scripts/e2e/lib/upgrade-survivor/legacy-operator-doctor-repairs.mjs seed
fi
phase update-candidate update_candidate_for_install_mode
if [ "$SCENARIO" = "legacy-operator-state" ] && [ "$UPDATE_RESTART_MODE" = "manual" ] && [ "$baseline_version" = "2026.9.2" ]; then
  if [ "$CANDIDATE_KIND" = "tarball" ] && [ -n "${OPENCLAW_DOCKER_E2E_SELECTED_SHA:-}" ]; then
    # Observe the shipped unfenced updater's natural header before any candidate probe.
    phase observe-deferred-schema-doctor observe_deferred_schema_doctor
  else
    echo "Skipping deferred-schema Doctor witness: a selected tarball source is required." >&3
  fi
fi
if [ "$SCENARIO" = "legacy-operator-state" ]; then
  phase assert-legacy-doctor-repairs node scripts/e2e/lib/upgrade-survivor/legacy-operator-doctor-repairs.mjs assert
fi
if [ "$SCENARIO" = "legacy-operator-state" ]; then
  phase assert-legacy-pending-delivery node scripts/e2e/lib/upgrade-survivor/assertions.mjs \
    assert-legacy-operator-pending-delivery "$UPDATE_JSON" "$UPDATE_ERR" "$last_update_restart_route"
fi
if [ "$native_assignment_enabled" = "1" ]; then
  phase assert-native-assignment-first-hop node scripts/e2e/lib/upgrade-survivor/native-assignments.mjs post-update "$candidate_version"
fi
if [ "$CANDIDATE_KIND" = "tarball" ] && [ -n "${OPENCLAW_DOCKER_E2E_SELECTED_SHA:-}" ] &&
  { [ "$SCENARIO" = "base" ] || [ "$SCENARIO" = "sqlite-volume" ] || [ "$SCENARIO" = "legacy-operator-state" ]; }; then
  installed_identity_mode=installed
  [ "${resident_install:-0}" != 1 ] || installed_identity_mode=installed-resident
  phase installed-package-identity node scripts/e2e/lib/upgrade-survivor/worker-cell-package.mjs \
    "$installed_identity_mode" "$(package_root)" "$CANDIDATE_SPEC"
fi
if [ "$SCENARIO" = "legacy-operator-state" ] && [ "$UPDATE_RESTART_MODE" = "manual" ] && [ "$baseline_version" = "2026.9.4" ]; then
  # Inspect the first hop before any candidate CLI can repair a failed migration.
  phase assert-restored-index-update node scripts/e2e/lib/upgrade-survivor/legacy-operator-restored-index.mjs post-update "$(package_root)"
fi
if [ "$SCENARIO" = "legacy-operator-state" ] && [ "$UPDATE_RESTART_MODE" = "manual" ] &&
  { [ "${baseline_version:-}" = "2026.9.3" ] || [ "${baseline_version:-}" = "2026.9.4" ]; }; then
  # Native read-only inspection precedes every candidate CLI/Gateway probe.
  phase assert-retained-cron-doctor node scripts/e2e/lib/upgrade-survivor/legacy-operator-cron-history.mjs \
    assert "$last_update_observation_root"
fi
if [ "$SCENARIO" = "legacy-operator-state" ] && [ "$UPDATE_RESTART_MODE" = "manual" ] && [ "$baseline_version" = "2026.9.4" ]; then
  phase reimport-restored-index node scripts/e2e/lib/upgrade-survivor/legacy-operator-restored-index.mjs candidate-import "$(package_root)"
fi
run_missing_load_path_fixture post-update
if [ "$SCENARIO" = "legacy-operator-state" ]; then
  if [ "$UPDATE_RESTART_MODE" = auto-auth ] && [ "$last_update_restart_route" = resident ]; then
    # The update receipt only proves the new core is ready. The serving Gateway
    # records configured external plugin installs from its post-ready watcher.
    phase await-legacy-plugin-maintenance await_resident_plugin_maintenance legacy "$UPDATE_JSON" openclaw
  fi
  phase assert-formerly-bundled-plugin node scripts/e2e/lib/upgrade-survivor/assertions.mjs \
    assert-npm-plugin-install duckduckgo @openclaw/duckduckgo-plugin "$candidate_version" 1
  phase assert-formerly-bundled-plugin-config node scripts/e2e/lib/upgrade-survivor/assertions.mjs \
    assert-legacy-operator-external-plugin "$candidate_version"
  phase assert-candidate-schemas assert_schema_outcome
fi
if [ "$candidate_install_mode" = "historical-package-replacement" ]; then
  phase assert-historical-package-replacement-prestart \
    assert_historical_package_replacement_prestart
else
  # A standalone Doctor pass would conceal missing migrations in the updater.
  phase assert-automatic-migration assert_survival
fi
if [ "$SCENARIO" = "legacy-operator-state" ]; then
  if [ "$UPDATE_RESTART_MODE" = "auto-auth" ]; then
    phase legacy-operator-first-hop-cron node scripts/e2e/lib/upgrade-survivor/assertions.mjs \
      assert-legacy-operator-gateway post-update
  else
    phase legacy-operator-first-hop-cron probe_legacy_operator_migration
  fi
  if [ "$native_assignment_enabled" = "1" ]; then
    phase capture-native-assignment-first-hop-runtime node scripts/e2e/lib/upgrade-survivor/native-assignments.mjs inventory after-first-hop
  fi
fi
phase mobile-pairing-candidate-first verify_mobile_pairing_once \
  candidate-first "$MOBILE_PAIRING_CANDIDATE_FIRST_EVIDENCE"
if [ "$candidate_install_mode" = "historical-package-replacement" ]; then
  phase assert-historical-package-replacement-startup-repair \
    assert_historical_package_replacement_startup_repair
fi
phase mobile-pairing-candidate-restart verify_mobile_pairing_once \
  candidate-restart "$MOBILE_PAIRING_CANDIDATE_RESTART_EVIDENCE"
if [ "$SCENARIO" = "recovery-cleanup" ]; then
  phase assert-recovery-migration node scripts/e2e/lib/upgrade-survivor/recovery-cleanup.mjs migrated
fi
if [ -n "${OPENCLAW_CLAWHUB_URL:-}" ]; then
  run_plugin_fixture_phase assert-prepublish-requests assert_prepublish_plugin_install 1
fi
phase root-managed-vps-cli-usable assert_root_managed_vps_cli_usable
run_plugin_fixture_phase assert-package-local-dependency-cleanup assert_legacy_plugin_dependency_debris_cleaned
if [ "$SCENARIO" != "sqlite-volume" ] && [ "$SCENARIO" != "recovery-cleanup" ] && [ "$SCENARIO" != "legacy-operator-state" ]; then
  phase doctor run_doctor
fi
if [ "$SCENARIO" = "configured-plugin-installs" ] && [ "$CANDIDATE_KIND" = "tarball" ]; then
  openclaw_e2e_maybe_timeout "$COMMAND_TIMEOUT" openclaw plugins registry --json |
    node -e 'const registry = JSON.parse(require("node:fs").readFileSync(0, "utf8")); require("node:assert/strict").equal(registry.state, "fresh", "Installed plugin records must match the upgraded runtime");'
fi
run_plugin_fixture_phase assert-legacy-plugin-dependency-debris-cleaned assert_legacy_plugin_dependency_debris_cleaned
run_plugin_fixture_phase assert-legacy-runtime-deps-symlink-repaired assert_legacy_runtime_deps_symlink_repaired
phase validate-post-doctor-config validate_post_doctor_config
run_missing_load_path_fixture post-doctor
phase assert-survival assert_survival
run_plugin_fixture_phase fixture-plugin-consent repair_fixture_plugin_consent
if [ "$SCENARIO" = "legacy-operator-state" ]; then
  phase fixture-plugin-consent repair_fixture_plugin_consent
fi
if companion_survivor_scenario; then
  repair_update_restart_auth
fi
if [ "$SCENARIO" = "recovery-cleanup" ]; then
  phase recovery-custom-restore node scripts/e2e/lib/upgrade-survivor/recovery-cleanup.mjs custom-restore
fi
if [ "$SCENARIO" = "meeting-transcripts-sqlite" ]; then
  # Export recreates the archived source path. Finish every repeated survival
  # check before exercising the explicit artifact materialization command.
  phase transcript-export node scripts/e2e/lib/upgrade-survivor/assertions.mjs assert-meeting-transcript-export
fi
phase gateway-start ensure_gateway_started
phase gateway-probes check_gateway_probes
phase gateway-status check_gateway_status
run_missing_load_path_fixture ready
if [ "$SCENARIO" = "legacy-operator-state" ]; then
  phase legacy-operator-cron-owners node scripts/e2e/lib/upgrade-survivor/assertions.mjs \
    assert-legacy-operator-gateway candidate
  phase legacy-operator-agent-turn node scripts/e2e/lib/upgrade-survivor/assertions.mjs \
    legacy-operator-turn candidate
  phase legacy-operator-plugin assert_prepublish_plugin_install
  phase native-plugin-ui-upgrade probe_native_plugin_ui_upgrade candidate
  if [ "$native_assignment_enabled" = "1" ]; then
    phase verify-native-assignment-recovery node scripts/e2e/lib/upgrade-survivor/native-assignments.mjs live "$candidate_version"
  fi
  # This proof owns separate state and a private registry; the candidate no-op
  # and service checks only share its immutable installed package and archives.
  start_formerly_bundled_doctor
  if [ "$UPDATE_RESTART_MODE" = "auto-auth" ]; then
    # The restart shim has no native service cgroup. After proving the published
    # managed restart, exercise candidate no-op convergence with a foreground Gateway.
    phase legacy-operator-noop-service-stop stop_update_restart_probe_gateway "$COMMAND_TIMEOUT"
    phase legacy-operator-noop-foreground-start start_gateway
  fi
  phase legacy-operator-update-noop assert_legacy_operator_update_noop
  if [ "$UPDATE_RESTART_MODE" = "auto-auth" ]; then
    phase legacy-operator-noop-foreground-alive openclaw_e2e_process_alive "$gateway_pid"
    phase legacy-operator-noop-service-inactive assert_update_restart_probe_inactive
    phase legacy-operator-noop-foreground-stop stop_gateway
    phase legacy-operator-noop-service-start run_update_restart_probe_gateway start 18789 "$COMMAND_TIMEOUT"
    phase legacy-operator-noop-service-status check_gateway_status
  fi
  phase legacy-operator-doctor-clean assert_legacy_operator_doctor_clean
  join_formerly_bundled_doctor
fi
if [ "$SCENARIO" = "watchos-direct-node" ]; then
  phase watchos-candidate-reconnect watchos_reconnect_candidate
  phase gateway-stop stop_gateway
  phase gateway-restart start_gateway
  phase gateway-restart-probes check_gateway_probes
  phase gateway-restart-status check_gateway_status "$ARTIFACT_ROOT/restart-status"
  phase watchos-restart-reconnect watchos_reconnect_restarted_candidate
  phase assert-restarted-survival assert_survival
fi
if [ "$SCENARIO" = "mobile-pairing-reconnect" ]; then
  phase mobile-pairing-final verify_mobile_pairing final "$MOBILE_PAIRING_FINAL_EVIDENCE"
  phase mobile-pairing-credential-continuity \
    node scripts/e2e/lib/upgrade-survivor/assertions.mjs assert-mobile-pairing-evidence \
    "$MOBILE_PAIRING_BASELINE_EVIDENCE" \
    "$MOBILE_PAIRING_CANDIDATE_FIRST_EVIDENCE" \
    "$MOBILE_PAIRING_CANDIDATE_RESTART_EVIDENCE" \
    "$MOBILE_PAIRING_FINAL_EVIDENCE"
fi
if [ "$SCENARIO" = "recovery-cleanup" ]; then
  phase recovery-live node scripts/e2e/lib/upgrade-survivor/recovery-cleanup.mjs live
  phase gateway-stop stop_gateway
  phase recovery-offline node scripts/e2e/lib/upgrade-survivor/recovery-cleanup.mjs offline
  phase gateway-restart start_gateway
  phase gateway-restart-probes check_gateway_probes
  phase gateway-restart-status check_gateway_status "$ARTIFACT_ROOT/restart-status"
  phase recovery-restarted node scripts/e2e/lib/upgrade-survivor/recovery-cleanup.mjs restarted
  phase assert-restarted-survival assert_survival
fi
if [ "$SCENARIO" = "sqlite-volume" ]; then
  phase gateway-volume-history node scripts/e2e/lib/upgrade-survivor/probe-volume-gateway.mjs \
    --url ws://127.0.0.1:18789 --out "$ARTIFACT_ROOT/volume-gateway.json"
  phase gateway-stop stop_gateway
  phase assert-volume-idempotence assert_volume_idempotence
  phase gateway-restart start_gateway
  phase gateway-restart-probes check_gateway_probes
  phase gateway-restart-volume-history node scripts/e2e/lib/upgrade-survivor/probe-volume-gateway.mjs \
    --url ws://127.0.0.1:18789 --out "$ARTIFACT_ROOT/volume-gateway-restarted.json"
  phase assert-restarted-survival assert_survival
fi
if [ "$LIVE_ENABLED" = "1" ]; then
  live_phase=live-models
  [ -n "${OPENCLAW_UPGRADE_SURVIVOR_LIVE_MODELS:-}" ] || live_phase=live-openai
  phase "$live_phase" run_live_models
fi
if [ "$SCENARIO" = "legacy-operator-state" ]; then
  phase verify-backup-rollback verify_backup_rollback
  if native_plugin_ui_upgrade_enabled; then
    phase verify-native-plugin-ui-opt-out native_plugin_ui_opt_out verify
  fi
  if [ "$baseline_version" = "2026.9.2" ]; then
    phase verify-sole-plugin-policy legacy_operator_plugin_policy verify
  fi
  if [ "$baseline_version" = "2026.9.4" ] && [ "$UPDATE_RESTART_MODE" = "manual" ]; then
    phase assert-restored-index-rollback node scripts/e2e/lib/upgrade-survivor/legacy-operator-restored-index.mjs rollback "$ARTIFACT_ROOT/backup-rollback.json"
  fi
fi

run_completed="1"
echo "Upgrade survivor Docker E2E passed baseline=${baseline_spec} scenario=${SCENARIO} candidate=${candidate_version} updateRestartMode=${UPDATE_RESTART_MODE} idempotence=${idempotence_seconds:-n/a}s startup=${start_seconds}s updateRestart=${update_restart_seconds:-manual}s healthz=${healthz_seconds}s readyz=${readyz_seconds}s status=${status_seconds}s."
