#!/usr/bin/env bash

openclaw_timeout_ms() {
  local value=""
  if [[ -n "${OPENCLAW_TIMEOUTS:-}" ]]; then
    if command -v jq >/dev/null 2>&1; then
      value="$(jq -enr --arg key "$1" 'env.OPENCLAW_TIMEOUTS | fromjson | objects | .[$key] | numbers | select(. == floor and . > 0 and . <= 2147000000) | floor' 2>/dev/null)" || value=""
    elif command -v python3 >/dev/null 2>&1; then
      value="$(python3 -I -c 'import json, os, sys
v = json.loads(os.environ["OPENCLAW_TIMEOUTS"])[sys.argv[1]]
if type(v) in (int, float) and 0 < v <= 2147000000 and int(v) == v:
    print(int(v))' "$1" 2>/dev/null)" || value=""
    elif command -v node >/dev/null 2>&1; then
      value="$(NODE_OPTIONS='' node -e 'const v = JSON.parse(process.env.OPENCLAW_TIMEOUTS)[process.argv[1]]; if (Number.isSafeInteger(v) && v > 0 && v <= 2147000000) console.log(v)' "$1" 2>/dev/null)" || value=""
    fi
  fi
  printf '%s\n' "${value:-$2}"
}

openclaw_timeout_seconds() {
  local ms
  ms="$(openclaw_timeout_ms "$1" "$(($2 * 1000))")"
  printf '%s\n' "$(((ms + 999) / 1000))"
}

openclaw_host_timeout_bin() {
  if command -v timeout >/dev/null 2>&1; then
    printf '%s\n' timeout
  elif command -v gtimeout >/dev/null 2>&1; then
    printf '%s\n' gtimeout
  else
    return 1
  fi
}

openclaw_host_timeout_cmd() {
  local timeout_value="$1"
  shift
  local timeout_bin
  if ! timeout_bin="$(openclaw_host_timeout_bin)"; then
    "$@"
    return
  fi
  if "$timeout_bin" --kill-after=1s 1s true >/dev/null 2>&1; then
    "$timeout_bin" --kill-after="$(openclaw_timeout_seconds process.host-kill-grace 30)s" "$timeout_value" "$@"
  else
    "$timeout_bin" "$timeout_value" "$@"
  fi
}
