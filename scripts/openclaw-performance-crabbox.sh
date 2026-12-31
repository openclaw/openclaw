#!/usr/bin/env bash
set -euo pipefail

readonly SUT_USER="openclaw-sut"
readonly RUNNER_USER="openclaw-bench"
readonly NODE_VERSION="24.22.1"
readonly NODE_SHA256="6c172a9ab6718f7b801fb5a7bd486af2ee5e32758086a04b84fcce2aa77095e6"
readonly PNPM_VERSION="12.15.0"
readonly CRABBOX_COMMIT="8ba71f913bbe57285ae29af45ef0d8ec6712477d"
readonly ISOLATED_ROOT="/srv/openclaw-performance"
readonly ISOLATED_HARNESS="/opt/openclaw-performance/harness"
readonly ISOLATED_RESULTS="/home/${RUNNER_USER}/results"
readonly MAX_ARTIFACT_FILES=256
readonly MAX_ARTIFACT_BYTES=250000000
readonly MAX_ARTIFACT_FILE_BYTES=50000000
VERIFY_TMP=""

die() {
  printf 'openclaw-performance-crabbox: %s\n' "$*" >&2
  exit 1
}

require_sha() {
  [[ "$2" =~ ^[0-9a-f]{40}$ ]] || die "$1 must be a 40-character lowercase SHA"
}

