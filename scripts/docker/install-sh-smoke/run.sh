#!/usr/bin/env bash
set -euo pipefail

read_positive_int_env() {
  local name="${1:?missing environment variable name}"
  local fallback="${2:?missing fallback value}"
  local value="${!name-}"
  if [[ -z "${!name+x}" ]]; then
    value="$fallback"
  fi
  if [[ ! "$value" =~ ^[0-9]+$ ]] || (( 10#$value < 1 )); then
    echo "invalid $name: $value" >&2
    return 2
  fi
  printf "%s\n" "$((10#$value))"
}

read_nonnegative_int_env() {
  local name="${1:?missing environment variable name}"
  local fallback="${2:?missing fallback value}"
  local value="${!name-}"
  if [[ -z "${!name+x}" ]]; then
    value="$fallback"
  fi
  if [[ ! "$value" =~ ^[0-9]+$ ]]; then
    echo "invalid $name: $value" >&2
    return 2
  fi
  printf "%s\n" "$((10#$value))"
}

INSTALL_URL="${OPENCLAW_INSTALL_URL:-https://openclaw.bot/install.sh}"
SMOKE_MODE="${OPENCLAW_INSTALL_SMOKE_MODE:-install}"
SMOKE_PREVIOUS_VERSION="${OPENCLAW_INSTALL_SMOKE_PREVIOUS:-}"
SKIP_PREVIOUS="${OPENCLAW_INSTALL_SMOKE_SKIP_PREVIOUS:-0}"
DEFAULT_PACKAGE="openclaw"
PACKAGE_NAME="${OPENCLAW_INSTALL_PACKAGE:-$DEFAULT_PACKAGE}"
FRESH_VERSION="${OPENCLAW_INSTALL_FRESH_VERSION:-}"
FRESH_TAG_URL="${OPENCLAW_INSTALL_FRESH_TAG_URL:-}"
UPDATE_BASELINE_VERSION="${OPENCLAW_INSTALL_UPDATE_BASELINE:-latest}"
UPDATE_BASELINE_TAG_URL="${OPENCLAW_INSTALL_UPDATE_BASELINE_TAG_URL:-}"
UPDATE_EXPECT_VERSION="${OPENCLAW_INSTALL_UPDATE_EXPECT_VERSION:-}"
UPDATE_TAG_URL="${OPENCLAW_INSTALL_UPDATE_TAG_URL:-}"
FRESHNESS_VERSION="${OPENCLAW_INSTALL_FRESHNESS_VERSION:-latest}"
# npm min-release-age is days; 10000 keeps the control failure independent of normal release cadence.
FRESHNESS_MIN_RELEASE_AGE="${OPENCLAW_INSTALL_FRESHNESS_MIN_RELEASE_AGE:-10000}"
FRESHNESS_NPM_VERSION="${OPENCLAW_INSTALL_FRESHNESS_NPM_VERSION:-11.19.0}"
HEARTBEAT_INTERVAL="$(read_nonnegative_int_env OPENCLAW_INSTALL_SMOKE_HEARTBEAT_INTERVAL 60)"
INSTALL_COMMAND_TIMEOUT="$(read_positive_int_env OPENCLAW_INSTALL_SMOKE_COMMAND_TIMEOUT 900)"
SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"

# shellcheck source=../install-sh-common/cli-verify.sh
source "$SCRIPT_DIR/../install-sh-common/cli-verify.sh"

emit_status() {
  if [[ -w /dev/tty ]]; then
    printf "%s\n" "$*" >/dev/tty
  else
    printf "%s\n" "$*" >&2
  fi
}

global_package_root() {
  local npm_root
  npm_root="$(quiet_npm root -g 2>/dev/null || true)"
  if [[ -n "$npm_root" ]]; then
    printf "%s/%s" "$npm_root" "$PACKAGE_NAME"
  fi
}

describe_installed_package() {
  local root="$1"
  local files="missing"
  local size="missing"
  local version="missing"
  if [[ -d "$root" ]]; then
    files="$(find "$root" -type f 2>/dev/null | wc -l | tr -d " ")"
    size="$(du -sh "$root" 2>/dev/null | cut -f1 || true)"
    version="$(
      node -e '
try {
  process.stdout.write(String(require(`${process.argv[1]}/package.json`).version ?? "missing"));
} catch {
  process.stdout.write("missing");
}
' "$root"
    )"
  fi
  printf "version=%s size=%s files=%s root=%s" "$version" "$size" "$files" "$root"
}

print_install_audit() {
  local label="$1"
  local root
  root="$(global_package_root)"
  if [[ -n "$root" ]]; then
    echo "==> Install audit (${label}): $(describe_installed_package "$root")"
  fi
}

verify_candidate_ai_runtime() {
  echo "==> Verify installed AI runtime"
  OPENCLAW_ALLOW_ROOT=1 openclaw infer image providers --json >/dev/null
}

run_with_heartbeat() {
  local label="$1"
  shift
  local interval="$HEARTBEAT_INTERVAL"
  if [[ "$interval" == "0" ]]; then
    "$@"
    return
  fi

  local start
  local command_pid
  local heartbeat_pid
  local status
  start="$(date +%s)"
  set +e
  "$@" &
  command_pid=$!
  (
    # Join the timer when the command finishes; killing only this shell orphans sleep.
    trap 'for timer_pid in $(jobs -pr); do kill "$timer_pid" >/dev/null 2>&1 || true; done; wait' EXIT
    trap 'exit 0' TERM INT
    while true; do
      sleep "$interval" &
      wait "$!"
      kill -0 "$command_pid" >/dev/null 2>&1 || exit 0
      local now
      local elapsed
      local root
      now="$(date +%s)"
      elapsed=$((now - start))
      root="$(global_package_root)"
      if [[ -n "$root" ]]; then
        emit_status "==> Still running (${label}, ${elapsed}s): $(describe_installed_package "$root")"
      else
        emit_status "==> Still running (${label}, ${elapsed}s)"
      fi
    done
  ) &
  heartbeat_pid=$!
  wait "$command_pid"
  status=$?
  kill "$heartbeat_pid" >/dev/null 2>&1 || true
  wait "$heartbeat_pid" >/dev/null 2>&1 || true
  set -e
  return "$status"
}

is_self_swapped_package_process_exit() {
  local stderr="$1"
  [[ "$stderr" == *"[openclaw] Failed to start CLI:"* ]] &&
    [[ "$stderr" == *"ERR_MODULE_NOT_FOUND"* ]] &&
    [[ "$stderr" == *"/node_modules/openclaw/dist/"* ]]
}

npm_install_global() {
  local label="$1"
  shift
  run_with_heartbeat "$label" \
    timeout --kill-after=30s "${INSTALL_COMMAND_TIMEOUT}s" \
      npm \
      --loglevel=error \
      --logs-max=0 \
      --no-update-notifier \
      --no-fund \
      --no-audit \
      --no-progress \
      install -g "$@"
}

resolve_update_baseline_version() {
  if [[ -n "$UPDATE_BASELINE_TAG_URL" ]]; then
    return
  fi

  local resolved_version
  resolved_version="$(quiet_npm view "${PACKAGE_NAME}@${UPDATE_BASELINE_VERSION}" version 2>/dev/null || true)"
  if [[ -z "$resolved_version" ]]; then
    echo "ERROR: failed to resolve ${PACKAGE_NAME}@${UPDATE_BASELINE_VERSION}" >&2
    return 1
  fi
  UPDATE_BASELINE_VERSION="$resolved_version"
}

run_installer_pipeline() {
  local install_url="$1"
  shift

  # Keep both pipeline processes under one timeout, and preserve download failures
  # even when the installer shell consumes a partial response and exits cleanly.
  timeout --kill-after=30s "${INSTALL_COMMAND_TIMEOUT}s" \
    bash -o pipefail -c \
      'curl -fsSL --connect-timeout 30 --max-time 300 -- "$1" | bash -s -- "${@:2}"' \
      _ "$install_url" "$@"
}

run_install_smoke() {
  if [[ -n "$FRESH_VERSION" && -n "$FRESH_TAG_URL" ]]; then
    echo "package=$PACKAGE_NAME latest=$FRESH_VERSION source=$FRESH_TAG_URL"
    echo "==> Run official installer one-liner for latest release tarball"
    OPENCLAW_NO_ONBOARD=1 OPENCLAW_NO_PROMPT=1 \
      run_with_heartbeat "installer latest release tarball" \
        run_installer_pipeline \
          "$INSTALL_URL" \
          --install-method npm \
          --version "$FRESH_TAG_URL" \
          --no-prompt \
          --no-onboard
    print_install_audit "fresh install"

    echo "==> Verify installed version"
    if [[ -n "${OPENCLAW_INSTALL_LATEST_OUT:-}" ]]; then
      # Non-root installer smoke uses the public install script path, which
      # resolves npm "latest" rather than this host-served candidate tarball.
      local latest_npm_version
      latest_npm_version="$(quiet_npm view "$PACKAGE_NAME" version 2>/dev/null || true)"
      if [[ -n "$latest_npm_version" ]]; then
        printf "%s" "$latest_npm_version" > "${OPENCLAW_INSTALL_LATEST_OUT:-}"
      else
        printf "%s" "$FRESH_VERSION" > "${OPENCLAW_INSTALL_LATEST_OUT:-}"
      fi
    fi
    verify_installed_cli "$PACKAGE_NAME" "$FRESH_VERSION"
    verify_candidate_ai_runtime

    echo "OK"
    return 0
  fi

  echo "==> Resolve npm versions"
  if [[ "$SKIP_PREVIOUS" == "1" ]]; then
    LATEST_VERSION="$(quiet_npm view "$PACKAGE_NAME" version)"
    PREVIOUS_VERSION="$LATEST_VERSION"
  elif [[ -n "$SMOKE_PREVIOUS_VERSION" ]]; then
    LATEST_VERSION="$(quiet_npm view "$PACKAGE_NAME" version)"
    PREVIOUS_VERSION="$SMOKE_PREVIOUS_VERSION"
  else
    LATEST_VERSION="$(quiet_npm view "$PACKAGE_NAME" dist-tags.latest)"
    PREVIOUS_VERSION="$(resolve_previous_npm_version "$PACKAGE_NAME" "$LATEST_VERSION")"
  fi

  echo "package=$PACKAGE_NAME latest=$LATEST_VERSION previous=$PREVIOUS_VERSION"

  if [[ "$SKIP_PREVIOUS" == "1" ]]; then
    echo "==> Skip preinstall previous (OPENCLAW_INSTALL_SMOKE_SKIP_PREVIOUS=1)"
  else
    echo "==> Preinstall previous (forces installer upgrade path)"
    npm_install_global "preinstall previous release" "${PACKAGE_NAME}@${PREVIOUS_VERSION}"
    print_install_audit "previous install"
  fi

  echo "==> Run official installer one-liner"
  run_installer_pipeline "$INSTALL_URL" --no-prompt

  echo "==> Verify installed version"
  if [[ -n "${OPENCLAW_INSTALL_LATEST_OUT:-}" ]]; then
    printf "%s" "$LATEST_VERSION" > "${OPENCLAW_INSTALL_LATEST_OUT:-}"
  fi
  verify_installed_cli "$PACKAGE_NAME" "$LATEST_VERSION"

  echo "OK"
}

assert_update_smoke_offline() {
  node - <<'NODE'
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const fail = (detail) => { throw new Error(`update smoke requires an idle, service-free container: ${detail}`); };
if (process.platform !== "linux") fail("Linux process inspection is required");
for (const name of ["OPENCLAW_PROFILE", "OPENCLAW_SYSTEMD_UNIT", "OPENCLAW_HOME", "OPENCLAW_CONFIG_PATH", "OPENCLAW_STATE_DIR", "DBUS_SESSION_BUS_ADDRESS", "DBUS_SYSTEM_BUS_ADDRESS", "XDG_RUNTIME_DIR", "SYSTEMD_UNIT_PATH"]) {
  if (process.env[name]) fail(`unexpected ${name}`);
}
for (const marker of ["/run/systemd/system", "/run/systemd/private", `/run/user/${process.getuid()}/systemd/private`]) {
  try {
    fs.lstatSync(marker);
    fail(`service manager runtime exists at ${marker}`);
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
}
const initArgs = fs.readFileSync("/proc/1/cmdline", "utf8").split("\0");
if (process.ppid !== 1 || !initArgs.includes("/usr/local/bin/openclaw-install-smoke")) {
  fail("the smoke runner must own the PID namespace");
}
for (const pid of fs.readdirSync("/proc").filter((entry) => /^\d+$/.test(entry))) {
  if (Number(pid) === 1 || Number(pid) === process.pid) continue;
  try {
    if (fs.readFileSync(`/proc/${pid}/cmdline`, "utf8")) fail(`unexpected live process ${pid}`);
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
}
for (const root of [path.join(os.homedir(), ".config/systemd"), path.join(os.homedir(), ".local/share/systemd"), "/etc/systemd", "/run/systemd", "/usr/local/lib/systemd", "/usr/lib/systemd", "/lib/systemd"]) {
  let entries;
  try {
    // Runs against historical installed releases, before current SDK helpers exist.
    // Explicit systemd roots may be aliases; never descend through discovered links.
    entries = [];
    const pending = [{ directory: root, depth: 0 }];
    while (pending.length) {
      const { directory, depth } = pending.pop();
      const handle = fs.opendirSync(directory);
      try {
        for (let entry = handle.readSync(); entry; entry = handle.readSync()) {
          if (entries.length >= 100000 || depth >= 64) fail("systemd directory scan limit exceeded");
          entries.push(entry);
          if (entry.isDirectory()) pending.push({ directory: path.join(directory, entry.name), depth: depth + 1 });
        }
      } finally { handle.closeSync(); }
    }
  } catch (error) {
    if (error.code === "ENOENT") continue;
    throw error;
  }
  for (const entry of entries) {
    if (!/\.(service|socket|timer)$/.test(entry.name)) continue;
    const file = path.join(entry.parentPath, entry.name);
    if (/openclaw/i.test(entry.name) || /openclaw/i.test(fs.readFileSync(file, "utf8"))) fail(`service definition exists at ${file}`);
  }
}
console.log("==> Verified idle container: no Gateway process or service definition");
NODE
}

run_update_smoke() {
  if [[ -z "$UPDATE_EXPECT_VERSION" ]]; then
    echo "ERROR: OPENCLAW_INSTALL_UPDATE_EXPECT_VERSION is required for update mode" >&2
    return 1
  fi
  if [[ -z "$UPDATE_TAG_URL" ]]; then
    echo "ERROR: OPENCLAW_INSTALL_UPDATE_TAG_URL is required for update mode" >&2
    return 1
  fi

  resolve_update_baseline_version

  echo "package=$PACKAGE_NAME baseline=$UPDATE_BASELINE_VERSION target=$UPDATE_EXPECT_VERSION"
  echo "==> Install baseline release"
  if [[ -n "$UPDATE_BASELINE_TAG_URL" ]]; then
    npm_install_global "install baseline release" --omit=optional "$UPDATE_BASELINE_TAG_URL"
  else
    npm_install_global "install baseline release" --omit=optional "${PACKAGE_NAME}@${UPDATE_BASELINE_VERSION}"
  fi
  print_install_audit "baseline install"
  verify_installed_cli "$PACKAGE_NAME" "$UPDATE_BASELINE_VERSION"

  assert_update_smoke_offline
  # The idle container owns no Gateway service; exercise the baseline updater
  # before checking the candidate's already-current idle behavior independently.
  run_update_candidate "$UPDATE_BASELINE_VERSION" applied --no-restart
  echo "==> Verify candidate already-current no-op without a Gateway service"
  run_update_candidate "$UPDATE_EXPECT_VERSION" already-current
  assert_update_smoke_offline
  verify_candidate_ai_runtime
  echo "OK"
}


# Published 9.4 continues in its old process after a successful package swap.
# Accept only the observed 9.4 -> 9.5 warning, after JSON and fresh CLI checks;
# another executable on PATH or a fresh process warning is still real skew.
verify_historical_self_update_warning() {
  local stderr="$1" outcome="$2" updater_status="$3"
  [[ "$PACKAGE_NAME" == "openclaw" && "$UPDATE_BASELINE_VERSION" == "2026.9.4" &&
     "$UPDATE_EXPECT_VERSION" == "2026.9.5" &&
     "$outcome" == "applied" && "$updater_status" == "0" ]] || return 1
  local line warning_count=0
  while IFS= read -r line; do
    [[ "$line" == *"config was written by version"* ]] || continue
    [[ "$line" == "Your OpenClaw config was written by version 2026.9.5, but this command is running 2026.9.4." ]] || return 1
    warning_count=$((warning_count + 1))
  done <<<"$stderr"
  [[ "$warning_count" == "1" ]] || return 1

  local cmd_path npm_root fresh_output fresh_version
  cmd_path="$(bash --noprofile --norc -c 'hash -r; command -v "$1"' _ "$PACKAGE_NAME")" || return 1
  npm_root="$(quiet_npm root -g)" || return 1
  # Bind the fresh PATH entry to the global package actually updated, not a
  # different installation that happens to print the expected version.
  node - "$cmd_path" "$npm_root/$PACKAGE_NAME" "$UPDATE_EXPECT_VERSION" <<'NODE' || return 1
const fs = require("node:fs");
const path = require("node:path");
const assert = require("node:assert/strict");
const [command, root, expected] = process.argv.slice(2);
const manifest = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8"));
const bin = typeof manifest.bin === "string" ? manifest.bin : manifest.bin?.[manifest.name];
assert.equal(manifest.version, expected);
assert.equal(typeof bin, "string");
assert.equal(fs.realpathSync(command), fs.realpathSync(path.join(root, bin)));
NODE
  fresh_output="$("$cmd_path" --version 2>&1)" || return 1
  [[ "$fresh_output" != *"config was written by version"* ]] || return 1
  fresh_version="$(extract_openclaw_semver "$fresh_output")" || return 1
  [[ "$fresh_version" == "$UPDATE_EXPECT_VERSION" ]]
}

# Release-aware baselines (2026.12.1+) honor --no-restart by preparing the
# candidate; the next Gateway start activates it. Require the same update run
# to settle, then check an ordinary restart before returning the container to idle.
activate_prepared_update() {
  local run_id="$1" expected_build="$2"
  local gateway_token
  gateway_token="$(node -p 'require("node:crypto").randomBytes(24).toString("hex")')"
  local gateway_log gateway_pid gateway_port status_json settled=""
  gateway_log="$(mktemp)"
  gateway_port="$(node -e 'const s=require("node:net").createServer().listen(0,"127.0.0.1",()=>{process.stdout.write(String(s.address().port));s.close();})')"
  echo "==> Activate prepared release with one Gateway start (run $run_id)"
  OPENCLAW_GATEWAY_TOKEN="$gateway_token" OPENCLAW_ALLOW_ROOT=1 openclaw gateway run --allow-unconfigured --bind loopback --port "$gateway_port" \
    >"$gateway_log" 2>&1 &
  gateway_pid=$!
  local attempt
  for attempt in $(seq 1 150); do
    if ! kill -0 "$gateway_pid" 2>/dev/null; then
      echo "ERROR: Gateway exited before the prepared update settled" >&2
      cat "$gateway_log" >&2
      return 1
    fi
    status_json="$(OPENCLAW_GATEWAY_PORT="$gateway_port" OPENCLAW_GATEWAY_TOKEN="$gateway_token" \
      OPENCLAW_ALLOW_ROOT=1 openclaw update status --json 2>/dev/null || true)"
    settled="$(
      RUN_ID="$run_id" EXPECTED_BUILD="$expected_build" EXPECTED_VERSION="$UPDATE_EXPECT_VERSION" \
        STATUS_JSON="$status_json" node -e '
const fs = require("node:fs");
const path = require("node:path");
let lastRun, releaseStatus;
try { ({ lastRun, releaseStatus } = JSON.parse(process.env.STATUS_JSON)); } catch {}
if (lastRun?.runId === process.env.RUN_ID && lastRun.phase === "finished") {
  if (lastRun.status !== "succeeded") {
    process.stdout.write(String(lastRun.status));
  } else if (releaseStatus?.gateway?.kind === "responding") {
    const { selectedRelease, gateway } = releaseStatus;
    const { EXPECTED_BUILD, EXPECTED_VERSION } = process.env;
    process.stdout.write(
      selectedRelease?.build === EXPECTED_BUILD && selectedRelease.version === EXPECTED_VERSION &&
      gateway.buildId === EXPECTED_BUILD && gateway.version === EXPECTED_VERSION
        ? "succeeded" : "selected or serving build did not match prepared candidate",
    );
  }
  process.exit(0);
}
// The launcher restores the baseline before its Gateway records the failure.
let trial;
try {
  trial = JSON.parse(fs.readFileSync(path.join(require("node:os").homedir(), ".openclaw/git-install/releases/.trial"), "utf8"));
} catch {}
if (trial?.runId === process.env.RUN_ID && trial.phase === "rolled-back") {
  process.stdout.write(`trial rolled back: ${trial.outcome?.reason ?? "unknown"}`);
}'
    )"
    [[ -z "$settled" ]] || break
    sleep 2
  done
  kill -TERM "$gateway_pid" 2>/dev/null || true
  wait "$gateway_pid" 2>/dev/null || true
  if [[ "$settled" != "succeeded" ]]; then
    echo "ERROR: prepared update $run_id did not settle as succeeded (got ${settled:-no terminal run})" >&2
    cat "$gateway_log" >&2
    return 1
  fi
  echo "==> Restart activated release without a pending trial"
  gateway_port="$(node -e 'const s=require("node:net").createServer().listen(0,"127.0.0.1",()=>{process.stdout.write(String(s.address().port));s.close();})')"
  OPENCLAW_ALLOW_ROOT=1 openclaw gateway run --allow-unconfigured --bind loopback --port "$gateway_port" \
    >"$gateway_log" 2>&1 &
  gateway_pid=$!
  local ready=0
  for attempt in $(seq 1 150); do
    if ! kill -0 "$gateway_pid" 2>/dev/null; then
      break
    fi
    if curl -fsS --max-time 5 "http://127.0.0.1:$gateway_port/readyz" >/dev/null 2>&1; then
      ready=1
      break
    fi
    sleep 2
  done
  kill -TERM "$gateway_pid" 2>/dev/null || true
  wait "$gateway_pid" 2>/dev/null || true
  if [[ "$ready" != "1" ]]; then
    echo "ERROR: activated release did not become ready on its next start" >&2
    cat "$gateway_log" >&2
    return 1
  fi
  rm -f "$gateway_log"
  echo "==> Prepared update $run_id activated and settled"
}

run_update_candidate() {
  local UPDATE_BASELINE_VERSION="$1"
  local expected_outcome="$2"
  shift 2
  echo "==> Run openclaw update from host-served tgz (from $UPDATE_BASELINE_VERSION)"
  local update_status
  local update_stderr_file
  local update_stderr
  update_stderr_file="$(mktemp)"
  local package_root build_info installed_build_before prepared_run_file
  prepared_run_file="$(mktemp)"
  package_root="$(quiet_npm root -g)/$PACKAGE_NAME"
  if [[ -f "$package_root/.openclaw-launcher" ]]; then
    package_root="$HOME/.openclaw/git-install/openclaw"
  fi
  build_info="$package_root/dist/build-info.json"
  installed_build_before="$(node -p 'require(process.argv[1]).buildId' "$build_info" 2>/dev/null || true)"
  set +e
  UPDATE_JSON="$(
    run_with_heartbeat "openclaw update" \
      env npm_config_omit=optional NPM_CONFIG_OMIT=optional OPENCLAW_ALLOW_ROOT=1 \
      OPENCLAW_UPDATE_PACKAGE_SPEC="$UPDATE_TAG_URL" \
      openclaw update --channel stable --tag "$UPDATE_TAG_URL" --yes --json "$@" 2>"$update_stderr_file"
  )"
  update_status=$?
  set -e
  update_stderr="$(cat "$update_stderr_file")"
  rm -f "$update_stderr_file"
  printf "%s\n" "$UPDATE_JSON"
  if [[ -n "$update_stderr" ]]; then
    printf "%s\n" "$update_stderr" >&2
  fi
  if [[ "$update_status" -ne 0 ]]; then
    if is_self_swapped_package_process_exit "$update_stderr"; then
      echo "WARN: legacy updater process exited after self-swap; validating update JSON and installed CLI" >&2
    else
      echo "ERROR: openclaw update failed with exit code $update_status" >&2
      return "$update_status"
    fi
  fi

  UPDATE_JSON="$UPDATE_JSON" \
    UPDATE_EXPECT_VERSION="$UPDATE_EXPECT_VERSION" \
    UPDATE_BASELINE_VERSION="$UPDATE_BASELINE_VERSION" \
    UPDATE_EXPECT_OUTCOME="$expected_outcome" \
    UPDATE_TAG_URL="$UPDATE_TAG_URL" \
    BUILD_INFO="$build_info" \
    INSTALLED_BUILD_BEFORE="$installed_build_before" \
    PREPARED_RUN_FILE="$prepared_run_file" \
    node - <<'NODE'
function parseFirstJsonObject(raw) {
  const start = raw.indexOf("{");
  if (start < 0) {
    throw new Error("missing update JSON object");
  }
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let index = start; index < raw.length; index += 1) {
    const char = raw[index];
    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (char === "\\") {
        escaped = true;
      } else if (char === '"') {
        inString = false;
      }
      continue;
    }
    if (char === '"') {
      inString = true;
    } else if (char === "{") {
      depth += 1;
    } else if (char === "}") {
      depth -= 1;
      if (depth === 0) {
        return JSON.parse(raw.slice(start, index + 1));
      }
    }
  }
  throw new Error("unterminated update JSON object");
}

