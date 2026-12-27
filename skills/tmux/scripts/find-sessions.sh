#!/usr/bin/env bash
set -euo pipefail

usage() {
  cat <<'USAGE'
Usage: find-sessions.sh [-L socket-name|-S socket-path|-A] [-q pattern]

List tmux sessions on a socket (default tmux socket if none provided).

Options:
  -L, --socket       tmux socket name (passed to tmux -L)
  -S, --socket-path  tmux socket path (passed to tmux -S)
  -A, --all          scan all sockets under OPENCLAW_TMUX_SOCKET_DIR
  -q, --query        case-insensitive substring to filter session names
  -h, --help         show this help
USAGE
}

socket_name=""
socket_path=""
query=""
scan_all=false
socket_dir="${OPENCLAW_TMUX_SOCKET_DIR:-${TMPDIR:-/tmp}/openclaw-tmux-sockets}"

while [[ $# -gt 0 ]]; do
  case "$1" in
    -L|--socket)      socket_name="${2?Missing value for $1 (see --help)}"; shift 2 ;;
    -S|--socket-path) socket_path="${2?Missing value for $1 (see --help)}"; shift 2 ;;
    -A|--all)         scan_all=true; shift ;;
    -q|--query)       query="${2?Missing value for $1 (see --help)}"; shift 2 ;;
    -h|--help)        usage; exit 0 ;;
    *) echo "Unknown option: $1" >&2; usage; exit 1 ;;
  esac
done

if [[ "$scan_all" == true && ( -n "$socket_name" || -n "$socket_path" ) ]]; then
  echo "Cannot combine --all with -L or -S" >&2
  exit 1
fi

if [[ -n "$socket_name" && -n "$socket_path" ]]; then
  echo "Use either -L or -S, not both" >&2
  exit 1
fi

if ! command -v tmux >/dev/null 2>&1; then
  echo "tmux not found in PATH" >&2
  exit 1
fi

# A deleted job TMPDIR should not prevent a lookup of a live socket.
if ! capture_dir="$(mktemp -d 2>/dev/null)"; then
  capture_dir="$(mktemp -d /tmp/openclaw-tmux.XXXXXXXXXX)"
fi
trap 'rm -rf -- "$capture_dir"' EXIT

list_sessions() {
  local label="$1"; shift
  local session_format=$'#{session_name}\t#{session_attached}\t#{t:session_created}'
  local sessions diagnostic

  # tmux can report diagnostics on stderr even when the lookup exits zero.
  if ! tmux "$@" list-sessions -F "$session_format" >"$capture_dir/stdout" 2>"$capture_dir/stderr"; then
    diagnostic="$(<"$capture_dir/stderr")"
    printf 'Could not list tmux sessions on %s: %s\n' "$label" "$diagnostic" >&2
    if [[ "$scan_all" == true && "$diagnostic" == "no server running on $2" ]]; then
      return 2
    fi
    return 1
  fi
  cat "$capture_dir/stderr" >&2
  sessions="$(<"$capture_dir/stdout")"

  if [[ -n "$query" ]]; then
    sessions="$(printf '%s\n' "$sessions" |
      while IFS= read -r session; do
        if printf '%s\n' "${session%%$'\t'*}" | grep -Fqi -- "$query"; then
          printf '%s\n' "$session"
        fi
      done)"
  fi

  if [[ -z "$sessions" ]]; then
    echo "No sessions found on $label"
    return 0
  fi

  echo "Sessions on $label:"
  printf '%s\n' "$sessions" | while IFS=$'\t' read -r name attached created; do
    attached_label=$([[ "$attached" -gt 0 ]] && echo "attached" || echo "detached")
    printf '  - %s (%s, started %s)\n' "$name" "$attached_label" "$created"
  done
}

if [[ "$scan_all" == true ]]; then
  if [[ ! -d "$socket_dir" ]]; then
    echo "Socket directory not found: $socket_dir" >&2
    exit 1
  fi

  shopt -s nullglob dotglob
  sockets=()
  for sock in "$socket_dir"/*; do
    if [[ -S "$sock" ]]; then
      sockets+=("$sock")
    fi
  done
  shopt -u nullglob dotglob

  if [[ "${#sockets[@]}" -eq 0 ]]; then
    echo "No sockets found under $socket_dir" >&2
    exit 1
  fi

  found_server=false
  exit_code=0
  for sock in "${sockets[@]}"; do
    if list_sessions "socket path '$sock'" -S "$sock"; then
      found_server=true
    elif [[ $? != 2 ]]; then
      exit_code=1
    fi
  done
  [[ "$found_server" == true ]] || exit 1
  exit "$exit_code"
fi

if [[ -n "$socket_name" ]]; then
  list_sessions "socket name '$socket_name'" -L "$socket_name"
elif [[ -n "$socket_path" ]]; then
  list_sessions "socket path '$socket_path'" -S "$socket_path"
else
  list_sessions "default socket"
fi