require_scalar() {
  [[ -n "$2" && ${#2} -le 256 && "$2" != *$'\n'* && "$2" != *$'\r'* ]] ||
    die "$1 must be a single line of at most 256 characters"
}

file_size() {
  stat -c %s "$1" 2>/dev/null || stat -f %z "$1"
}

file_sha256() {
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum "$1" | cut -d' ' -f1
  else
    shasum -a 256 "$1" | cut -d' ' -f1
  fi
}

as_sut() {
  local uid
  uid="$(id -u "$SUT_USER")"
  runuser -u "$SUT_USER" -- /usr/bin/env -C "/home/${SUT_USER}" -i \
    HOME="/home/${SUT_USER}" \
    XDG_CACHE_HOME="/home/${SUT_USER}/.cache" \
    XDG_RUNTIME_DIR="/run/user/${uid}" \
    DBUS_SESSION_BUS_ADDRESS="unix:path=/run/user/${uid}/bus" \
    PATH="/home/${SUT_USER}/.local/node_modules/.bin:/opt/node-v${NODE_VERSION}/bin:/opt/openclaw-performance:/usr/bin:/bin" \
    GIT_CONFIG_GLOBAL=/dev/null \
    GIT_CONFIG_SYSTEM=/dev/null \
    GIT_TERMINAL_PROMPT=0 \
    pnpm_config_pm_on_fail=ignore \
    CI=1 \
    OPENCLAW_SKIP_CHANNELS=1 \
    OPENCLAW_SKIP_CRON=1 \
    "$@"
}

as_runner() {
  runuser -u "$RUNNER_USER" -- /usr/bin/env -C "/home/${RUNNER_USER}" -i \
    HOME="/home/${RUNNER_USER}" \
    XDG_CACHE_HOME="/home/${RUNNER_USER}/.cache" \
    PATH="/home/${RUNNER_USER}/.local/node_modules/.bin:/opt/node-v${NODE_VERSION}/bin:/usr/bin:/bin" \
    GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_SYSTEM=/dev/null GIT_TERMINAL_PROMPT=0 CI=1 \
    "$@"
}

candidate_environment() {
  printf '%s\n' \
    "HOME=/home/${SUT_USER}" \
    "XDG_CACHE_HOME=/home/${SUT_USER}/.cache" \
    "XDG_RUNTIME_DIR=/run/user/$(id -u "$SUT_USER")" \
    "DBUS_SESSION_BUS_ADDRESS=unix:path=/run/user/$(id -u "$SUT_USER")/bus" \
    "PATH=/home/${SUT_USER}/.local/node_modules/.bin:/opt/node-v${NODE_VERSION}/bin:/opt/openclaw-performance:/usr/bin:/bin" \
    GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_SYSTEM=/dev/null GIT_TERMINAL_PROMPT=0 \
    pnpm_config_pm_on_fail=ignore \
    CI=1 OPENCLAW_SKIP_CHANNELS=1 OPENCLAW_SKIP_CRON=1
}

as_candidate() {
  local entry env_args=()
  while IFS= read -r entry; do env_args+=("$entry"); done < <(candidate_environment)
  /usr/bin/sudo -n -u "$SUT_USER" -- /usr/bin/env -C "/home/${SUT_USER}" -i "${env_args[@]}" "$@"
}

candidate_transport() {
  candidate_environment | jq -Rn --arg binary "$1" --arg user "$SUT_USER" --arg launcher "$0" '
    [inputs | capture("^(?<key>[^=]+)=(?<value>.*)$")] | from_entries |
    {prefix:["/usr/bin/sudo","-n","-u",$user,"--"],binary:$binary,env:.,cwd:.HOME,
      gatewayProxy:[$launcher,"__candidate-gateway"],cleanupProxy:[$launcher,"__candidate-cleanup"]}'
}

candidate_gateway_proxy() {
  local scope="${OPENCLAW_QA_SOURCE_RUNTIME_ID:-}"
  [[ "$scope" =~ ^[0-9a-f-]{36}$ ]] || die "invalid source runtime scope"
  local projection="/home/${SUT_USER}/qa-source-runtime/$scope"
  [[ -f "${OPENCLAW_CONFIG_PATH:-}" && ! -L "$OPENCLAW_CONFIG_PATH" ]] || die "source config is missing"
  as_candidate mkdir -p "$projection" "$projection/home" "$projection/state" "$projection/tmp" \
    "$projection/xdg-config" "$projection/xdg-data" "$projection/xdg-cache" "$projection/workspace"
  local source_root
  source_root="$(dirname "$OPENCLAW_CONFIG_PATH")"
  jq --arg source "$source_root" --arg target "$projection" \
    'walk(if type == "string" then split($source) | join($target) else . end)' \
    < "$OPENCLAW_CONFIG_PATH" | as_candidate tee "$projection/openclaw.json" >/dev/null
  local name entries=()
  while IFS= read -r name; do
    case "$name" in
      OPENCLAW_* | XDG_*)
        [[ "$name" =~ ^[A-Z0-9_]+$ ]] || die "invalid source environment key"
        entries+=("$name=${!name}") ;;
    esac
  done < <(compgen -e)
  as_candidate /usr/bin/env "${entries[@]}" \
    "HOME=$projection/home" "OPENCLAW_HOME=$projection/home" \
    "OPENCLAW_STATE_DIR=$projection/state" "OPENCLAW_CONFIG_PATH=$projection/openclaw.json" \
    "OPENCLAW_OAUTH_DIR=$projection/state/credentials" "OPENCLAW_QA_TEMP_ROOT=$projection" \
    "TMPDIR=$projection/tmp" "TMP=$projection/tmp" "TEMP=$projection/tmp" \
    "XDG_CONFIG_HOME=$projection/xdg-config" "XDG_DATA_HOME=$projection/xdg-data" \
    "XDG_CACHE_HOME=$projection/xdg-cache" \
    "/opt/node-v${NODE_VERSION}/bin/node" "$@"
}

candidate_gateway_cleanup() {
  [[ "$1" =~ ^[0-9a-f-]{36}$ ]] || die "invalid source runtime cleanup scope"
  as_candidate rm -rf -- "/home/${SUT_USER}/qa-source-runtime/$1"
}

clone_exact() {
  local repository="$1" sha="$2" destination="$3" owner="$4"
  local executor=as_sut
  [[ "$owner" != "$RUNNER_USER" ]] || executor=as_runner
  install -d -m 0700 -o "$owner" -g "$owner" "$destination"
  "$executor" /usr/bin/git -C "$destination" init -b main
  "$executor" /usr/bin/git -C "$destination" remote add origin "https://github.com/${repository}.git"
  "$executor" /usr/bin/git -C "$destination" fetch --filter=blob:none --depth=1 origin "$sha"
  "$executor" /usr/bin/git -C "$destination" checkout --detach FETCH_HEAD
  [[ "$("$executor" /usr/bin/git -C "$destination" rev-parse HEAD)" == "$sha" ]] ||
    die "${repository} checkout drifted"
  [[ "$("$executor" /usr/bin/git -C "$destination" remote get-url origin)" == "https://github.com/${repository}.git" ]] ||
    die "${repository} origin changed"
}

install_toolchain() {
  export DEBIAN_FRONTEND=noninteractive
  apt-get update -qq
  apt-get install -y -qq ca-certificates curl git iptables jq procps sudo tar xz-utils >/dev/null

  local node_root="/opt/node-v${NODE_VERSION}" node_archive="/tmp/node.tar.xz"
  curl -fsSL --proto '=https' --tlsv1.2 --max-time 180 \
    "https://nodejs.org/dist/v${NODE_VERSION}/node-v${NODE_VERSION}-linux-x64.tar.xz" \
    -o "$node_archive"
  echo "${NODE_SHA256}  ${node_archive}" | sha256sum -c -
  rm -rf "$node_root"
  install -d -o root -g root -m 0755 "$node_root"
  # Archive builder UIDs can match the newly created SUT user on hosted runners.
  tar --no-same-owner -xJf "$node_archive" -C "$node_root" --strip-components=1
  [[ "$("$node_root/bin/node" --version)" == "v${NODE_VERSION}" ]] || die "Node version mismatch"


}

prepare_metadata_denial() {
  local user="$1" executor="$2" uid
  uid="$(id -u "$user")"
  local firewall destination curl_bin curl_version family url http_code probe_status
  for firewall in iptables ip6tables; do
    command -v "$firewall" >/dev/null || die "metadata protection requires ${firewall}"
  done
  curl_bin="$(command -v curl)" || die "metadata protection requires curl"
  [[ "$curl_bin" == /* && -x "$curl_bin" ]] || die "metadata curl is not an executable path"
  curl_version="$("$executor" "$curl_bin" -q --version)" || die "metadata curl is unavailable to $user"
  grep -Eq '^Protocols:.*[[:space:]]http([[:space:]]|$)' <<< "$curl_version" &&
    grep -Eq '^Features:.*[[:space:]]IPv6([[:space:]]|$)' <<< "$curl_version" ||
    die "metadata curl requires HTTP and IPv6 support"

  for destination in 169.254.169.254/32 169.254.170.2/32 fd00:ec2::254/128; do
    firewall=iptables
    [[ "$destination" != fd00:* ]] || firewall=ip6tables
    "$firewall" -I OUTPUT -m owner --uid-owner "$uid" -d "$destination" -j REJECT ||
      die "metadata reject rule insertion failed"
    "$firewall" -C OUTPUT -m owner --uid-owner "$uid" -d "$destination" -j REJECT ||
      die "metadata reject rule verification failed"
  done
  for family in 4 6; do
    url='http://169.254.169.254/latest/meta-data/'
    [[ "$family" != 6 ]] || url='http://[fd00:ec2::254]/latest/meta-data/'
    probe_status=0

    http_code="$(
      status=0
      "$executor" "$curl_bin" -q "-${family}" --noproxy '*' --silent \
        --connect-timeout 1 --max-time 2 --output /dev/null --write-out '%{http_code}' \
        "$url" 2>/dev/null || status=$?
      printf '.'
      exit "$status"
    )" || probe_status=$?
    [[ "$probe_status" == 7 && "$http_code" == "000." ]] ||
      die "$user IPv${family} metadata denial was not verified"
  done
}

prepare_sut() {
  ! id "$SUT_USER" >/dev/null 2>&1 || die "dedicated lease already has ${SUT_USER}"
  useradd --create-home --shell /bin/bash --user-group "$SUT_USER"
  local uid
  uid="$(id -u "$SUT_USER")"

  install -d -m 0700 -o "$SUT_USER" -g "$SUT_USER" "/home/${SUT_USER}/.cache"
  [[ -z "$(find "/home/${SUT_USER}/.cache" -mindepth 1 -print -quit)" ]] ||
    die "SUT cache is not empty"
  for credential_path in .aws .config/gh .gitconfig .npmrc; do
    [[ ! -e "/home/${SUT_USER}/${credential_path}" ]] ||
      die "SUT home unexpectedly contains ${credential_path}"
  done
  if as_sut sudo -n true >/dev/null 2>&1; then
    die "SUT unexpectedly has sudo"
  fi
  prepare_metadata_denial "$SUT_USER" as_sut

  local dirty_env
  dirty_env="$(as_sut env | grep -E '^(ACTIONS_|AWS_|CRABBOX_|GITHUB_|RUNNER_)' || true)"
  [[ -z "$dirty_env" ]] || die "SUT inherited control-plane environment"

  loginctl enable-linger "$SUT_USER"
  systemctl start "user@${uid}.service"
  [[ -S "/run/user/${uid}/systemd/private" ]] || die "SUT systemd user session is unavailable"
}

prepare_runner() {
  # Hosted runner images may ship /opt writable; seal harness ancestors before candidate code runs.
  install -d -o root -g root -m 0755 /opt /usr/local/libexec
  ! id "$RUNNER_USER" >/dev/null 2>&1 || die "dedicated lease already has ${RUNNER_USER}"
  useradd --create-home --shell /bin/bash --user-group "$RUNNER_USER"
  chmod 0700 "/home/${RUNNER_USER}" "/home/${SUT_USER}"
  install -d -m 0700 -o "$RUNNER_USER" -g "$RUNNER_USER" \
    "/home/${RUNNER_USER}/.cache" "/home/${RUNNER_USER}/results"
  prepare_metadata_denial "$RUNNER_USER" as_runner

  printf 'Defaults:%s !use_pty\n%s ALL=(%s) NOPASSWD: /usr/bin/env\n' \
    "$RUNNER_USER" "$RUNNER_USER" "$SUT_USER" > /etc/sudoers.d/openclaw-performance
  chmod 0440 /etc/sudoers.d/openclaw-performance
  visudo -cf /etc/sudoers.d/openclaw-performance
  if as_runner sudo -n -u root /usr/bin/env -i /usr/bin/true >/dev/null 2>&1; then
    die "runner unexpectedly has root authority"
  fi
  [[ "$(as_runner "$0" __candidate-id)" == "$(id -u "$SUT_USER")" ]] ||
    die "runner cannot select the SUT identity"
  for path in /home "/home/${RUNNER_USER}" "/home/${RUNNER_USER}/results" \
    /opt "/opt/node-v${NODE_VERSION}" /usr/local/libexec; do
    if as_sut test -w "$path"; then die "SUT can replace runner ancestor $path"; fi
  done
}

prepare_candidate() {
  cd "$1/openclaw"
  npm --prefix "$HOME/.local" install --no-audit --no-fund "pnpm@${PNPM_VERSION}"
  export PATH="$HOME/.local/node_modules/.bin:$PATH"
  pnpm install --frozen-lockfile
}

prepare_harness() {
  cd "$1"
  npm --prefix "$HOME/.local" install --no-audit --no-fund "pnpm@${PNPM_VERSION}"
  export PATH="$HOME/.local/node_modules/.bin:$PATH"
  pnpm install --frozen-lockfile
  test -f extensions/qa-lab/src/performance-cli.mts
  test -f scripts/tsx.mjs
}

run_qa() {
  local lane="$1" target="$2" harness="$3" output="$4" profile="$5" repeat="$6" gate="$7" model="$8"
  local entry="$harness/extensions/qa-lab/src/performance-cli.mts"
  local args=(--target-root "$target" --output-dir "$output" --repeat "$repeat" --model "$model")
  if [[ "$lane" == source ]]; then
    entry="$harness/extensions/qa-lab/src/performance-source-cli.mts"
  else
    args+=(--profile "$profile" --lane "$lane")
    [[ "$gate" != true ]] || args+=(--gate)
  fi
  export OPENCLAW_PERFORMANCE_TRANSPORT_JSON
  OPENCLAW_PERFORMANCE_TRANSPORT_JSON="$(candidate_transport "/opt/node-v${NODE_VERSION}/bin/node")"
  mkdir -p "$output"
  cd "$harness"
  node --import "$harness/scripts/tsx.mjs" "$entry" "${args[@]}"
}

build_source_performance() {
  if [[ -f scripts/build-all.mts ]] &&
    node --import tsx scripts/build-all.mts --help | grep -Fxq '  sourcePerformance'; then
    OPENCLAW_BUILD_PRIVATE_QA=1 node --import tsx scripts/build-all.mts sourcePerformance
  elif [[ -f scripts/build-all.mjs ]] &&
    node scripts/build-all.mjs --help | grep -Fxq '  sourcePerformance'; then
    OPENCLAW_BUILD_PRIVATE_QA=1 node scripts/build-all.mjs sourcePerformance
  else
    pnpm build
  fi
}

collect_diagnostics() {
  local source="$1" destination="$2" subtree="$3"
  local file relative size total=0 count=0
  [[ -d "$source/$subtree" && ! -L "$source/$subtree" ]] || die "diagnostic subtree is missing"

  while IFS= read -r -d '' file; do
    [[ ! -L "$file" && ( -d "$file" || -f "$file" ) ]] || die "diagnostic links or special files are forbidden"
    [[ "$(as_sut /usr/bin/realpath "$file")" == "$file" ]] || die "diagnostic ancestor is redirected"
    [[ -f "$file" ]] || continue
    relative="${file#"$source/"}"
    [[ "$relative" =~ ^\.artifacts/[A-Za-z0-9._/-]+$ && "$relative" != *"/../"* ]] ||
      die "unsafe diagnostic path"
    case "$relative" in
      .artifacts/openclaw-performance/source/mock-provider/cli-* | \
      .artifacts/openclaw-performance/source/mock-provider/index.md)
        die "candidate diagnostics cannot supply runner measurement files" ;;
    esac
    [[ "$(as_sut /usr/bin/stat -c %h "$file")" == 1 ]] || die "diagnostic hardlinks are forbidden"
    size="$(as_sut /usr/bin/stat -c %s "$file")"
    ((size <= MAX_ARTIFACT_FILE_BYTES)) || die "diagnostic file exceeds byte limit"
    count=$((count + 1)) total=$((total + size))
    ((count <= MAX_ARTIFACT_FILES && total <= MAX_ARTIFACT_BYTES)) || die "diagnostics exceed payload limit"
    [[ ! -e "$destination/$relative" && ! -L "$destination/$relative" ]] ||
      die "diagnostics cannot replace runner output"
    install -D -o "$RUNNER_USER" -g "$RUNNER_USER" -m 0600 "$file" "$destination/$relative"
  done < <(as_sut /usr/bin/find "$source/$subtree" -print0)

  chown -R "$RUNNER_USER:$RUNNER_USER" "$destination/.artifacts"
}

quiesce_sut() {
  local uid deadline
  uid="$(id -u "$SUT_USER")"
  loginctl disable-linger "$SUT_USER"
  systemctl stop "user@${uid}.service"
  pkill -KILL -u "$uid" 2>/dev/null || true
  deadline=$((SECONDS + 20))
  while pgrep -u "$uid" >/dev/null 2>&1; do
    ((SECONDS < deadline)) || die "SUT processes survived termination"
    sleep 1
  done
}

write_payload() {
  local lane="$1" root="$2" control_workspace="$3" tested_ref="$4"
  local openclaw_sha="$5" harness_sha="$6" workflow_sha="$7"
  local run_id="$8" run_attempt="$9" crabbox_commit="${10}" crabbox_version="${11}"
  local started_at="${12}" finished_at="${13}"
  local profile="${14}" repeat="${15}" fail_on_regression="${16}" workload_status="${17}"
  local output="$control_workspace/.artifacts/performance-crabbox/$lane"
  local manifest="$output/artifacts.jsonl" payload="$output/payload.tar.gz"
  local paths=()

  case "$lane" in
    mock-provider | mock-deep-profile | source | gateway-cold-turn-calibration)
      paths=(".artifacts/qa-performance/$lane") ;;
    *) die "unsupported payload lane $lane" ;;
  esac

  [[ -d "$output" && ! -L "$output" ]] || die "collector export directory was not prepared"
  : > "$manifest"
  local file_count=0 total_bytes=0 path file rel size sha
  for path in "${paths[@]}"; do
    [[ -e "$root/$path" ]] || die "missing artifact path $path"
    while IFS= read -r -d '' file; do
      [[ ! -L "$file" ]] || die "artifact symlinks are forbidden"
      rel="${file#"$root/"}"
      [[ "$rel" =~ ^\.artifacts/[A-Za-z0-9._/-]+$ && "$rel" != *"/../"* ]] ||
        die "unsafe artifact path"
      [[ "$(as_runner /usr/bin/realpath "$file")" == "$file" ]] || die "artifact symlink ancestors are forbidden"
      size="$(as_runner /usr/bin/stat -c %s "$file")"
      ((size >= 0 && size <= MAX_ARTIFACT_FILE_BYTES)) || die "artifact size is out of bounds: $rel"
      sha="$(as_runner /usr/bin/sha256sum "$file" | cut -d' ' -f1)"
      jq -cn --arg path "$rel" --argjson size "$size" --arg sha256 "$sha" \
        '{path:$path,size:$size,sha256:$sha256}' >> "$manifest"
      file_count=$((file_count + 1))
      total_bytes=$((total_bytes + size))
      ((file_count <= MAX_ARTIFACT_FILES && total_bytes <= MAX_ARTIFACT_BYTES)) ||
        die "artifact payload is too large"
    done < <(as_runner /usr/bin/find "$root/$path" -type f -print0 | sort -z)
  done
  ((file_count > 0 && file_count <= MAX_ARTIFACT_FILES)) || die "artifact file count is out of bounds"
  ((total_bytes <= MAX_ARTIFACT_BYTES)) || die "artifact payload is too large"
  jq -sr 'sort_by(.path)' "$manifest" > "$output/artifacts.json"
  jq -jr '.[] | .path + "\u0000"' "$output/artifacts.json" |
    as_runner /usr/bin/tar --dereference -C "$root" -czf - --null --verbatim-files-from -T - > "$payload"

  jq -n \
    --arg lane "$lane" --arg testedRef "$tested_ref" \
    --arg openclawSha "$openclaw_sha" --arg harnessSha "$harness_sha" \
    --arg workflowSha "$workflow_sha" --arg runId "$run_id" --arg runAttempt "$run_attempt" \
    --arg crabboxCommit "$crabbox_commit" --arg crabboxVersion "$crabbox_version" \
    --arg startedAt "$started_at" --arg finishedAt "$finished_at" \
    --arg profile "$profile" --arg repeat "$repeat" --arg failOnRegression "$fail_on_regression" \
    --argjson exitCode "$workload_status" \
    --slurpfile artifacts "$output/artifacts.json" \
    '{
      schemaVersion:1,lane:$lane,testedRef:$testedRef,openclawSha:$openclawSha,harnessSha:$harnessSha,
      workflow:{sha:$workflowSha,runId:$runId,runAttempt:$runAttempt},
      crabbox:{commit:$crabboxCommit,version:$crabboxVersion},
      command:{
        name:$lane,
        argv:["profile="+$profile,"repeat="+$repeat,"failOnRegression="+$failOnRegression],
        exitCode:$exitCode,startedAt:$startedAt,finishedAt:$finishedAt
      },
      isolation:{
        sutUser:"openclaw-sut",trustedHarnessRootOwned:true,noSudo:true,
        imdsBlocked:true,environmentClean:true,cachesEmptyBefore:true,
        tailscaleRequested:false,tailscaleMetadataAbsent:true
      },
      artifacts:$artifacts[0],
      lease:{provider:"aws",market:"on-demand",cleanupPolicy:"always"}
    }' > "$output/remote-evidence.json"
  rm -f "$manifest" "$output/artifacts.json"
  chmod 0644 "$payload" "$output/remote-evidence.json"
}

copy_artifact_tree() {
  local source="$1" destination="$2" file relative size count=0 total=0
  [[ -d "$source" && ! -L "$source" ]] || die "artifact source is not a directory"
  [[ ! -e "$destination" && ! -L "$destination" ]] || die "artifact destination already exists"
  install -d -m 0755 "$destination"
  while IFS= read -r -d '' file; do
    [[ ! -L "$file" && ( -d "$file" || -f "$file" ) ]] || die "artifact links or special files are forbidden"
    [[ -f "$file" ]] || continue
    relative="${file#"$source/"}"
    [[ "$relative" =~ ^[A-Za-z0-9._/-]+$ && "$relative" != *"/../"* ]] || die "unsafe artifact path"
    size="$(file_size "$file")"
    count=$((count + 1)) total=$((total + size))
    ((size <= MAX_ARTIFACT_FILE_BYTES && count <= MAX_ARTIFACT_FILES && total <= MAX_ARTIFACT_BYTES)) ||
      die "artifact tree exceeds payload limit"
    install -D -m 0644 "$file" "$destination/$relative"
  done < <(find "$source" -print0)
}

run_isolated_performance() {
  local lane="$1" openclaw_sha="$2" workflow_sha="$3" profile="$4" repeat="$5"
  local fail_on_regression="$6" model="$7" baseline_source="$8"
  local root="$ISOLATED_ROOT" harness="$ISOLATED_HARNESS" results="$ISOLATED_RESULTS"
  local started_at finished_at status
  rm -rf "$root"
  install -d -m 0755 "$root"
  install_toolchain
  prepare_sut
  prepare_runner
  clone_exact openclaw/openclaw "$openclaw_sha" "$root/openclaw" "$SUT_USER"
  clone_exact openclaw/openclaw "$workflow_sha" "$harness" "$RUNNER_USER"
  local baseline=""
  if [[ -n "$baseline_source" ]]; then
    baseline="/opt/openclaw-performance/baseline"
    copy_artifact_tree "$baseline_source" "$baseline"
  fi
  started_at="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
  set +e
  (
    set -e
    as_runner /usr/bin/timeout --signal=TERM --kill-after=30s 2400s "$0" __prepare-harness "$harness"
    chown -R root:root "$harness"
    chmod -R a+rX,go-w "$harness"
    as_sut /usr/bin/timeout --signal=TERM --kill-after=30s 2400s "$0" __prepare "$root"
    as_sut /usr/bin/timeout --signal=TERM --kill-after=30s 2400s "$0" __build "$root/openclaw"
    chmod 0755 "$root/openclaw"
    as_runner /usr/bin/env "SOURCE_PERF_BASELINE_DIR=$baseline" "$0" __qa "$lane" "$root/openclaw" "$harness" \
      "$results/.artifacts/qa-performance/$lane" "$profile" "$repeat" "$fail_on_regression" "$model"
  )
  status=$?
  set -e
  finished_at="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
  quiesce_sut
  [[ "$(as_sut /usr/bin/git -C "$root/openclaw" rev-parse HEAD)" == "$openclaw_sha" ]] ||
    die "OpenClaw HEAD changed during SUT execution"
  [[ "$(/usr/bin/git -C "$harness" rev-parse HEAD)" == "$workflow_sha" ]] ||
    die "QA harness HEAD changed during SUT execution"
  if [[ "$lane" == source && -e "$root/openclaw/.artifacts/qa-source-probes" ]]; then
    local raw_status=0
    set +e
    (
      set -e
      collect_diagnostics "$root/openclaw" "$results" ".artifacts/qa-source-probes"
      mv "$results/.artifacts/qa-source-probes" "$results/.artifacts/qa-performance/source/raw-source-probes"
    )
    raw_status=$?
    set -e
    if ((status == 0)); then status="$raw_status"; fi
  fi
  if [[ ! -s "$results/.artifacts/qa-performance/$lane/qa-performance.json" ||
    ! -s "$results/.artifacts/qa-performance/$lane/qa-performance.md" ]]; then
    ((status != 0)) || status=1
  fi
  install -d -m 0700 -o "$RUNNER_USER" -g "$RUNNER_USER" "$results/.artifacts/qa-performance/$lane"
  jq -n --argjson exitCode "$status" --arg startedAt "$started_at" --arg finishedAt "$finished_at" \
    '{exitCode:$exitCode,startedAt:$startedAt,finishedAt:$finishedAt}' \
    > "$results/.artifacts/qa-performance/$lane/workload-execution.json"
  chown "$RUNNER_USER:$RUNNER_USER" "$results/.artifacts/qa-performance/$lane/workload-execution.json"
}

native_main() {
  (($# == 12)) || die "native mode requires 12 arguments"
  local lane="$1" openclaw_sha="$2" workflow_sha="$3" profile="$4" repeat="$5"
  local fail_on_regression="$6" output="$7" baseline_source="$8" control_home="$9"
  local control_tmp="${10}" model="${11}" control_workspace="${12}"
  require_installed_root_harness
  case "$lane" in source | mock-provider | mock-deep-profile | gateway-cold-turn-calibration) ;; *) die "invalid native lane" ;; esac
  case "$profile" in smoke | diagnostic | soak | release) ;; *) die "invalid profile" ;; esac
  require_sha openclaw_sha "$openclaw_sha"
  require_sha workflow_sha "$workflow_sha"
  require_scalar model "$model"
  [[ "$repeat" =~ ^[1-9][0-9]*$ && ( "$fail_on_regression" == true || "$fail_on_regression" == false ) ]] || die "invalid native workload controls"
  [[ "$control_home" == /* && -d "$control_home" && "$control_tmp" == /* && -d "$control_tmp" ]] || die "native control directories are unavailable"
  [[ "$control_workspace" == /* && -d "$control_workspace" && "$output" == "$control_workspace/.artifacts/"* ]] || die "native output escaped the control workspace"
  if [[ -n "$baseline_source" ]]; then
    baseline_source="$(realpath "$baseline_source")"
    [[ "$baseline_source" == "$(realpath "$control_tmp")/"* ]] || die "baseline source escaped controller temp"
  fi
  chmod 0700 "$control_home" "$control_tmp" "$control_workspace"
  local results="$ISOLATED_RESULTS" status
  run_isolated_performance "$lane" "$openclaw_sha" "$workflow_sha" "$profile" "$repeat" "$fail_on_regression" "$model" "$baseline_source"
  status="$(jq -er '.exitCode' "$results/.artifacts/qa-performance/$lane/workload-execution.json")"
  local export_status ownership_status=0 output_was_absent=false
  if [[ ! -e "$output" && ! -L "$output" ]]; then
    output_was_absent=true
  fi
  set +e
  (
    set -e
    copy_artifact_tree "$results/.artifacts/qa-performance/$lane" "$output"
  )
  export_status=$?
  if [[ "$output_was_absent" == true && -d "$output" && ! -L "$output" ]]; then
    chown -R "$(stat -c '%u:%g' "$control_home")" "$output"
    ownership_status=$?
  fi
  set -e
  ((status == 0)) || return "$status"
  ((export_status == 0)) || return "$export_status"
  return "$ownership_status"
}

require_installed_root_harness() {
  ((EUID == 0)) || die "isolated execution requires root setup"
  [[ "$0" == /usr/local/libexec/openclaw-performance-*.sh ]] || die "root harness is not installed"
  [[ "$(stat -c '%U:%G:%a' "$0")" == "root:root:755" ]] || die "root harness ownership is invalid"
  local installed_hash="${0##*/openclaw-performance-}"
  installed_hash="${installed_hash%.sh}"
  [[ "$(sha256sum "$0" | cut -d' ' -f1)" == "$installed_hash" ]] || die "root harness hash is invalid"
}

remote_main() {
  (($# == 11)) || die "remote mode requires 11 arguments"
  local lane="$1" openclaw_sha="$2" workflow_sha="$3" tested_ref="$4"
  local profile="$5" repeat="$6" fail_on_regression="$7" run_id="$8" run_attempt="$9"
  local crabbox_version="${10}" model="${11}"
  case "$lane" in
    source | mock-provider | mock-deep-profile | gateway-cold-turn-calibration) ;;
    *) die "unsupported lane $lane" ;;
  esac
  case "$profile" in smoke | diagnostic | soak | release) ;; *) die "invalid profile" ;; esac
  require_sha openclaw_sha "$openclaw_sha"
  require_sha workflow_sha "$workflow_sha"
  require_scalar tested_ref "$tested_ref"
  require_scalar crabbox_version "$crabbox_version"
  require_scalar model "$model"
  [[ "$fail_on_regression" == true || "$fail_on_regression" == false ]] || die "gate must be boolean"
  [[ "$repeat" =~ ^[1-9][0-9]*$ ]] || die "repeat must be positive"
  [[ "$run_id" =~ ^[0-9]+$ && "$run_attempt" =~ ^[1-9][0-9]*$ ]] || die "invalid run identity"

  if ((EUID != 0)); then
    local self_sha root_script control_workspace
    self_sha="$(sha256sum "$0" | cut -d' ' -f1)"
    root_script="/usr/local/libexec/openclaw-performance-${self_sha}.sh"
    control_workspace="$(dirname "$(dirname "$(dirname "$(realpath "$0")")")")"
    [[ -d "$control_workspace/.crabbox/scripts" ]] || die "Crabbox workspace is invalid"
    [[ "${CRABBOX_LEASE_ID:-}" =~ ^cbx_[0-9a-f]{12}$ &&
      "$control_workspace" == "/work/crabbox/$CRABBOX_LEASE_ID/openclaw" ]] ||
      die "expected dedicated raw workspace"
    local hydration="$HOME/.crabbox/actions/$CRABBOX_LEASE_ID.env"
    [[ ! -e "$hydration" && ! -L "$hydration" ]] || die "hydrated workspace is forbidden"

    local path status=0
    for path in .artifacts .artifacts/performance-crabbox ".artifacts/performance-crabbox/$lane"; do
      [[ ! -L "$control_workspace/$path" ]] || die "collector export path is a symlink"
      install -d -m 0700 "$control_workspace/$path"
    done
    [[ ! -e "$control_workspace/.artifacts/performance-crabbox/$lane/workload-result.json" ]] ||
      die "workload receipt already exists"
    sudo /usr/bin/env -i PATH=/usr/sbin:/usr/bin:/sbin:/bin /bin/bash -c \
      'install -D -o root -g root -m 0755 "$1" "$2"; workspace=$3; shift 3; cd "$workspace"; exec "$0" "$@"' \
      "$root_script" "$0" "$root_script" "$control_workspace" remote "$@" || status=$?

    local receipt="$control_workspace/.artifacts/performance-crabbox/$lane/workload-result.json" result=null
    if [[ -f "$receipt" && ! -L "$receipt" &&
      "$(stat -c '%u:%g:%a' "$receipt")" == "0:0:644" &&
      ! -e "$hydration" && ! -L "$hydration" ]]; then
      result="$(jq -c --arg workspace "$control_workspace" --arg runId "$CRABBOX_RUN_ID" \
        '. + {workspace:$workspace,runId:$runId,noHydration:true}' "$receipt")"
    fi
    printf 'performance-result %s\n' "$result"
    return "$status"
  fi
  require_installed_root_harness

  local control_workspace="$PWD" results="$ISOLATED_RESULTS" started_at finished_at status
  run_isolated_performance "$lane" "$openclaw_sha" "$workflow_sha" "$profile" "$repeat" "$fail_on_regression" "$model" ""
  read -r started_at finished_at status < <(jq -er '[.startedAt,.finishedAt,.exitCode] | @tsv' "$results/.artifacts/qa-performance/$lane/workload-execution.json")
  local export_status
  set +e
  (
    set -e
    write_payload "$lane" "$results" "$control_workspace" "$tested_ref" "$openclaw_sha" "$workflow_sha" \
    "$workflow_sha" "$run_id" "$run_attempt" "$CRABBOX_COMMIT" "$crabbox_version" \
    "$started_at" "$finished_at" "$profile" "$repeat" "$fail_on_regression" "$status"
  )
  export_status=$?
  set -e
  local receipt="$control_workspace/.artifacts/performance-crabbox/$lane/workload-result.json"
  jq -n --argjson exitCode "$status" --argjson exportExitCode "$export_status" \
    --arg startedAt "$started_at" --arg finishedAt "$finished_at" \
    '{exitCode:$exitCode,exportExitCode:$exportExitCode,startedAt:$startedAt,finishedAt:$finishedAt}' > "$receipt"
  chmod 0644 "$receipt"
  ((status == 0)) || return "$status"
  return "$export_status"
}

verify_payload() {
  (($# == 7)) || die "verify mode requires lane, timing, lease, evidence, payload, output, and expectations"
  local lane="$1" timing="$2" lease_id="$3" evidence="$4" payload="$5" output="$6"
  local expected="$7"
  local tmp
  tmp="$(mktemp -d)"
  VERIFY_TMP="$tmp"
  trap 'rm -rf -- "$VERIFY_TMP"' EXIT

  jq -e --arg id "$lease_id" --slurpfile expected "$expected" \
    '.provider == "aws" and .leaseId == $id and . == $expected[0].timing and
      $expected[0].stopped == true' "$timing" >/dev/null ||
    die "Crabbox timing did not bind the expected lease"
  jq -e --arg lane "$lane" --slurpfile expected "$expected" \
    '. as $e | $expected[0] as $x |
      .schemaVersion == 1 and .lane == $lane and
      all(["testedRef","openclawSha","harnessSha","workflow","crabbox","command"][]; $e[.] == $x[.]) and
      (.artifacts | length > 0 and length <= 256) and
      (.artifacts | map(.path) | length == (unique | length)) and
      all(.artifacts[]; (.size >= 0 and .size <= 50000000) and
        (.path | test("^\\.artifacts/[A-Za-z0-9._/-]+$")) and
        (.path | split("/") | all(. != ".." and . != "."))) and
      ([.artifacts[].size] | add <= 250000000)' \
    "$evidence" >/dev/null || die "remote evidence is invalid"

  tar -tzf "$payload" > "$tmp/tar-paths"
  grep -Ev '^\.artifacts/[A-Za-z0-9._/-]+$' "$tmp/tar-paths" > "$tmp/unsafe" || true
  [[ ! -s "$tmp/unsafe" ]] || die "payload contains unsafe paths"
  jq -r '.artifacts[].path' "$evidence" > "$tmp/evidence-paths"
  diff -u "$tmp/evidence-paths" "$tmp/tar-paths"
  tar -xzf "$payload" -C "$tmp"

  while IFS=$'\t' read -r path size sha; do
    [[ -f "$tmp/$path" && ! -L "$tmp/$path" ]] || die "payload file missing: $path"
    [[ "$(file_size "$tmp/$path")" == "$size" ]] || die "payload size mismatch: $path"
    [[ "$(file_sha256 "$tmp/$path")" == "$sha" ]] ||
      die "payload hash mismatch: $path"
  done < <(jq -r '.artifacts[] | [.path,.size,.sha256] | @tsv' "$evidence")

  mkdir -p "$(dirname "$output")" .artifacts
  cp -R "$tmp/.artifacts/." .artifacts/
  jq --arg leaseId "$lease_id" \
    '.lease += {id:$leaseId,stopped:true,stopError:""}' "$evidence" > "$output"
  jq -e --arg lane "$lane" --arg id "$lease_id" \
    '.schemaVersion == 1 and .lane == $lane and .lease.id == $id and .lease.stopped == true and
      .lease.stopError == ""' "$output" >/dev/null ||
    die "final evidence is invalid"
}

confirm_stop() {
  (($# == 2)) || die "confirm-stop requires Crabbox path and lease id"
  [[ -x "$1" && "$2" =~ ^cbx_[0-9a-f]{12}$ ]] || die "invalid explicit stop request"
  "$1" stop --provider aws --id "$2" >/dev/null 2>&1
}

case "${1:-}" in
  native)
    shift
    native_main "$@"
    ;;
  remote)
    shift
    remote_main "$@"
    ;;
  __qa)
    shift
    run_qa "$@"
    ;;
  __prepare-harness)
    shift
    prepare_harness "$@"
    ;;
  __prepare)
    shift
    prepare_candidate "$@"
    ;;
  __build)
    cd "$2"
    build_source_performance
    ;;
  __candidate-gateway)
    shift
    candidate_gateway_proxy "$@"
    ;;
  __candidate-cleanup)
    shift
    candidate_gateway_cleanup "$@"
    ;;
  __candidate-id)
    as_candidate id -u
    ;;
  verify)
    shift
    verify_payload "$@"
    ;;
  confirm-stop)
    shift
    confirm_stop "$@"
    ;;
  *)
    die "usage: $0 native|remote|verify|confirm-stop ..."
    ;;
esac
