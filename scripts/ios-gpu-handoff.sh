#!/bin/bash
set -euo pipefail
umask 077
root=$(cd "$(dirname "$0")/.." && pwd -P)
cd "$root"
case "${1:-}" in
  --help|-h) echo 'Usage: bash scripts/ios-gpu-handoff.sh [--check]. Start from a disposable checkout; see GPU-TRACE.md.'; exit 0 ;;
  ''|--check|--worker) ;;
  *) echo 'Unknown argument; see --help.' >&2; exit 2 ;;
esac
lock="$root/.openclaw/tmp/gpu-trace-active"
if [[ "${1:-}" == --worker ]]; then
  : "${2:?worker needs the output directory}"
  trap 'rc=$?; python3 scripts/ios-gpu-window.py "$2" > "$2/window.txt" 2>/dev/null || :; rmdir "$lock" || :; printf "GPU_TRACE_DONE exit=%s\n" "$rc"' EXIT
fi
fail() { printf 'Preflight: %s\n' "$*" >&2; exit 1; }
[[ $(uname -s) == Darwin && $(uname -m) == arm64 ]] || fail 'Use an Apple Silicon Mac, not Rosetta.'
ruby_version=4.0.7
if [[ $(ruby -e 'print RUBY_VERSION' 2>/dev/null || :) != "$ruby_version" ]] && command -v mise >/dev/null; then
  if ruby_dir=$(mise where "ruby@$ruby_version" 2>/dev/null); then
    export PATH="$ruby_dir/bin:$PATH"
  fi
fi
[[ $(ruby -e 'print RUBY_VERSION' 2>/dev/null || :) == "$ruby_version" ]] || fail 'Install Ruby with mise install ruby@4.0.7, or select Ruby 4.0.7 on PATH.'
for tool in python3 xcodebuild xcrun pnpm node rustup cargo zstd; do command -v "$tool" >/dev/null || fail "Missing $tool (see GPU-TRACE.md)"; done
python3 -c 'import sys; assert sys.version_info >= (3,9)' || fail 'Python 3.9+ required'
bundle _4.0.23_ --version >/dev/null 2>&1 || fail 'Install Bundler in the selected Ruby: gem install bundler -v 4.0.23 (with mise: mise exec ruby@4.0.7 -- gem install bundler -v 4.0.23).'
[[ $(pnpm --version) == 12.15.0 ]] || fail 'Use pnpm 12.15.0.'
xv=$(xcodebuild -version)
xcode_line=${xv%%$'\n'*}
[[ "$xcode_line" =~ ^Xcode[[:space:]]27[.][12]([.][0-9]+)?$ ]] || fail "Expected Xcode 27.1 or 27.2; selected: $xcode_line. See GPU-TRACE.md."
printf 'Trace toolchain: %s; iOS 27.2 simulator; Ruby %s (%s)\n' "$xcode_line" "$ruby_version" "$(command -v ruby)"
xcrun --find xctrace >/dev/null
xcrun --sdk watchsimulator --show-sdk-version >/dev/null || fail 'Install the watchOS SDK as well.'
xcrun simctl list runtimes -j | python3 -c 'import json,sys; assert any(r["identifier"]=="com.apple.CoreSimulator.SimRuntime.iOS-27-2" and r["isAvailable"] for r in json.load(sys.stdin)["runtimes"])' || fail 'Install the iOS 27.2 simulator runtime.'
xcrun simctl list devicetypes -j | python3 -c 'import json,sys; assert any(d["identifier"]=="com.apple.CoreSimulator.SimDeviceType.iPhone-18-Pro-Max" for d in json.load(sys.stdin)["devicetypes"])' || fail 'The iPhone 18 Pro Max device type is missing.'
xcrun simctl list devices booted -j | python3 -c 'import sys,json; assert not any(json.load(sys.stdin)["devices"].values())' || fail 'Other simulators are booted; shut them down yourself when safe.'
xcrun xctrace list templates 2>&1 | grep -F 'System Trace' >/dev/null || fail 'The Instruments System Trace template is unavailable.'
[[ "${1:-}" != --check ]] || { echo 'Preflight passed. Live profiler permissions are checked during the first capture.'; exit 0; }
if [[ "${1:-}" != --worker ]]; then
  dest="$HOME/Library/Logs/OpenClawGPUTrace"; mkdir -p "$dest"
  run=$(mktemp -d "$dest/run-XXXXXXXX")
  mkdir -p "$(dirname "$lock")"; mkdir "$lock" || fail 'Another trace owns this checkout; use a separate worktree.'
  nohup caffeinate -i /bin/bash "$root/scripts/ios-gpu-handoff.sh" --worker "$run" >"$run/run.log" 2>&1 </dev/null &
  printf 'Run: %s
Log: %s/run.log
One short look: tail -n 8 "%s/run.log"
' "$run" "$run" "$run"
  exit 0
fi
out=$2
export OPENCLAW_GPU_TRACE_DIR="$out" TEST_RUNNER_OPENCLAW_GPU_TRACE_CACHE="$out/snapshot-cache"
export OPENCLAW_SNAPSHOT_DIAGNOSTICS=1 OPENCLAW_SNAPSHOT_STARTUP_PROBE=0 FASTLANE_SKIP_UPDATE_CHECK=1
export BUNDLE_GEMFILE="$root/apps/ios/Gemfile" BUNDLE_PATH="$root/.openclaw/tmp/gpu-trace-tools/gems"
tools="$root/.openclaw/tmp/gpu-trace-tools/bin"; mkdir -p "$tools"; export PATH="$tools:$PATH"
printf '%s\n' "$xv"; git rev-parse HEAD; sysctl -n hw.memsize
bash scripts/install-xcodegen.sh "$tools"
bash scripts/install-swift-tools.sh "$tools"
rustup toolchain install nightly-2026-10-02 --profile minimal --component rust-src
bundle _4.0.23_ check || bundle _4.0.23_ install
pnpm install --frozen-lockfile --filter '@openclaw/mermaid-renderer...' --config.ignore-scripts=false --config.enable-pre-post-scripts=true
/bin/bash scripts/ios-screenshots.sh