const payload = parseFirstJsonObject(process.env.UPDATE_JSON || "{}");
const expectedVersion = String(process.env.UPDATE_EXPECT_VERSION || "");
const baselineVersion = String(process.env.UPDATE_BASELINE_VERSION || "");
const expectedUrl = String(process.env.UPDATE_TAG_URL || "");
const expectedOutcome = process.env.UPDATE_EXPECT_OUTCOME || "applied";
const allowLegacySameVersionApply =
  process.env.OPENCLAW_INSTALL_ALLOW_LEGACY_SAME_VERSION_APPLY === "1";
if (!["applied", "already-current"].includes(expectedOutcome)) {
  throw new Error(`unknown expected update outcome ${expectedOutcome}`);
}
const noOp = expectedOutcome === "already-current";
function verifyInstalledBuild(expectedBuild = process.env.INSTALLED_BUILD_BEFORE) {
  const fs = require("node:fs");
  const before = String(process.env.INSTALLED_BUILD_BEFORE || "");
  const after = JSON.parse(fs.readFileSync(String(process.env.BUILD_INFO || ""), "utf8")).buildId;
  if (!before || before !== expectedBuild || after !== before) {
    throw new Error(`already-current update changed or omitted installed build identity: ${before} -> ${after}`);
  }
}

