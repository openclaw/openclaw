#!/bin/bash

mac_app_poll_deadline() {
  local value=""
  if [[ -n "${OPENCLAW_TIMEOUTS:-}" ]]; then
    value="$(/usr/bin/perl -MJSON::PP -MTime::HiRes=clock_gettime,CLOCK_MONOTONIC -e 'my $v = eval { decode_json($ENV{OPENCLAW_TIMEOUTS})->{$ARGV[0]} }; print int(1000 * clock_gettime(CLOCK_MONOTONIC)) + $v if defined $v && !ref($v) && encode_json($v) =~ /^[1-9][0-9]*$/ && $v <= 2147000000' "$1" 2>/dev/null)" || value=""
  fi
  printf '%s\n' "${value:-0}"
}

mac_app_poll_remaining_ms() {
  /usr/bin/perl -MTime::HiRes=clock_gettime,CLOCK_MONOTONIC -e 'printf "%d\n", $ARGV[0] - 1000 * clock_gettime(CLOCK_MONOTONIC)' "$1"
}

replace_mac_app_bundle() {
  local staged="$1" target="$2" previous
  previous="$(mktemp -d "${target}.previous.XXXXXX")" || return 1
  if [[ -e "$target" ]]; then
    mv "$target" "$previous/OpenClaw.app" || return 1
  fi
  if ! mv "$staged" "$target"; then
    if [[ -e "$previous/OpenClaw.app" ]]; then
      mv "$previous/OpenClaw.app" "$target" || {
        echo "ERROR: Restore the previous app from $previous/OpenClaw.app" >&2
        return 1
      }
    fi
    rmdir "$previous"
    return 1
  fi
  rm -rf "$previous"
}
