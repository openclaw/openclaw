#!/usr/bin/env bash
set -euo pipefail

source_dir=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)
for program in c++ pkg-config; do
  command -v "$program" >/dev/null || {
    echo "Missing $program. Install Arch's base-devel and qt6-base packages." >&2
    exit 1
  }
done
pkg-config --exists Qt6Core Qt6DBus || {
  echo "Missing Qt 6 Core or D-Bus development files. Install qt6-base." >&2
  exit 1
}

flags=$(pkg-config --cflags --libs Qt6Core Qt6DBus)
read -r -a qt_flags <<< "$flags"
c++ -std=c++17 -O2 -fPIC -Wall -Wextra "$source_dir/bridge.cpp" "${qt_flags[@]}" -o "$1"