// A CLI result can wrap the run record and still carry its own runId.
const wrappedRun = noOp && Object.hasOwn(payload, "run");
if (wrappedRun) {
  const run = payload.run;
  if (typeof payload.runId !== "string" || !payload.runId || run?.runId !== payload.runId) {
    throw new Error("unexpected wrapped update run identity");
  }
  if (run.phase !== "finished" || run.status !== "skipped" || run.reason !== "already-current") {
    throw new Error("expected terminal skipped already-current update run");
  }
  if (!expectedUrl || run.target?.tag !== expectedUrl || run.target.version !== expectedVersion ||
      run.target.channel !== "stable" || run.target.kind !== "package") {
    throw new Error("unexpected wrapped update run target");
  }
  if (run.before?.version !== baselineVersion || run.after?.version !== expectedVersion ||
      run.before.buildId !== payload.before?.buildId || run.after.buildId !== payload.after?.buildId) {
    throw new Error("wrapped update run versions or builds disagree with CLI result");
  }
  // The wrapped ledger marks its validation phase skipped on the no-op path.
  if (!Array.isArray(run.steps) || run.steps.some((step) =>
    typeof step?.step !== "string" ||
    ["activating", "restarting", "package-swap", "global install swap"].includes(step.step) ||
    (step.step === "validating" && step.status !== "skipped")
  )) {
    throw new Error("wrapped update run had malformed steps or validated or activated a release");
  }
} else if (noOp && typeof payload.runId === "string") {
  // Release-aware updaters (src/update) can report the bare update run record.
  if (payload.phase !== "finished" || payload.status !== "skipped" || payload.reason !== "already-current") {
    throw new Error(
      `expected skipped already-current update record, got ${JSON.stringify([payload.status, payload.reason, payload.phase])}`,
    );
  }
  if ((payload.before?.version ?? null) !== baselineVersion || payload.target?.version !== expectedVersion) {
    throw new Error(`unexpected update record versions ${JSON.stringify([payload.before, payload.target])}`);
  }
  const recordSteps = Array.isArray(payload.steps) ? payload.steps : [];
  if (!recordSteps.some((step) => step?.step === "prepare:pack" && step.status === "completed")) {
    throw new Error("already-current update record did not stage the requested artifact");
  }
  if (recordSteps.some((step) => ["validating", "activating"].includes(step?.step))) {
    throw new Error("already-current update record validated or activated a release");
  }
  if (typeof payload.before?.buildId !== "string" || !payload.before.buildId) {
    throw new Error("already-current update record omitted the serving build identity");
  }
  verifyInstalledBuild(payload.before.buildId);
  console.log("Verified already-current no-op: artifact staged, installed build unchanged, no activation");
  process.exit(0);
}
if (!noOp && typeof payload.runId === "string" && payload.phase === "activating" &&
    payload.status === "running") {
  if ((payload.before?.version ?? null) !== baselineVersion || payload.after?.version !== expectedVersion ||
      payload.target?.version !== expectedVersion) {
    throw new Error(`unexpected prepared update versions ${JSON.stringify([payload.before, payload.after, payload.target])}`);
  }
  const recordSteps = Array.isArray(payload.steps) ? payload.steps : [];
  for (const name of ["staging", "validating"]) {
    if (!recordSteps.some((step) => step?.step === name && step.status === "completed")) {
      throw new Error(`prepared update did not complete ${name}`);
    }
  }
  if (typeof payload.after.buildId !== "string" || !payload.after.buildId) {
    throw new Error("prepared update omitted candidate build identity");
  }
  require("node:fs").writeFileSync(
    String(process.env.PREPARED_RUN_FILE || ""), [payload.runId, payload.after.buildId].join("\t"),
  );
  console.log("Verified prepared update: candidate staged and validated, activation pending");
  process.exit(0);
}
const legacySameVersionApply = noOp && allowLegacySameVersionApply && payload.status === "ok";
const expectedStatus = noOp && !legacySameVersionApply ? "skipped" : "ok";
if (payload.status !== expectedStatus) {
  throw new Error(`expected update status ${expectedStatus}, got ${JSON.stringify(payload.status)}`);
}
if ((payload.before?.version ?? null) !== baselineVersion) {
  throw new Error(
    `expected before.version ${baselineVersion}, got ${JSON.stringify(payload.before?.version)}`,
  );
}
if ((payload.after?.version ?? null) !== expectedVersion) {
  throw new Error(
    `expected after.version ${expectedVersion}, got ${JSON.stringify(payload.after?.version)}`,
  );
}
if (noOp && !legacySameVersionApply ? payload.reason !== "already-current" : payload.reason != null) {
  throw new Error(`unexpected update reason ${JSON.stringify(payload.reason)}`);
}
const steps = Array.isArray(payload.steps) ? payload.steps : [];
// Published drivers use the display label; current candidates use the stable step ID.
const updateStep = steps.find((step) =>
  step?.name === "package-install" || step?.name === "global update",
);
if (!updateStep) {
  throw new Error("missing package install step in update JSON");
}
if (Number(updateStep.exitCode ?? 1) !== 0) {
  throw new Error(`package install step failed: ${JSON.stringify(updateStep)}`);
}
if (typeof updateStep.command !== "string" || !(wrappedRun
  ? updateStep.command.split(/\s+/).includes(expectedUrl)
  : updateStep.command.includes(expectedUrl))) {
  throw new Error(`package install step missing expected tgz URL: ${JSON.stringify(updateStep)}`);
}
if (noOp && !legacySameVersionApply) {
  if (baselineVersion !== expectedVersion || typeof payload.before?.buildId !== "string" ||
      !payload.before.buildId || payload.after?.buildId !== payload.before.buildId) {
    throw new Error("already-current update changed or omitted installed build identity");
  }
  const allowedNoOpSteps = new Set(["package-install", "global update", "recovery-artifact-cleanup"]);
  const cleanupSteps = steps.filter((step) => step?.name === "recovery-artifact-cleanup");
  if (cleanupSteps.length > 1 || cleanupSteps.some((step) => Number(step.exitCode ?? 1) !== 0) ||
      steps.some((step) => !allowedNoOpSteps.has(step?.name))) {
    throw new Error("already-current update performed unexpected activation or maintenance steps");
  }
  if (wrappedRun) {
    verifyInstalledBuild(payload.before.buildId);
  }
  console.log("Verified already-current no-op: package staged, installed build unchanged, no activation");
  process.exit(0);
}
if (legacySameVersionApply && baselineVersion !== expectedVersion) {
  throw new Error("legacy same-version update changed the installed version");
}
const doctorStep = steps.find((step) => step?.name === "openclaw doctor");
// Every baseline that passes verify_installed_cli implements this contract;
// the sole earlier npm artifact has no CLI and cannot reach this parser.
if (!doctorStep) {
  throw new Error("missing openclaw doctor step in update JSON");
}
// Exit 86 is the updater's explicit recoverable post-install doctor contract.
const doctorSucceeded = doctorStep.exitCode === 0;
const doctorWasAdvisory =
  doctorStep.exitCode === 86 &&
  doctorStep.advisory?.kind === "package-post-install-doctor";
