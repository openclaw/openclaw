#!/usr/bin/env bash

if [[ ${OSTYPE:-} == darwin* && $BASH != /bin/bash ]] && ((BASH_VERSINFO[0] > 5 || (BASH_VERSINFO[0] == 5 && BASH_VERSINFO[1] >= 3))); then
  exec /bin/bash "$0" "$@"
fi
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
source "$ROOT_DIR/scripts/lib/docker-build.sh"
source "$ROOT_DIR/scripts/lib/build-metadata.sh"
source "$ROOT_DIR/scripts/lib/host-timeout.sh"
COMPOSE_FILE="$ROOT_DIR/docker-compose.yml"
EXTRA_COMPOSE_FILE="$ROOT_DIR/docker-compose.extra.yml"
SANDBOX_COMPOSE_FILE="$ROOT_DIR/docker-compose.sandbox.yml"
ENV_FILE="$ROOT_DIR/.env"
IMAGE_NAME="${OPENCLAW_IMAGE:-openclaw:local}"
EXTRA_MOUNTS="${OPENCLAW_EXTRA_MOUNTS:-}"
HOME_VOLUME_NAME="${OPENCLAW_HOME_VOLUME:-}"
RAW_SANDBOX_SETTING="${OPENCLAW_SANDBOX:-}"
SANDBOX_ENABLED=""
PRESERVE_SANDBOX=""
DOCKER_SOCKET_PATH="${OPENCLAW_DOCKER_SOCKET:-}"
TIMEZONE="${OPENCLAW_TZ:-}"
RAW_SKIP_ONBOARDING="${OPENCLAW_SKIP_ONBOARDING:-}"
SKIP_ONBOARDING=""
DOCKER_PULL_TIMEOUT="${OPENCLAW_DOCKER_SETUP_PULL_TIMEOUT:-600s}"
OFFLINE_MODE=""
DEFAULT_SANDBOX_IMAGE="openclaw-sandbox:trixie-slim"
DEFAULT_SANDBOX_BROWSER_IMAGE="openclaw-sandbox-browser:trixie-slim"
SANDBOX_BROWSER_IMAGE_CONTRACT_EPOCH="2026-05-12-cdp-relay-auth"

fail() {
  echo "ERROR: $*" >&2
  exit 1
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --offline)
      OFFLINE_MODE="1"
      ;;
    *)
      fail "Unknown option: $1"
      ;;
  esac
  shift
done

require_cmd() {
  if ! command -v "$1" >/dev/null 2>&1; then
    echo "Missing dependency: $1" >&2
    exit 1
  fi
}

run_docker_pull() {
  local image="$1"
  openclaw_host_timeout_cmd "$DOCKER_PULL_TIMEOUT" docker pull "$image"
}

require_local_docker_image() {
  local image="$1"
  if docker image inspect "$image" >/dev/null 2>&1; then
    return 0
  fi
  fail "Offline Docker setup requires preloaded image $image. Load it with 'docker load -i <image.tar>' before running scripts/docker/setup.sh --offline."
}

is_truthy_value() {
  local raw="${1:-}"
  raw="$(printf '%s' "$raw" | tr '[:upper:]' '[:lower:]')"
  case "$raw" in
    1 | true | yes | on) return 0 ;;
    *) return 1 ;;
  esac
}

prepare_image() {
  if [[ -n "$OFFLINE_MODE" ]]; then
    require_local_docker_image "$IMAGE_NAME"
    echo "==> Using preloaded Docker image: $IMAGE_NAME"
  elif [[ "$IMAGE_NAME" == "openclaw:local" ]]; then
    echo "==> Building Docker image: $IMAGE_NAME"
    BUILD_GIT_COMMIT="$(openclaw_resolve_git_commit "$ROOT_DIR")"
    BUILD_TIMESTAMP="$(openclaw_resolve_build_timestamp)"
    PROVENANCE_BUILD_ARGS=(--build-arg "OPENCLAW_BUILD_TIMESTAMP=${BUILD_TIMESTAMP}")
    if [[ "$BUILD_GIT_COMMIT" =~ ^[0-9a-fA-F]{40}$ ]]; then
      PROVENANCE_BUILD_ARGS+=(--build-arg "GIT_COMMIT=${BUILD_GIT_COMMIT}")
    fi
    docker_build_exec \
      "${PROVENANCE_BUILD_ARGS[@]}" \
      --build-arg "OPENCLAW_IMAGE_APT_PACKAGES=${OPENCLAW_IMAGE_APT_PACKAGES}" \
      --build-arg "OPENCLAW_IMAGE_PIP_PACKAGES=${OPENCLAW_IMAGE_PIP_PACKAGES}" \
      --build-arg "OPENCLAW_EXTENSIONS=${OPENCLAW_EXTENSIONS}" \
      --build-arg "OPENCLAW_DOCKER_BUILD_NODE_OPTIONS=${OPENCLAW_DOCKER_BUILD_NODE_OPTIONS}" \
      --build-arg "OPENCLAW_DOCKER_BUILD_TSDOWN_MAX_OLD_SPACE_MB=${OPENCLAW_DOCKER_BUILD_TSDOWN_MAX_OLD_SPACE_MB}" \
      --build-arg "OPENCLAW_DOCKER_BUILD_SKIP_DTS=${OPENCLAW_DOCKER_BUILD_SKIP_DTS}" \
      --build-arg "OPENCLAW_INSTALL_BROWSER=${OPENCLAW_INSTALL_BROWSER}" \
      --build-arg "OPENCLAW_INSTALL_DOCKER_CLI=${OPENCLAW_INSTALL_DOCKER_CLI:-}" \
      -t "$IMAGE_NAME" \
      -f "$ROOT_DIR/Dockerfile" \
      "$ROOT_DIR"
  else
    echo "==> Pulling Docker image: $IMAGE_NAME"
    if ! run_docker_pull "$IMAGE_NAME"; then
      echo "ERROR: Failed to pull image $IMAGE_NAME. Please check the image name and your access permissions." >&2
      exit 1
    fi
  fi
}

read_config_digest() {
  local -a checksum=(sha256sum)
  if ! command -v sha256sum >/dev/null 2>&1; then
    command -v shasum >/dev/null 2>&1 || return 1
    checksum=(shasum -a 256)
  fi
  local digest
  digest="$("${checksum[@]}" <"$1")" || return 1
  digest="${digest%% *}"
  [[ "$digest" =~ ^[0-9a-f]{64}$ ]] || return 1
  printf '%s' "$digest"
}

