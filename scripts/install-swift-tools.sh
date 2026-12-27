#!/bin/bash

set -euo pipefail

source "$(dirname "${BASH_SOURCE[0]}")/lib/host-timeout.sh"

if [[ "$#" -ne 1 ]]; then
  echo "usage: $0 <install-directory>" >&2
  exit 2
fi

install_dir="$1"
temp_dir="$(mktemp -d)"
trap 'rm -rf "$temp_dir"' EXIT

install_archive() {
  local name="$1"
  local url="$2"
  local checksum="$3"
  local archive="$temp_dir/$name.zip"
  local extract_dir="$temp_dir/$name"




  curl --fail --location --no-progress-meter --show-error \
    --connect-timeout "$(openclaw_timeout_seconds install.native-tool-connect 10)" --max-time "$(openclaw_timeout_seconds install.native-tool-download 120)" \
    --retry 3 --retry-all-errors --retry-max-time "$(openclaw_timeout_seconds install.native-tool-download-retry 120)" \
    --output "$archive" "$url" 2> >(sed 's/^Warning: /::warning::/' >&2)
  if [[ "$(shasum -a 256 "$archive" | awk '{print $1}')" != "$checksum" ]]; then
    echo "$name archive checksum mismatch" >&2
    exit 1
  fi

  mkdir -p "$extract_dir"
  unzip -q "$archive" -d "$extract_dir"
  install -m 0755 "$extract_dir/$name" "$install_dir/$name"
}

mkdir -p "$install_dir"

install_archive \
  swiftformat \
  "https://github.com/nicklockwood/SwiftFormat/releases/download/0.63.1/swiftformat.zip" \
  "385ef1a263ba28685157b98c5536b9c9105e124518f28b7ef8a2bee4b167eaeb"
install_archive \
  swiftlint \
  "https://github.com/realm/SwiftLint/releases/download/0.65.1/portable_swiftlint.zip" \
  "c1e429b0599cf1b516f369a2d9ec04eaf0e436f3c12b637df8851fa52ff694d0"

[[ "$($install_dir/swiftformat --version)" == "0.63.1" ]]
[[ "$($install_dir/swiftlint version)" == "0.65.1" ]]