if (!doctorSucceeded && !doctorWasAdvisory) {
  throw new Error(`openclaw doctor step failed: ${JSON.stringify(doctorStep)}`);
}
NODE

  local prepared_run_id prepared_build_id
  IFS=$'\t' read -r prepared_run_id prepared_build_id < "$prepared_run_file" || true
  rm -f "$prepared_run_file"
  if [[ -n "$prepared_run_id" ]]; then
    activate_prepared_update "$prepared_run_id" "$prepared_build_id"
  fi

  echo "==> Verify updated version"
  print_install_audit "updated install"
  verify_installed_cli "$PACKAGE_NAME" "$UPDATE_EXPECT_VERSION"

  if [[ "$update_stderr" == *"config was written by version"* ]]; then
    if verify_historical_self_update_warning "$update_stderr" "$expected_outcome" "$update_status"; then
      echo "WARN: published 2026.9.4 updater emitted its old-process warning; fresh PATH and global install verified as 2026.9.5" >&2
    else
      echo "ERROR: openclaw update emitted a self-update version-skew warning" >&2
      return 1
    fi
  fi
}

run_npm_global_smoke() {
  if [[ -z "$UPDATE_EXPECT_VERSION" ]]; then
    echo "ERROR: OPENCLAW_INSTALL_UPDATE_EXPECT_VERSION is required for npm-global mode" >&2
    return 1
  fi
  if [[ -z "$UPDATE_TAG_URL" ]]; then
    echo "ERROR: OPENCLAW_INSTALL_UPDATE_TAG_URL is required for npm-global mode" >&2
    return 1
  fi

  resolve_update_baseline_version

  echo "package=$PACKAGE_NAME baseline=$UPDATE_BASELINE_VERSION target=$UPDATE_EXPECT_VERSION"
  echo "==> Direct npm global install candidate"
  npm_install_global "direct npm global install candidate" "$UPDATE_TAG_URL"
  print_install_audit "direct npm fresh install"
  verify_installed_cli "$PACKAGE_NAME" "$UPDATE_EXPECT_VERSION"

  echo "==> Direct npm global install baseline"
  if [[ -n "$UPDATE_BASELINE_TAG_URL" ]]; then
    npm_install_global "direct npm global install baseline" "$UPDATE_BASELINE_TAG_URL"
  else
    npm_install_global "direct npm global install baseline" "${PACKAGE_NAME}@${UPDATE_BASELINE_VERSION}"
  fi
  print_install_audit "direct npm baseline install"
  verify_installed_cli "$PACKAGE_NAME" "$UPDATE_BASELINE_VERSION"

  echo "==> Direct npm global update candidate"
  npm_install_global "direct npm global update candidate" "$UPDATE_TAG_URL"
  print_install_audit "direct npm updated install"
  verify_installed_cli "$PACKAGE_NAME" "$UPDATE_EXPECT_VERSION"

  echo "OK"
}