read_config_gateway_token() {
  local digest="$1" source_path="$2" mounted=/run/openclaw-setup-config.json
  local script='
const fs = require("node:fs");
const mounted = process.argv[1];
if (!fs.statSync(mounted).isFile()) {
  process.exit(1);
}
const bytes = fs.readFileSync(mounted);
const digest = require("node:crypto").createHash("sha256").update(bytes).digest("hex");
if (fs.readFileSync(0, "ascii") !== digest) process.exit(1);
const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
let text;
try {
  text = decoder.decode(bytes);
} catch {
  process.exit(0);
}
let token;
try {
  const json = text.replace(/("(?:[^"\\]|\\.)*")|-?Infinity|NaN/gs, (_, quoted) => quoted ?? "null");
  token = JSON.parse(json)?.gateway?.auth?.token;
} catch {
  if (process.argv[2] !== "1") process.exit(0);
  // The selected image owns the JSON5 dependency. Parse the verified raw document;
  // included credentials are resolved by the mounted Gateway SDK below.
  const JSON5 = require("json5");
  try {
    token = JSON5.parse(text)?.gateway?.auth?.token;
  } catch {
    process.exit(0);
  }
  if (typeof token === "string" && (token.includes("${") || /^\$[A-Z][A-Z0-9_]*$/u.test(token.trim()))) process.exit(0);
}
if (typeof token === "string") {
  process.stdout.write(token.replace(/^[\p{White_Space}\u001c-\u001f]+|[\p{White_Space}\u001c-\u001f]+$/gu, ""));
}
'
  [[ "$digest" =~ ^[0-9a-f]{64}$ ]] || return 1
  source_path="${source_path//\"/\"\"}"
  printf '%s' "$digest" | docker run --rm -i --pull never --network none --log-driver none \
    --read-only --user 0:0 --cap-drop ALL --cap-add DAC_OVERRIDE --security-opt no-new-privileges \
    --mount "type=bind,\"src=$source_path\",dst=$mounted,readonly" \
    --entrypoint node "$IMAGE_NAME" -e "$script" "$mounted" "$SKIP_ONBOARDING"
}

read_setup_env_value() {
  local env_path="$1" key="$2" line value=""
  [[ -f "$env_path" ]] || return 0
  while IFS= read -r line || [[ -n "$line" ]]; do
    line="${line%$'\r'}"
    if [[ "$line" == "$key="* ]]; then value="${line#*=}"; fi
  done <"$env_path"
  printf '%s' "$value"
}

read_saved_gateway_token() {
  [[ -f "$ENV_FILE" ]] || return 0
  # Compose owns dotenv parsing, including interpolation and escaped quotes. Its
  # JSON model works on the supported 2.24 baseline; --environment does not.
  local model
  model="$(
    unset OPENCLAW_GATEWAY_TOKEN
    docker compose --env-file "$ENV_FILE" -f - config --format json 2>/dev/null <<'YAML'
services:
  token:
    image: scratch
    environment:
      OPENCLAW_GATEWAY_TOKEN: ${OPENCLAW_GATEWAY_TOKEN:-}
YAML
  )" || return 1
  printf '%s' "$model" | docker run --rm -i --pull never --network none --log-driver none \
    --read-only --cap-drop ALL --security-opt no-new-privileges \
    --entrypoint node "$IMAGE_NAME" -e '
const fs = require("node:fs");
const token = JSON.parse(fs.readFileSync(0, "utf8")).services.token.environment.OPENCLAW_GATEWAY_TOKEN;
if (typeof token !== "string" || /[\r\n\t]/u.test(token)) process.exit(1);
// Compose escapes literal dollars for a second interpolation pass when it
// serializes a model. This reader consumes the value, not another Compose file.
process.stdout.write(token.replaceAll("$$", "$"));
'
}

sync_gateway_config() {
  run_prestart_cli config set --batch-json "$(printf '[{"path":"gateway.mode","value":"local"},{"path":"gateway.bind","value":"%s"}]' "$OPENCLAW_GATEWAY_BIND")" >/dev/null
  echo "Pinned gateway.mode=local and gateway.bind=$OPENCLAW_GATEWAY_BIND for Docker setup."
}

run_compose_one_off() {
  local -a run_args=(run)
  if [[ -n "$OFFLINE_MODE" ]]; then
    run_args+=(--pull never)
  fi
  docker compose "${COMPOSE_ARGS[@]}" "${run_args[@]}" "$@"
}

run_prestart_gateway() {
  run_compose_one_off --rm --no-deps "$@"
}

run_prestart_node() {






  run_prestart_gateway \
    -e HOME=/home/node \
    -e OPENCLAW_HOME=/home/node \
    -e OPENCLAW_STATE_DIR=/home/node/.openclaw \
    -e OPENCLAW_CONFIG_PATH=/home/node/.openclaw/openclaw.json \
    -e OPENCLAW_CONFIG_DIR=/home/node/.openclaw \
    -e OPENCLAW_WORKSPACE_DIR=/home/node/.openclaw/workspace \
    --entrypoint node openclaw-gateway \
    "$@"
}

run_prestart_cli() {
  run_prestart_node dist/index.js "$@"
}

run_runtime_cli() {
  local compose_scope="${1:-current}"
  local deps_mode="${2:-with-deps}"
  shift 2

  local -a compose_args
  local -a run_args=(run)
  if [[ -n "$OFFLINE_MODE" ]]; then
    run_args+=(--pull never)
  fi
  run_args+=(--rm)

  case "$compose_scope" in
    current) compose_args=("${COMPOSE_ARGS[@]}") ;;
    base) compose_args=("${BASE_COMPOSE_ARGS[@]}") ;;
    *) fail "Unknown runtime CLI compose scope: $compose_scope" ;;
  esac

  case "$deps_mode" in
    with-deps) ;;
    no-deps) run_args+=(--no-deps) ;;
    *) fail "Unknown runtime CLI deps mode: $deps_mode" ;;
  esac

  docker compose "${compose_args[@]}" "${run_args[@]}" openclaw-cli "$@"
}

run_gateway_up() {
  local compose_scope="${1:-current}"
  shift

  local -a compose_args
  local -a up_args=(up -d)

  case "$compose_scope" in
    current) compose_args=("${COMPOSE_ARGS[@]}") ;;
    base) compose_args=("${BASE_COMPOSE_ARGS[@]}") ;;
    *) fail "Unknown gateway compose scope: $compose_scope" ;;
  esac

  if [[ -n "$OFFLINE_MODE" ]]; then
    up_args+=(--pull never --no-build)
  fi
  up_args+=("$@")

  docker compose "${compose_args[@]}" "${up_args[@]}" openclaw-gateway
}

wait_for_gateway_health() {


  GATEWAY_HEALTHY=false
  local timeout_seconds=180
  local deadline=$((SECONDS + timeout_seconds))
  echo "Waiting for gateway health..."
  until openclaw_host_timeout_cmd 15s docker compose "${COMPOSE_ARGS[@]}" \
    exec -T openclaw-gateway node dist/docker-healthcheck.js </dev/null >/dev/null 2>&1; do
    if ((SECONDS >= deadline)); then
      echo "WARNING: Gateway did not report healthy within ${timeout_seconds}s; config writes may fail." >&2
      echo "  Inspect it with: ${COMPOSE_HINT} logs openclaw-gateway" >&2
      return 0
    fi
    sleep 1
  done
  GATEWAY_HEALTHY=true
}

resolve_offline_sandbox_images() {
  local agents_json sandbox_tools_json
  agents_json="$(run_prestart_cli config get agents --json 2>/dev/null || true)"
  if [[ -z "$agents_json" ]]; then
    agents_json="{}"
  fi
  sandbox_tools_json="$(
    run_prestart_cli config get tools.sandbox.tools --json 2>/dev/null || true
  )"
  if [[ -z "$sandbox_tools_json" ]]; then
    sandbox_tools_json="{}"
  fi

  printf '%s' "$agents_json" | run_prestart_gateway \
    -T --entrypoint node openclaw-gateway -e '
