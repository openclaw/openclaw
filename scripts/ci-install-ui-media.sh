#!/usr/bin/env bash
set -euo pipefail

if ! command -v ffmpeg >/dev/null || ! command -v ffprobe >/dev/null; then
  apt_source=/etc/apt/sources.list.d/ubuntu.sources
  apt_source_parts="$RUNNER_TEMP/openclaw-ui-media-apt-sourceparts-disabled"
  if [[ ! -s "$apt_source" || -e "$apt_source_parts" || -L "$apt_source_parts" ]]; then
    echo "::error::Media setup requires the Ubuntu source file and an absent private APT source-parts path." >&2
    exit 1
  fi
  apt_options=(
    -o "Dir::Etc::sourcelist=$apt_source"
    -o "Dir::Etc::sourceparts=$apt_source_parts"
  )
  sudo apt-get "${apt_options[@]}" update --no-list-cleanup --error-on=any
  sudo apt-get "${apt_options[@]}" install -y --no-install-recommends ffmpeg
fi
command -v ffmpeg
command -v ffprobe