run_freshness_smoke() {
  local freshness_spec="${PACKAGE_NAME}@${FRESHNESS_VERSION}"
  local expected_version
  local current_npm_version
  local policy_home
  local plain_stdout_file
  local plain_stderr_file
  local plain_status
  policy_home="$(mktemp -d)"
  plain_stdout_file="$(mktemp)"
  plain_stderr_file="$(mktemp)"
  printf "min-release-age=%s\n" "$FRESHNESS_MIN_RELEASE_AGE" >"${policy_home}/.npmrc"

  current_npm_version="$(npm --version 2>/dev/null || true)"
  if [[ "$current_npm_version" != "$FRESHNESS_NPM_VERSION" ]]; then
    echo "==> Install npm with min-release-age support: npm@$FRESHNESS_NPM_VERSION"
    npm_install_global "install npm freshness-capable release" "npm@${FRESHNESS_NPM_VERSION}"
  fi

  expected_version="$(quiet_npm view "$freshness_spec" version 2>/dev/null || true)"
  if [[ -z "$expected_version" ]]; then
    echo "ERROR: failed to resolve $freshness_spec" >&2
    return 1
  fi

  echo "package=$PACKAGE_NAME version=$FRESHNESS_VERSION resolved=$expected_version npm=$(npm --version) min_release_age=$FRESHNESS_MIN_RELEASE_AGE"
  echo "==> Verify user npm freshness policy blocks plain npm install"
  set +e
  HOME="$policy_home" NPM_CONFIG_USERCONFIG="${policy_home}/.npmrc" \
    timeout --kill-after=30s "${INSTALL_COMMAND_TIMEOUT}s" \
      npm \
      --loglevel=error \
      --logs-max=0 \
      --no-update-notifier \
      --no-fund \
      --no-audit \
      --no-progress \
      install -g "$freshness_spec" \
    >"$plain_stdout_file" 2>"$plain_stderr_file"
  plain_status=$?
  set -e
  if [[ "$plain_status" -eq 0 ]]; then
    echo "ERROR: plain npm install unexpectedly succeeded under min-release-age policy" >&2
    return 1
  fi
  if ! grep -Eiq "No matching version|No versions available|ETARGET|ENOVERSIONS|notarget|min-release-age|minimum release age|before" \
    "$plain_stdout_file" "$plain_stderr_file"; then
    echo "ERROR: plain npm install failed without expected freshness evidence" >&2
    cat "$plain_stdout_file"
    cat "$plain_stderr_file" >&2
    return 1
  fi

  echo "==> Run installer with same npm freshness policy"
  HOME="$policy_home" \
  NPM_CONFIG_USERCONFIG="${policy_home}/.npmrc" \
  OPENCLAW_NO_ONBOARD=1 \
  OPENCLAW_NO_PROMPT=1 \
    run_installer_pipeline \
      "$INSTALL_URL" \
      --install-method npm \
      --version "$FRESHNESS_VERSION" \
      --no-prompt \
      --no-onboard

  echo "==> Verify installed version"
  print_install_audit "freshness install"
  verify_installed_cli "$PACKAGE_NAME" "$expected_version"

  echo "OK"
}

case "$SMOKE_MODE" in
  install)
    run_install_smoke
    ;;
  update)
    run_update_smoke
    ;;
  npm-global)
    run_npm_global_smoke
    ;;
  freshness)
    run_freshness_smoke
    ;;
  *)
    echo "ERROR: unsupported OPENCLAW_INSTALL_SMOKE_MODE=$SMOKE_MODE" >&2
    exit 1
    ;;
esac