const fs = require("node:fs");
const agents = JSON.parse(fs.readFileSync(0, "utf8") || "{}");
const globalToolPolicy = JSON.parse(process.argv[3] || "{}");
const defaultSandbox = agents?.defaults?.sandbox ?? {};
const defaultDockerImage = defaultSandbox?.docker?.image ?? process.argv[1];
const defaultBrowserImage = defaultSandbox?.browser?.image ?? process.argv[2];
const images = new Set();
const configuredEntries = Object.values(agents?.entries ?? {}).filter(
  (entry) => entry !== null && typeof entry === "object",
);
const entries = configuredEntries.length > 0 ? configuredEntries : [{ sandbox: {} }];

const matchesBrowser = (rawPattern) => {
  const pattern = String(rawPattern ?? "").trim().toLowerCase();
  if (pattern === "group:openclaw" || pattern === "group:ui") {
    return true;
  }
  if (!pattern) {
    return false;
  }
  const escaped = pattern.replace(/[.+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`^${escaped.replaceAll("*", ".*")}$`).test("browser");
};
const permitsBrowser = (entry) => {
  const agentPolicy = entry?.tools?.sandbox?.tools ?? {};
  const allow = Array.isArray(agentPolicy.allow)
    ? agentPolicy.allow
    : Array.isArray(globalToolPolicy?.allow)
      ? globalToolPolicy.allow
      : undefined;
  const alsoAllow = Array.isArray(agentPolicy.alsoAllow)
    ? agentPolicy.alsoAllow
    : Array.isArray(globalToolPolicy?.alsoAllow)
      ? globalToolPolicy.alsoAllow
      : undefined;
  const deny = Array.isArray(agentPolicy.deny)
    ? agentPolicy.deny
    : Array.isArray(globalToolPolicy?.deny)
      ? globalToolPolicy.deny
      : undefined;

  // Browser is absent from the default allowlist and present in the default
  // denylist. Explicit allow patterns re-enable it unless an explicit deny wins.
  const explicitAllows = [...(allow ?? []), ...(alsoAllow ?? [])];
  const allowedByAllowlist = Array.isArray(allow)
    ? allow.length === 0 || explicitAllows.some(matchesBrowser)
    : (alsoAllow ?? []).some(matchesBrowser);
  const denied = Array.isArray(deny)
    ? deny.some(matchesBrowser)
    : !explicitAllows.some(matchesBrowser);
  return allowedByAllowlist && !denied;
};

for (const entry of entries) {
  const sandbox = entry?.sandbox ?? {};
  const mode = sandbox.mode ?? "non-main";
  const backend = (
    sandbox.backend?.trim() ||
    defaultSandbox.backend?.trim() ||
    "docker"
  ).toLowerCase();
  if (mode === "off" || backend !== "docker") {
    continue;
  }

  // Setup writes defaults scope=agent. Explicit per-agent scope still wins,
  // and shared scope intentionally ignores per-agent Docker/browser overrides.
  const scope = sandbox.scope ?? "agent";
  const agentDocker = scope === "shared" ? undefined : sandbox.docker;
  images.add(`sandbox\t${agentDocker?.image ?? defaultDockerImage}`);

  const agentBrowser = scope === "shared" ? undefined : sandbox.browser;
  const browserEnabled = agentBrowser?.enabled ?? defaultSandbox?.browser?.enabled ?? false;
  if (browserEnabled && permitsBrowser(entry)) {
    images.add(`browser\t${agentBrowser?.image ?? defaultBrowserImage}`);
  }
}
process.stdout.write([...images].join("\n"));
' "$DEFAULT_SANDBOX_IMAGE" "$DEFAULT_SANDBOX_BROWSER_IMAGE" "$sandbox_tools_json"
}

