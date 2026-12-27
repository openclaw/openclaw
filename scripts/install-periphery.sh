#!/usr/bin/env bash

set -euo pipefail

source "$(dirname "${BASH_SOURCE[0]}")/lib/host-timeout.sh"

temp_dir=""
cleanup() {
  local exit_code="$?"
  if [[ -n "$temp_dir" ]]; then
    rm -rf "$temp_dir"
  fi
  if [[ "$exit_code" -ne 0 ]]; then
    printf '[install-periphery] FAILED (exit %s)\n' "$exit_code" >&2
  fi
}
trap cleanup EXIT

if [[ "$#" -ne 1 ]]; then
  echo "usage: $0 <install-directory>" >&2
  exit 2
fi


readonly periphery_version="3.8.0"
readonly periphery_checksum="07d4e286e31dd79164df39097e0b59f533c94badbe18158464a455ea88a166d7"

install_dir="$1"
temp_dir="$(mktemp -d)"
archive="$temp_dir/periphery.zip"
extract_dir="$temp_dir/extract"


curl --fail --location --no-progress-meter --show-error \
  --connect-timeout "$(openclaw_timeout_seconds install.native-tool-connect 10)" --max-time "$(openclaw_timeout_seconds install.native-tool-download 120)" \
  --retry 3 --retry-all-errors --retry-max-time "$(openclaw_timeout_seconds install.native-tool-download-retry 120)" \
  --output "$archive" \
  "https://github.com/peripheryapp/periphery/releases/download/$periphery_version/periphery-$periphery_version.zip" \
  2> >(sed 's/^Warning: /::warning::/' >&2)
if [[ "$(shasum -a 256 "$archive" | awk '{print $1}')" != "$periphery_checksum" ]]; then
  echo "periphery archive checksum mismatch" >&2
  exit 1
fi

mkdir -p "$install_dir" "$extract_dir"
unzip -q "$archive" -d "$extract_dir"


install -m 0755 "$extract_dir/periphery" "$install_dir/periphery"
install -m 0644 "$extract_dir/libIndexStore.dylib" "$install_dir/libIndexStore.dylib"
install -m 0644 "$extract_dir/LICENSE.md" "$install_dir/LICENSE.md"

installed_version="$("$install_dir/periphery" version)"
if [[ "$installed_version" != "$periphery_version" ]]; then
  echo "error: expected Periphery $periphery_version, got $installed_version" >&2
  exit 1
fi
printf 'Periphery %s\n' "$installed_version"
