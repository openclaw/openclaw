#!/usr/bin/env bash
set -euo pipefail

usage() {
  cat <<'USAGE'
Usage: wait-for-text.sh -t target -p pattern [options]

Poll a tmux pane for text and exit when found.

The search includes echoed input and scrollback. For command completion, use a
unique marker whose full text does not appear in the command sent to tmux.

Options:
  -t, --target    tmux target (session:window.pane), required
  -p, --pattern   regex pattern to look for, required
  -F, --fixed     treat pattern as a fixed string (grep -F)
  -T, --timeout   seconds to wait (integer, default: 15)
  -i, --interval  poll interval in seconds (default: 0.5)
  -l, --lines     number of history lines to inspect (integer, default: 1000)
  -h, --help      show this help
USAGE
}

target=""
pattern=""
grep_flag="-E"
timeout=15
interval=0.5
lines=1000

while [[ $# -gt 0 ]]; do
  case "$1" in
    -t|--target)   target="${2?Missing value for $1 (see --help)}"; shift 2 ;;
    -p|--pattern)  pattern="${2?Missing value for $1 (see --help)}"; shift 2 ;;
    -F|--fixed)    grep_flag="-F"; shift ;;
    -T|--timeout)  timeout="${2?Missing value for $1 (see --help)}"; shift 2 ;;
    -i|--interval) interval="${2?Missing value for $1 (see --help)}"; shift 2 ;;
    -l|--lines)    lines="${2?Missing value for $1 (see --help)}"; shift 2 ;;
    -h|--help)     usage; exit 0 ;;
    *) echo "Unknown option: $1" >&2; usage; exit 1 ;;
  esac
done

if [[ -z "$target" || -z "$pattern" ]]; then
  echo "target and pattern are required" >&2
  usage
  exit 1
fi

if ! [[ "$timeout" =~ ^[0-9]+$ ]]; then
  echo "timeout must be an integer number of seconds" >&2
  exit 1
fi

if ! [[ "$lines" =~ ^[0-9]+$ ]]; then
  echo "lines must be an integer" >&2
  exit 1
fi

# grep returns 1 for a valid pattern with no input; syntax errors must not poll.
grep "$grep_flag" -- "$pattern" </dev/null >/dev/null || {
  status=$?
  if (( status != 1 )); then
    exit "$status"
  fi
}

if ! command -v tmux >/dev/null 2>&1; then
  echo "tmux not found in PATH" >&2
  exit 1
fi

# End time in epoch seconds (integer, good enough for polling)
start_epoch=$(date +%s)
deadline=$((start_epoch + 10#$timeout))

while true; do
  # -J joins wrapped lines, -S uses negative index to read last N lines
  capture_failed=false
  pane_text="$(tmux capture-pane -p -J -t "$target" -S "-${lines}" 2>&1)" || capture_failed=true
  if [[ "$capture_failed" == false ]] &&
    printf '%s\n' "$pane_text" | grep "$grep_flag" -- "$pattern" >/dev/null 2>&1; then
    exit 0
  fi

  now=$(date +%s)
  if (( now >= deadline )); then
    if [[ "$capture_failed" == true ]]; then
      printf 'Could not read tmux pane %s: %s\n' "$target" "$pane_text" >&2
    else
      printf 'Timed out after %ss waiting for pattern: %s\nLast %s lines from %s:\n%s\n' \
        "$timeout" "$pattern" "$lines" "$target" "$pane_text" >&2
    fi
    exit 1
  fi

  # Sleep no longer than the time left, so the last probe happens at the deadline
  # instead of up to a full interval past it. Sleep still rejects invalid intervals.
  wait_interval="$interval"
  if [[ "$interval" =~ ^([0-9]+([.][0-9]*)?|[.][0-9]+)$ ]]; then
    wait_interval=$(awk -v interval="$interval" -v remaining="$((deadline - now))" \
      'BEGIN { print (interval + 0 > remaining ? remaining : interval) }')
  fi
  sleep "$wait_interval"
done