validate_offline_sandbox_prerequisites() {
  if [[ ! -S "$DOCKER_SOCKET_PATH" ]]; then
    fail "Offline sandbox setup requires a Docker socket at $DOCKER_SOCKET_PATH."
  fi

  local sandbox_images
  sandbox_images="$(resolve_offline_sandbox_images)"
  local -a sandbox_image_errors=()
  local image_kind sandbox_image browser_contract
  while IFS=$'\t' read -r image_kind sandbox_image; do
    [[ -n "$image_kind" ]] || continue
    case "$image_kind" in
      sandbox)
        if ! docker --host "unix://$DOCKER_SOCKET_PATH" image inspect "$sandbox_image" >/dev/null 2>&1; then
          sandbox_image_errors+=("$sandbox_image (missing)")
        fi
        ;;
      browser)
        if ! browser_contract="$(
          docker --host "unix://$DOCKER_SOCKET_PATH" image inspect \
            -f '{{ index .Config.Labels "org.openclaw.sandbox-browser.contract" }}' \
            "$sandbox_image" 2>/dev/null
        )"; then
          sandbox_image_errors+=("$sandbox_image (missing)")
        elif [[ "$browser_contract" != "$SANDBOX_BROWSER_IMAGE_CONTRACT_EPOCH" ]]; then
          sandbox_image_errors+=(
            "$sandbox_image (browser contract=${browser_contract:-missing}, expected=$SANDBOX_BROWSER_IMAGE_CONTRACT_EPOCH)"
          )
        fi
        ;;
      *)
        fail "Unknown offline sandbox image kind: $image_kind"
        ;;
    esac
  done <<<"$sandbox_images"

  if [[ ${#sandbox_image_errors[@]} -gt 0 ]]; then
    echo "WARNING: offline Docker setup cannot use required sandbox images:" >&2
    local sandbox_image_error
    for sandbox_image_error in "${sandbox_image_errors[@]}"; do
      echo "  - $sandbox_image_error" >&2
    done
    echo "  Load them with 'docker load -i <sandbox-image.tar>' before enabling sandboxed agents." >&2
    fail "Offline sandbox prerequisites are incomplete; sandbox configuration was not changed."
  fi

  echo "Using preloaded sandbox images:"
  while IFS=$'\t' read -r _ sandbox_image; do
    if [[ -n "$sandbox_image" ]]; then
      echo "  - $sandbox_image"
    fi
  done <<<"$sandbox_images"

  if ! run_compose_one_off --rm --entrypoint docker openclaw-gateway --version >/dev/null 2>&1; then
    fail "Offline sandbox setup requires Docker CLI in $IMAGE_NAME."
  fi
}

contains_disallowed_chars() {
  local value="$1"
  [[ "$value" == *$'\n'* || "$value" == *$'\r'* || "$value" == *$'\t'* ]]
}

is_valid_timezone_in_image() {
  local value="$1"
  docker run --rm --network none --entrypoint node "$IMAGE_NAME" -e '
const timezone = process.argv[1];
try {
  new Intl.DateTimeFormat("en", { timeZone: timezone }).format(0);
} catch {
  process.exit(1);
}
' "$value"
}

validate_mount_path_value() {
  local label="$1"
  local value="$2"
  if [[ -z "$value" ]]; then
    fail "$label cannot be empty."
  fi
  if contains_disallowed_chars "$value"; then
    fail "$label contains unsupported control characters."
  fi
}

validate_named_volume() {
  local value="$1"
  if [[ ! "$value" =~ ^[A-Za-z0-9][A-Za-z0-9_.-]*$ ]]; then
    fail "OPENCLAW_HOME_VOLUME must match [A-Za-z0-9][A-Za-z0-9_.-]* when using a named volume."
  fi
}

validate_mount_spec() {
  local mount="$1"
  if contains_disallowed_chars "$mount"; then
    fail "OPENCLAW_EXTRA_MOUNTS entries cannot contain control characters."
  fi


  if [[ ! "$mount" =~ ^[^,:]+:[^,:]+(:[^,:]+)?$ ]]; then
    fail "Invalid mount format '$mount'. Expected source:target[:options] without commas or control characters."
  fi
}

quote_yaml_string() {
  local value="$1"
  value="${value//\\/\\\\}"
  value="${value//\"/\\\"}"
  printf '"%s"' "$value"
}

require_cmd docker
if ! docker compose version >/dev/null 2>&1; then
  echo "Docker Compose not available (try: docker compose version)" >&2
  exit 1
fi



if [[ -z "${OPENCLAW_SANDBOX+x}" && -f "$SANDBOX_COMPOSE_FILE" ]] &&
  is_truthy_value "$(read_setup_env_value "$ENV_FILE" OPENCLAW_SANDBOX)"; then
  PRESERVE_SANDBOX="1"
  SANDBOX_ENABLED="1"
  DOCKER_SOCKET_PATH="$(read_setup_env_value "$ENV_FILE" OPENCLAW_DOCKER_SOCKET)"
  saved_sandbox_config_dir="$(read_setup_env_value "$ENV_FILE" OPENCLAW_CONFIG_DIR)"
  if [[ -n "$saved_sandbox_config_dir" ]]; then
    OPENCLAW_CONFIG_DIR="${OPENCLAW_CONFIG_DIR:-$saved_sandbox_config_dir}"
    if [[ "$OPENCLAW_CONFIG_DIR" != "$saved_sandbox_config_dir" ]]; then
      fail "Existing sandbox uses a different OPENCLAW_CONFIG_DIR. Keep the original config directory or set OPENCLAW_SANDBOX explicitly."
    fi
  fi
fi
if [[ -z "$DOCKER_SOCKET_PATH" && "${DOCKER_HOST:-}" == unix://* ]]; then
  DOCKER_SOCKET_PATH="${DOCKER_HOST#unix://}"
fi
if [[ -z "$DOCKER_SOCKET_PATH" ]]; then
  DOCKER_SOCKET_PATH="/var/run/docker.sock"
fi
if is_truthy_value "$RAW_SANDBOX_SETTING"; then
  SANDBOX_ENABLED="1"
fi
if is_truthy_value "$RAW_SKIP_ONBOARDING"; then
  SKIP_ONBOARDING="1"
fi

OPENCLAW_CONFIG_DIR="${OPENCLAW_CONFIG_DIR:-$HOME/.openclaw}"
OPENCLAW_WORKSPACE_DIR="${OPENCLAW_WORKSPACE_DIR:-$HOME/.openclaw/workspace}"
OPENCLAW_AUTH_PROFILE_SECRET_DIR="${OPENCLAW_AUTH_PROFILE_SECRET_DIR:-$HOME/.openclaw-auth-profile-secrets}"

validate_mount_path_value "OPENCLAW_CONFIG_DIR" "$OPENCLAW_CONFIG_DIR"
validate_mount_path_value "OPENCLAW_WORKSPACE_DIR" "$OPENCLAW_WORKSPACE_DIR"
validate_mount_path_value "OPENCLAW_AUTH_PROFILE_SECRET_DIR" "$OPENCLAW_AUTH_PROFILE_SECRET_DIR"
if [[ -n "$HOME_VOLUME_NAME" ]]; then
  if [[ "$HOME_VOLUME_NAME" == *"/"* ]]; then
    validate_mount_path_value "OPENCLAW_HOME_VOLUME" "$HOME_VOLUME_NAME"
  else
    validate_named_volume "$HOME_VOLUME_NAME"
  fi
fi
if contains_disallowed_chars "$EXTRA_MOUNTS"; then
  fail "OPENCLAW_EXTRA_MOUNTS cannot contain control characters."
fi
if [[ -n "$SANDBOX_ENABLED" ]]; then
  validate_mount_path_value "OPENCLAW_DOCKER_SOCKET" "$DOCKER_SOCKET_PATH"
fi
if [[ -n "$PRESERVE_SANDBOX" && ! -S "$DOCKER_SOCKET_PATH" ]]; then
  fail "Existing sandbox Docker socket not found at $DOCKER_SOCKET_PATH. Restore it, or explicitly disable sandbox with OPENCLAW_SANDBOX=0."
fi
if [[ -n "$TIMEZONE" ]]; then
  if contains_disallowed_chars "$TIMEZONE"; then
    fail "OPENCLAW_TZ contains unsupported control characters."
  fi
  if [[ ! "$TIMEZONE" =~ ^[A-Za-z0-9/_+\-]+$ ]]; then
    fail "OPENCLAW_TZ must be a valid IANA timezone string (e.g. Asia/Shanghai)."
  fi
fi

mkdir -p "$OPENCLAW_CONFIG_DIR"
mkdir -p "$OPENCLAW_WORKSPACE_DIR"
mkdir -p "$OPENCLAW_AUTH_PROFILE_SECRET_DIR"


mkdir -p "$OPENCLAW_CONFIG_DIR/identity"
mkdir -p "$OPENCLAW_CONFIG_DIR/agents/main/agent"
mkdir -p "$OPENCLAW_CONFIG_DIR/agents/main/sessions"

export OPENCLAW_CONFIG_DIR
export OPENCLAW_WORKSPACE_DIR
export OPENCLAW_AUTH_PROFILE_SECRET_DIR
export OPENCLAW_GATEWAY_PORT="${OPENCLAW_GATEWAY_PORT:-18789}"
export OPENCLAW_BRIDGE_PORT="${OPENCLAW_BRIDGE_PORT:-18790}"
export OPENCLAW_GATEWAY_BIND="${OPENCLAW_GATEWAY_BIND:-lan}"
export OPENCLAW_DISABLE_BONJOUR="${OPENCLAW_DISABLE_BONJOUR:-}"
export OPENCLAW_IMAGE="$IMAGE_NAME"
export OPENCLAW_IMAGE_APT_PACKAGES="${OPENCLAW_IMAGE_APT_PACKAGES-${OPENCLAW_DOCKER_APT_PACKAGES:-}}"
export OPENCLAW_IMAGE_PIP_PACKAGES="${OPENCLAW_IMAGE_PIP_PACKAGES:-}"
export OPENCLAW_EXTENSIONS="${OPENCLAW_EXTENSIONS:-}"
export OPENCLAW_DOCKER_BUILD_NODE_OPTIONS="${OPENCLAW_DOCKER_BUILD_NODE_OPTIONS---max-old-space-size=8192}"
export OPENCLAW_DOCKER_BUILD_TSDOWN_MAX_OLD_SPACE_MB="${OPENCLAW_DOCKER_BUILD_TSDOWN_MAX_OLD_SPACE_MB:-}"
export OPENCLAW_DOCKER_BUILD_SKIP_DTS="${OPENCLAW_DOCKER_BUILD_SKIP_DTS:-1}"
export OPENCLAW_INSTALL_BROWSER="${OPENCLAW_INSTALL_BROWSER:-}"
export OPENCLAW_EXTRA_MOUNTS="$EXTRA_MOUNTS"
export OPENCLAW_HOME_VOLUME="$HOME_VOLUME_NAME"
export OPENCLAW_ALLOW_INSECURE_PRIVATE_WS="${OPENCLAW_ALLOW_INSECURE_PRIVATE_WS:-}"
export OPENCLAW_SANDBOX="$SANDBOX_ENABLED"
export OPENCLAW_DOCKER_SOCKET="$DOCKER_SOCKET_PATH"
export OPENCLAW_DOCKER_SETUP=1
export OPENCLAW_TZ="$TIMEZONE"
export OTEL_EXPORTER_OTLP_ENDPOINT="${OTEL_EXPORTER_OTLP_ENDPOINT:-}"
export OTEL_EXPORTER_OTLP_TRACES_ENDPOINT="${OTEL_EXPORTER_OTLP_TRACES_ENDPOINT:-}"
export OTEL_EXPORTER_OTLP_METRICS_ENDPOINT="${OTEL_EXPORTER_OTLP_METRICS_ENDPOINT:-}"
export OTEL_EXPORTER_OTLP_LOGS_ENDPOINT="${OTEL_EXPORTER_OTLP_LOGS_ENDPOINT:-}"
export OTEL_EXPORTER_OTLP_PROTOCOL="${OTEL_EXPORTER_OTLP_PROTOCOL:-}"
export OTEL_EXPORTER_OTLP_TRACES_PROTOCOL="${OTEL_EXPORTER_OTLP_TRACES_PROTOCOL:-}"
export OTEL_EXPORTER_OTLP_METRICS_PROTOCOL="${OTEL_EXPORTER_OTLP_METRICS_PROTOCOL:-}"
export OTEL_EXPORTER_OTLP_LOGS_PROTOCOL="${OTEL_EXPORTER_OTLP_LOGS_PROTOCOL:-}"
export OTEL_SERVICE_NAME="${OTEL_SERVICE_NAME:-}"
export OTEL_SEMCONV_STABILITY_OPT_IN="${OTEL_SEMCONV_STABILITY_OPT_IN:-}"
export OPENCLAW_OTEL_PRELOADED="${OPENCLAW_OTEL_PRELOADED:-}"
export OPENCLAW_SKIP_ONBOARDING="$SKIP_ONBOARDING"

DOCKER_GID=""
if [[ -n "$SANDBOX_ENABLED" && -S "$DOCKER_SOCKET_PATH" ]]; then
  DOCKER_GID="$(stat -c '%g' "$DOCKER_SOCKET_PATH" 2>/dev/null || stat -f '%g' "$DOCKER_SOCKET_PATH" 2>/dev/null || echo "")"
fi
export DOCKER_GID

COMPOSE_FILES=("$COMPOSE_FILE")
COMPOSE_ARGS=()

render_extra_compose() {
  local home_volume="$1" quiet="$2"
  shift 2
  local mount service
  local home_mounts=()

  if [[ -n "$home_volume" ]]; then
    home_mounts=(
      "${home_volume}:/home/node"
      "${OPENCLAW_CONFIG_DIR}:/home/node/.openclaw"
      "${OPENCLAW_WORKSPACE_DIR}:/home/node/.openclaw/workspace"
      "${OPENCLAW_AUTH_PROFILE_SECRET_DIR}:/home/node/.config/openclaw"
    )
  fi

  printf 'services:\n'
  for service in openclaw-gateway openclaw-cli; do
    printf '  %s:\n' "$service"
    if [[ -n "$quiet" ]]; then
      printf '    logging:\n      driver: none\n'
    fi
    if [[ -n "$home_volume" || $# -gt 0 ]]; then
      printf '    volumes:\n'
    fi
    if [[ -n "$home_volume" ]]; then
      if [[ "$service" == "openclaw-gateway" ]]; then
        for mount in "${home_mounts[@]}"; do
          validate_mount_spec "$mount"
        done
      fi
      for mount in "${home_mounts[@]}"; do
        printf '      - %s\n' "$(quote_yaml_string "$mount")"
      done
    fi
    for mount in "$@"; do
      validate_mount_spec "$mount"
      printf '      - %s\n' "$(quote_yaml_string "$mount")"
    done
  done

  if [[ -n "$home_volume" && "$home_volume" != *"/"* ]]; then
    validate_named_volume "$home_volume"
    cat <<YAML
volumes:
  ${home_volume}:
YAML
  fi
}



if [[ -n "$SANDBOX_ENABLED" ]]; then
  if [[ -z "${OPENCLAW_INSTALL_DOCKER_CLI:-}" ]]; then
    export OPENCLAW_INSTALL_DOCKER_CLI=1
  fi
fi

prepare_persistence_mounts() {
  prepare_image

  if [[ -n "$TIMEZONE" ]] && ! is_valid_timezone_in_image "$TIMEZONE"; then
    fail "OPENCLAW_TZ must be supported by $IMAGE_NAME (e.g. Asia/Shanghai)."
  fi






  echo ""
  echo "==> Fixing data-directory permissions"








  run_prestart_gateway --user root --entrypoint sh openclaw-gateway -c \
    'PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin; export PATH; \
   /usr/bin/find -P /home/node/.openclaw -xdev \( ! -path /home/node/.openclaw/workspace -o -prune \) -execdir /usr/bin/chown -h node:node {} +; \
   /usr/bin/chown -h node:node /home/node/.config; \
   /usr/bin/find -P /home/node/.config/openclaw -xdev -execdir /usr/bin/chown -h node:node {} +; \
   if [ -d /home/node/.openclaw/workspace/.openclaw ] && [ ! -L /home/node/.openclaw/workspace/.openclaw ]; then \
     /usr/bin/find -P /home/node/.openclaw/workspace/.openclaw -xdev -execdir /usr/bin/chown -h node:node {} +; \
   fi || true'
}

generate_gateway_token() {
  if command -v openssl >/dev/null 2>&1; then
    OPENCLAW_GATEWAY_TOKEN="$(openssl rand -hex 32)"
  else
    OPENCLAW_GATEWAY_TOKEN="$(od -An -v -N32 -tx1 /dev/urandom | tr -d '[:space:]')"
  fi || fail "Could not generate a gateway token."
  [[ "$OPENCLAW_GATEWAY_TOKEN" =~ ^[0-9a-f]{64}$ ]] || fail "Expected 32 random bytes for the gateway token."
}

export OPENCLAW_GATEWAY_TOKEN="${OPENCLAW_GATEWAY_TOKEN:-}"

VALID_MOUNTS=()
if [[ -n "$EXTRA_MOUNTS" ]]; then
  IFS=',' read -r -a mounts <<<"$EXTRA_MOUNTS"
  for mount in "${mounts[@]}"; do
    mount="${mount#"${mount%%[![:space:]]*}"}"
    mount="${mount%"${mount##*[![:space:]]}"}"
    if [[ -n "$mount" ]]; then
      VALID_MOUNTS+=("$mount")
    fi
  done
fi

extra_compose=""
if [[ -n "$HOME_VOLUME_NAME" || ${#VALID_MOUNTS[@]} -gt 0 ]]; then

  if [[ ${#VALID_MOUNTS[@]} -gt 0 ]]; then
    extra_compose="$(render_extra_compose "$HOME_VOLUME_NAME" "" "${VALID_MOUNTS[@]}")"
  else
    extra_compose="$(render_extra_compose "$HOME_VOLUME_NAME" "")"
  fi
fi

# Capture readable bytes before repair can transfer them to the container UID.
# Only the digest crosses that boundary; choose credentials after repair and
# verify the mounted bytes are still the ones the host admitted.
config_path="$OPENCLAW_CONFIG_DIR/openclaw.json"
CONFIG_DIGEST=""
CONFIG_SOURCE_PATH="$(CDPATH='' cd -- "$OPENCLAW_CONFIG_DIR" && pwd -P)/openclaw.json"
if [[ -z "$OPENCLAW_GATEWAY_TOKEN" && -f "$config_path" && -r "$config_path" ]]; then
  CONFIG_DIGEST="$(read_config_digest "$config_path")" ||
    fail "Could not verify the existing gateway config. Install sha256sum or shasum."
fi
# Both metadata repair and credential inspection use an ephemeral logging
# override. A service's forwarding logger must never receive a resolved token.
if [[ ${#VALID_MOUNTS[@]} -gt 0 ]]; then
  prestart_compose="$(render_extra_compose "$HOME_VOLUME_NAME" quiet "${VALID_MOUNTS[@]}")"
else
  prestart_compose="$(render_extra_compose "$HOME_VOLUME_NAME" quiet)"
fi
COMPOSE_ARGS=(-f "$COMPOSE_FILE" -f -)
prepare_persistence_mounts <<<"$prestart_compose"

CHECK_MOUNTED_AUTH=""
UNREADABLE_CONFIG=""
if [[ -z "$OPENCLAW_GATEWAY_TOKEN" ]]; then
  if [[ -n "$CONFIG_DIGEST" || ( -f "$config_path" && -r "$config_path" ) ]]; then
    if [[ -z "$CONFIG_DIGEST" ]]; then
      CONFIG_DIGEST="$(read_config_digest "$config_path")" || fail "Could not verify the restored gateway config."
    fi
    OPENCLAW_GATEWAY_TOKEN="$(read_config_gateway_token "$CONFIG_DIGEST" "$CONFIG_SOURCE_PATH")" ||
      fail "Could not read the existing gateway config at $config_path. Check the Docker bind mount or set OPENCLAW_GATEWAY_TOKEN explicitly."
  fi
  if [[ -n "$OPENCLAW_GATEWAY_TOKEN" ]]; then
    echo "Reusing gateway token from $config_path"
  elif [[ -f "$config_path" && -n "$SKIP_ONBOARDING" ]]; then
    CHECK_MOUNTED_AUTH=1
  elif [[ -f "$config_path" && ! -r "$config_path" ]]; then
    UNREADABLE_CONFIG=1
  fi
fi

if [[ -z "$OPENCLAW_GATEWAY_TOKEN" ]]; then
  OPENCLAW_GATEWAY_TOKEN="$(read_saved_gateway_token)" || fail "Could not read the saved gateway token with Docker Compose."
  if [[ -n "$OPENCLAW_GATEWAY_TOKEN" ]]; then
    echo "Loaded saved gateway token from $ROOT_DIR/.env"
  fi
fi

if [[ -n "$CHECK_MOUNTED_AUTH" ]]; then
  auth_mode="$(run_prestart_node --input-type=module --eval '
import { readConfigFileSnapshot } from "openclaw/plugin-sdk/health";
import { resolveGatewayAuth } from "openclaw/plugin-sdk/gateway-runtime";
import { getRuntimeConfigSnapshot, setRuntimeConfigSnapshot } from "openclaw/plugin-sdk/runtime-config-snapshot";
import {
  coerceSecretRef,
  hasConfiguredSecretInput,
  resolveRequiredConfiguredSecretRefInputString,
} from "openclaw/plugin-sdk/secret-input-runtime";

const snapshot = await readConfigFileSnapshot({ observe: false });
if (!snapshot.exists || !snapshot.valid) process.exit(1);
// The Gateway resolver selects the full-config credential plan by snapshot identity.
setRuntimeConfigSnapshot(snapshot.config);
const config = getRuntimeConfigSnapshot();
const auth = config.gateway?.auth;
if (auth?.mode && !["token", "password", "none"].includes(auth.mode)) process.exit(1);
const defaults = config.secrets?.defaults;
const hasToken = hasConfiguredSecretInput(auth?.token, defaults);
const hasPassword = hasConfiguredSecretInput(auth?.password, defaults);
const tokenRef = coerceSecretRef(auth?.token, defaults);
let authOverride;
if (tokenRef && auth?.mode !== "password") {
  // Onboarding writes this exact reference; its value is persisted in .env.
  if (tokenRef.source !== "env" || tokenRef.id !== "OPENCLAW_GATEWAY_TOKEN" || !process.env.OPENCLAW_GATEWAY_TOKEN) process.exit(1);
  authOverride = { token: await resolveRequiredConfiguredSecretRefInputString({
    config, env: process.env, value: auth.token, path: "gateway.auth.token",
  }) };
}
if ((auth?.mode === "token" || auth?.mode === "none") && hasPassword) process.exit(1);
const ref = coerceSecretRef(auth?.password, defaults);
if (ref) {
  if (ref.source !== "env") process.exit(1);
  const password = await resolveRequiredConfiguredSecretRefInputString({
    config, env: process.env, value: auth.password, path: "gateway.auth.password",
  });
  authOverride = { password };
}
const resolved = resolveGatewayAuth({ authConfig: auth, authOverride });
// Remote credentials can participate in startup fallback. Their presence rules out an empty config.
const remote = config.gateway?.remote ?? {};
const hasRemoteCredential = Object.hasOwn(remote, "token") || Object.hasOwn(remote, "password");
const noSharedCredential = !hasToken && !hasPassword && !resolved.password && !hasRemoteCredential;
if (resolved.mode === "token" && resolved.token && !hasPassword) {
  process.stdout.write(`token\n${resolved.token}`);
} else if (resolved.mode === "password" && resolved.password) {
  process.stdout.write("password");
} else if (resolved.mode === "token" && noSharedCredential) {
  process.stdout.write("unconfigured");
} else if (resolved.mode === "none" && noSharedCredential && (config.gateway?.tailscale?.mode ?? "off") === "off") {
  process.stdout.write("none");
} else {
  process.exit(1);
}
' <<<"$prestart_compose" 2>/dev/null)" || auth_mode=""
  # A loopback Gateway with explicit auth=none ignores the setup token. Check the bind
  # sync_gateway_config will apply, which can differ from the mounted config.
  if [[ "$auth_mode" == none && "$OPENCLAW_GATEWAY_BIND" == loopback ]]; then
    auth_mode=unconfigured
  fi
  case "$auth_mode" in
    password) OPENCLAW_GATEWAY_TOKEN=""; echo "Using password authentication from the mounted Gateway config." ;;
    unconfigured) ;;
    token$'\n'*) OPENCLAW_GATEWAY_TOKEN="${auth_mode#*$'\n'}" ;;
    *) fail "Cannot confirm authentication in the mounted Gateway config. Restore a valid config with working credentials or set OPENCLAW_GATEWAY_TOKEN explicitly." ;;
  esac
fi
if [[ -z "$OPENCLAW_GATEWAY_TOKEN" && "${auth_mode:-}" != password ]]; then
  if [[ -n "$UNREADABLE_CONFIG" ]]; then
    fail "Cannot read $config_path after restoring data-directory permissions and no saved gateway token is available. Restore read access or set OPENCLAW_GATEWAY_TOKEN explicitly."
  else
    generate_gateway_token
  fi
fi
if contains_disallowed_chars "$OPENCLAW_GATEWAY_TOKEN"; then
  fail "Gateway token contains unsupported control characters."
fi
COMPOSE_ARGS=()

if [[ -n "$extra_compose" ]]; then
  printf '%s\n' "$extra_compose" >"$EXTRA_COMPOSE_FILE"
  COMPOSE_FILES+=("$EXTRA_COMPOSE_FILE")
fi
for compose_file in "${COMPOSE_FILES[@]}"; do
  COMPOSE_ARGS+=("-f" "$compose_file")
done


BASE_COMPOSE_ARGS=("${COMPOSE_ARGS[@]}")
COMPOSE_HINT="docker compose"
for compose_file in "${COMPOSE_FILES[@]}"; do
  COMPOSE_HINT+=" -f ${compose_file}"
done

write_setup_env_value() {
  local key="$1" value="$2"
  if [[ "$key" != OPENCLAW_GATEWAY_TOKEN || "$value" =~ ^[a-zA-Z0-9_./:=,@%+-]*$ ]]; then
    printf '%s=%s\n' "$key" "$value"
    return
  fi
  # Double quoting protects whitespace/comments; Compose uses $$ for a literal
  # dollar. Escape backslashes first so its dotenv decoder restores exact bytes.
  value="${value//\\/\\\\}"
  value="${value//\"/\\\"}"
  value="${value//\$/\$\$}"
  value="${value//$'\n'/\\n}"
  value="${value//$'\r'/\\r}"
  value="${value//$'\t'/\\t}"
  printf '%s="%s"\n' "$key" "$value"
}

upsert_env() {
  local file="$1"
  shift
  local -a keys=("$@")
  local tmp
  tmp="$(mktemp)"


  local seen=" "

  if [[ -f "$file" ]]; then
    while IFS= read -r line || [[ -n "$line" ]]; do
      local key="${line%%=*}"
      local replaced=false
      for k in "${keys[@]}"; do
        if [[ "$key" == "$k" ]]; then
          write_setup_env_value "$k" "${!k-}" >>"$tmp"
          seen="$seen$k "
          replaced=true
          break
        fi
      done
      if [[ "$replaced" == false ]]; then
        printf '%s\n' "$line" >>"$tmp"
      fi
    done <"$file"
  fi

  for k in "${keys[@]}"; do
    if [[ "$seen" != *" $k "* ]]; then
      write_setup_env_value "$k" "${!k-}" >>"$tmp"
    fi
  done

  mv "$tmp" "$file"
}

upsert_env "$ENV_FILE" \
  OPENCLAW_CONFIG_DIR \
  OPENCLAW_WORKSPACE_DIR \
  OPENCLAW_AUTH_PROFILE_SECRET_DIR \
  OPENCLAW_GATEWAY_PORT \
  OPENCLAW_BRIDGE_PORT \
  OPENCLAW_GATEWAY_BIND \
  OPENCLAW_DISABLE_BONJOUR \
  OPENCLAW_GATEWAY_TOKEN \
  OPENCLAW_IMAGE \
  OPENCLAW_EXTRA_MOUNTS \
  OPENCLAW_HOME_VOLUME \
  OPENCLAW_IMAGE_APT_PACKAGES \
  OPENCLAW_IMAGE_PIP_PACKAGES \
  OPENCLAW_EXTENSIONS \
  OPENCLAW_DOCKER_BUILD_NODE_OPTIONS \
  OPENCLAW_DOCKER_BUILD_TSDOWN_MAX_OLD_SPACE_MB \
  OPENCLAW_DOCKER_BUILD_SKIP_DTS \
  OPENCLAW_INSTALL_BROWSER \
  OPENCLAW_SANDBOX \
  OPENCLAW_DOCKER_SOCKET \
  DOCKER_GID \
  OPENCLAW_INSTALL_DOCKER_CLI \
  OPENCLAW_ALLOW_INSECURE_PRIVATE_WS \
  OPENCLAW_TZ \
  OTEL_EXPORTER_OTLP_ENDPOINT \
  OTEL_EXPORTER_OTLP_TRACES_ENDPOINT \
  OTEL_EXPORTER_OTLP_METRICS_ENDPOINT \
  OTEL_EXPORTER_OTLP_LOGS_ENDPOINT \
  OTEL_EXPORTER_OTLP_PROTOCOL \
  OTEL_EXPORTER_OTLP_TRACES_PROTOCOL \
  OTEL_EXPORTER_OTLP_METRICS_PROTOCOL \
  OTEL_EXPORTER_OTLP_LOGS_PROTOCOL \
  OTEL_SERVICE_NAME \
  OTEL_SEMCONV_STABILITY_OPT_IN \
  OPENCLAW_OTEL_PRELOADED \
  OPENCLAW_SKIP_ONBOARDING

echo ""
if [[ -n "$SKIP_ONBOARDING" ]]; then
  echo "==> Skipping onboarding (OPENCLAW_SKIP_ONBOARDING is set)"
else
  echo "==> Onboarding (interactive)"
  echo "Docker setup pins Gateway mode to local."
  echo "Gateway runtime bind comes from OPENCLAW_GATEWAY_BIND (default: lan)."
  echo "Current runtime bind: $OPENCLAW_GATEWAY_BIND"
  if is_truthy_value "$OPENCLAW_DISABLE_BONJOUR"; then
    echo "Bonjour/mDNS advertising: force disabled (OPENCLAW_DISABLE_BONJOUR=$OPENCLAW_DISABLE_BONJOUR)."
  elif [[ -z "$OPENCLAW_DISABLE_BONJOUR" ]]; then
    echo "Bonjour/mDNS advertising: auto (disabled inside the Gateway container unless explicitly enabled)."
  else
    echo "Bonjour/mDNS advertising: explicitly enabled (OPENCLAW_DISABLE_BONJOUR=$OPENCLAW_DISABLE_BONJOUR)."
  fi
  echo "Gateway token: stored in Docker environment/config (not printed)."
  echo "Tailscale exposure: Off (use host-level tailnet/Tailscale setup separately)."
  echo "Install Gateway daemon: No (managed by Docker Compose)"
  echo ""
  ONBOARD_ARGS=(
    --mode local
    --no-install-daemon
    --gateway-auth token
    --gateway-token-ref-env OPENCLAW_GATEWAY_TOKEN
    --skip-health
    --skip-ui
    --suppress-gateway-token-output
  )
  if run_prestart_cli onboard --help | grep -F -- "--gateway-bind-display" >/dev/null; then
    ONBOARD_ARGS+=(--gateway-bind-display "$OPENCLAW_GATEWAY_BIND")
  fi
  run_prestart_cli onboard "${ONBOARD_ARGS[@]}"
fi

echo ""
echo "==> Docker gateway defaults"
sync_gateway_config

if [[ -n "$PRESERVE_SANDBOX" ]]; then
  saved_sandbox_mode="$(run_prestart_cli config get agents.defaults.sandbox.mode 2>/dev/null || true)"
  case "$saved_sandbox_mode" in
    all | non-main) ;;
    *) fail "Existing sandbox overlay has no enabled sandbox configuration. Set OPENCLAW_SANDBOX=1 to repair it, or OPENCLAW_SANDBOX=0 to remove it." ;;
  esac
fi

echo ""
echo "==> Provider setup (optional)"
echo "WhatsApp (QR):"
echo "  ${COMPOSE_HINT} run --rm openclaw-cli channels login --channel whatsapp"
echo "Telegram (bot token):"
echo "  ${COMPOSE_HINT} run --rm openclaw-cli channels add --channel telegram --token <token>"
echo "Discord (bot token):"
echo "  ${COMPOSE_HINT} run --rm openclaw-cli channels add --channel discord --token <token>"
echo "Docs: https://docs.openclaw.ai/channels"

if [[ -n "$SANDBOX_ENABLED" && -n "$OFFLINE_MODE" ]]; then
  echo ""
  echo "==> Sandbox preflight"
  validate_offline_sandbox_prerequisites
fi
if [[ -n "$SANDBOX_ENABLED" && -z "$OFFLINE_MODE" ]]; then
  echo ""
  echo "==> Sandbox setup"

  sandbox_dockerfile="$ROOT_DIR/scripts/docker/sandbox/Dockerfile"
  if [[ -z "$PRESERVE_SANDBOX" && ! -S "$DOCKER_SOCKET_PATH" ]]; then
    echo "WARNING: OPENCLAW_SANDBOX enabled but Docker socket not found at $DOCKER_SOCKET_PATH." >&2
    echo "  Sandbox requires Docker socket access. Skipping sandbox setup." >&2
    SANDBOX_ENABLED=""
  fi

  if [[ -n "$SANDBOX_ENABLED" && -f "$sandbox_dockerfile" ]]; then
    echo "Building sandbox image: $DEFAULT_SANDBOX_IMAGE"
    docker_build_exec \
      -t "$DEFAULT_SANDBOX_IMAGE" \
      -f "$sandbox_dockerfile" \
      "$ROOT_DIR"
  elif [[ -n "$SANDBOX_ENABLED" ]]; then
    echo "WARNING: sandbox Dockerfile not found at $sandbox_dockerfile" >&2
    echo "  No sandbox image will be built." >&2
    echo "  Agent exec may fail if the configured sandbox image does not exist." >&2
  fi


  if [[ -n "$SANDBOX_ENABLED" ]] &&
    ! run_compose_one_off --rm --entrypoint docker openclaw-gateway --version >/dev/null 2>&1; then
    if [[ -n "$PRESERVE_SANDBOX" ]]; then
      fail "Existing sandbox requires Docker CLI in $IMAGE_NAME. Rebuild with OPENCLAW_INSTALL_DOCKER_CLI=1 or use an image that includes it."
    fi
    echo "WARNING: Docker CLI not found inside the container image." >&2
    echo "  Sandbox requires Docker CLI. Rebuild with --build-arg OPENCLAW_INSTALL_DOCKER_CLI=1" >&2
    echo "  or use a local build (OPENCLAW_IMAGE=openclaw:local). Skipping sandbox setup." >&2
    SANDBOX_ENABLED=""
  fi
fi

if [[ -n "$PRESERVE_SANDBOX" ]]; then
  COMPOSE_ARGS+=("-f" "$SANDBOX_COMPOSE_FILE")
  COMPOSE_HINT+=" -f ${SANDBOX_COMPOSE_FILE}"
  echo "Preserving the existing sandbox configuration and Docker socket mount."
fi

echo ""
echo "==> Starting gateway"
run_gateway_up current
wait_for_gateway_health


if [[ -n "$SANDBOX_ENABLED" && -z "$PRESERVE_SANDBOX" ]]; then



  cat >"$SANDBOX_COMPOSE_FILE" <<YAML
services:
  openclaw-gateway:
    volumes:
      - $(quote_yaml_string "${DOCKER_SOCKET_PATH}:/var/run/docker.sock")
YAML
  if [[ -n "${DOCKER_GID:-}" ]]; then
    cat >>"$SANDBOX_COMPOSE_FILE" <<YAML
    group_add:
      - "${DOCKER_GID}"
YAML
  fi
  COMPOSE_ARGS+=("-f" "$SANDBOX_COMPOSE_FILE")
  echo "==> Sandbox: added Docker socket mount"

  sandbox_config_ok=true
  for sandbox_setting in mode:non-main scope:agent workspaceAccess:none; do
    sandbox_path="agents.defaults.sandbox.${sandbox_setting%%:*}"
    if ! run_runtime_cli current no-deps \
      config set "$sandbox_path" "${sandbox_setting#*:}" >/dev/null; then
      echo "WARNING: Failed to set $sandbox_path" >&2
      sandbox_config_ok=false
    fi
  done

  if [[ "$sandbox_config_ok" == true ]]; then
    echo "Sandbox enabled: mode=non-main, scope=agent, workspaceAccess=none"
    echo "Docs: https://docs.openclaw.ai/gateway/sandboxing"

    run_gateway_up current
  else
    echo "WARNING: Sandbox config was partially applied. Check errors above." >&2
    echo "  Skipping gateway restart to avoid exposing Docker socket without a full sandbox policy." >&2
    if ! run_runtime_cli base no-deps \
      config set agents.defaults.sandbox.mode "off" >/dev/null; then
      echo "WARNING: Failed to roll back agents.defaults.sandbox.mode to off" >&2
    else
      echo "Sandbox mode rolled back to off due to partial sandbox config failure."
    fi
    if [[ -n "${SANDBOX_COMPOSE_FILE:-}" ]]; then
      rm -f "$SANDBOX_COMPOSE_FILE"
    fi

    run_gateway_up base --force-recreate
  fi
elif [[ -z "$PRESERVE_SANDBOX" ]]; then



  if ! run_runtime_cli current with-deps \
    config set agents.defaults.sandbox.mode "off" >/dev/null; then
    echo "WARNING: Failed to reset agents.defaults.sandbox.mode to off" >&2
  fi
  if [[ -f "$SANDBOX_COMPOSE_FILE" ]]; then
    rm -f "$SANDBOX_COMPOSE_FILE"
  fi
fi

echo ""
if [[ "$GATEWAY_HEALTHY" == true ]]; then
  echo "Gateway running with host port mapping."
fi
echo "Access from tailnet devices via the host's tailnet IP."
echo "Config: $OPENCLAW_CONFIG_DIR"
echo "Workspace: $OPENCLAW_WORKSPACE_DIR"
if [[ -n "$OPENCLAW_GATEWAY_TOKEN" ]]; then
  echo "Token: stored in Docker environment/config (not printed)."
fi
echo ""
echo "Commands:"
echo "  ${COMPOSE_HINT} logs -f openclaw-gateway"
if [[ -n "$OPENCLAW_GATEWAY_TOKEN" ]]; then
  echo "  ${COMPOSE_HINT} exec openclaw-gateway sh -lc 'node dist/index.js gateway health --token \"\$OPENCLAW_GATEWAY_TOKEN\"'"
else
  echo "  ${COMPOSE_HINT} exec openclaw-gateway node dist/index.js gateway health"
fi
