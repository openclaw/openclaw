#!/usr/bin/env bash
set -euo pipefail

source_dir=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)
for program in qmake6 make c++; do
  command -v "$program" >/dev/null || {
    echo "Missing $program. Install Arch's base-devel and qt6-base packages." >&2
    exit 1
  }
done

output=$(realpath -m -- "$1")
build=$(mktemp -d -- "$(dirname -- "$output")/.qt-build.XXXXXXXX")
trap 'rm -r -- "$build"' EXIT
cd -- "$build"
qmake6 "$source_dir/openclaw-panel.pro"
make
install -m 755 -- openclaw-panel "$output"
