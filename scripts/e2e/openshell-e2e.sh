#!/usr/bin/env bash
set -euo pipefail
umask 077
fixture_root="$(mktemp -d /tmp/openshell-e2e.XXXXXX)"
gateway_name="openshell-e2e-${GITHUB_RUN_ID:-local}-${GITHUB_RUN_ATTEMPT:-$$}"
gateway_log_dir="${RUNNER_TEMP:-${TMPDIR:-/tmp}}"
gateway_port=17680
gateway_pid=""
command_pid=""
run_owned() {
  setsid "$@" &
  command_pid=$!
  local command_result=0
  wait "$command_pid" || command_result=$?
  if kill -0 -- "-$command_pid" 2>/dev/null; then
    echo "OpenShell command left a running process group after its leader exited." >&2
    (( command_result != 0 )) || command_result=1
    exit "$command_result"
  fi
  command_pid=""
  return "$command_result"
}
owned_target_running() {
  local target="$1"
  if [[ "$target" == -* ]]; then
    kill -0 -- "$target" 2>/dev/null
    return "$?"
  fi
  local child
  local children=()
  mapfile -t children < <(jobs -pr)
  for child in "${children[@]}"; do
    [[ "$child" == "$target" ]] && return 0
  done
  return 1
}
cleanup() {
  local result=$?
  trap - EXIT
  trap '' INT TERM
  local pid
  local owned_pids=()
  [[ -n "$gateway_pid" ]] && owned_pids+=("$gateway_pid")
  [[ -n "$command_pid" ]] && owned_pids+=("-$command_pid")
  for pid in "${owned_pids[@]}"; do
    if owned_target_running "$pid" && ! kill -TERM -- "$pid" 2>/dev/null; then
      if owned_target_running "$pid"; then
        (( result != 0 )) || result=1
      fi
    fi
  done
  for _ in $(seq 1 20); do
    local remaining=()
    for pid in "${owned_pids[@]}"; do
      if owned_target_running "$pid"; then
        remaining+=("$pid")
      else
        wait "${pid#-}" 2>/dev/null || true
      fi
    done
    owned_pids=("${remaining[@]}")
    (( ${#owned_pids[@]} )) || break
    sleep 0.2
  done
  local unsettled=0
  for pid in "${owned_pids[@]}"; do
    if ! owned_target_running "$pid"; then
      wait "${pid#-}" 2>/dev/null || true
      continue
    fi
    kill -KILL -- "$pid" 2>/dev/null || true
    (( result != 0 )) || result=1
    wait "${pid#-}" 2>/dev/null || true
    if owned_target_running "$pid"; then unsettled=1; fi
  done
  local docker_cleanup_ok=0
  if timeout --kill-after=1s 2s bash -s -- "$gateway_name" <<'CLEANUP_DOCKER'
set -euo pipefail
namespace="$1"
listed="$(docker ps -aq \
  --filter "label=openshell.ai/managed-by=openshell" \
  --filter "label=openshell.ai/sandbox-namespace=$namespace")"
helpers="$(docker ps -aq --filter "label=openclaw.ai/openshell-e2e-gateway=$namespace")"
ids=()
while IFS= read -r id; do
  [[ -n "$id" ]] || continue
  [[ "$id" =~ ^[0-9a-f]+$ ]] || exit 1
  ids+=("$id")
done <<< "$listed"$'\n'"$helpers"
if (( ${#ids[@]} )); then docker rm -f -- "${ids[@]}"; fi
networks="$(docker network ls --format '{{.Name}}')"
if grep -Fxq -- "$namespace" <<< "$networks"; then docker network rm "$namespace"; fi
CLEANUP_DOCKER
  then
    docker_cleanup_ok=1
  else
    (( result != 0 )) || result=1
  fi
  if (( unsettled == 0 && docker_cleanup_ok == 1 )); then
    if ! rm -rf -- "$fixture_root"; then (( result != 0 )) || result=1; fi
  else
    echo "Retaining OpenShell fixture state because owned cleanup did not complete." >&2
  fi
  exit "$result"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
export XDG_CONFIG_HOME="$fixture_root/config"
export XDG_STATE_HOME="$fixture_root/state"
export OPENCLAW_E2E_OPENSHELL_CONFIG_HOME="$XDG_CONFIG_HOME"
export OPENSHELL_LOCAL_TLS_DIR="$fixture_root/pki"
mkdir -p "$XDG_CONFIG_HOME" "$XDG_STATE_HOME"
run_owned openshell-gateway generate-certs --output-dir "$OPENSHELL_LOCAL_TLS_DIR" \
  --server-san 127.0.0.1 --server-san localhost --server-san host.openshell.internal
cat > "$fixture_root/gateway.toml" <<TOML
[openshell]
version = 2
[openshell.gateway]
compute_driver = "docker"
[openshell.gateway.mtls_auth]
enabled = true
[openshell.drivers.docker]
sandbox_label = "$gateway_name"
grpc_endpoint = "https://127.0.0.1:$gateway_port"
TOML
RUST_LOG=info openshell-gateway --config "$fixture_root/gateway.toml" \
  --bind-address 0.0.0.0 --port "$gateway_port" \
  > "$gateway_log_dir/$gateway_name.raw.log" 2>&1 &
gateway_pid=$!
run_owned openshell gateway add --local --name "$gateway_name" "https://127.0.0.1:$gateway_port"
ready_deadline=$((SECONDS + 60))
until run_owned timeout --foreground 5s openshell --gateway "$gateway_name" whoami \
  > "$fixture_root/whoami.txt" 2> "$fixture_root/auth-error.txt"; do
  owned_target_running "$gateway_pid" || {
    echo "OpenShell gateway exited before authenticated readiness." >&2
    exit 1
  }
  if (( SECONDS >= ready_deadline )); then
    cat "$fixture_root/auth-error.txt" >&2
    exit 1
  fi
  sleep 1
done
owned_target_running "$gateway_pid"
run_owned timeout --foreground 20s openshell --gateway "$gateway_name" sandbox list
echo "OpenShell bootstrap passed: owned gateway and protected whoami/sandbox list."
run_owned pnpm test:e2e:openshell
