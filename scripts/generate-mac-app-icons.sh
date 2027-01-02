#!/bin/bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
OUTPUT_DIR="$ROOT_DIR/apps/macos/Sources/OpenClaw/Resources/AppIcons"
MODE="${1:---write}"
if [[ "$MODE" != "--write" && "$MODE" != "--check" ]]; then
  echo "Usage: /bin/bash scripts/generate-mac-app-icons.sh [--write|--check]" >&2
  exit 1
fi
WORK_DIR="$(mktemp -d)"
trap 'rm -rf "$WORK_DIR"' EXIT
mkdir -p "$OUTPUT_DIR"

xcrun swift "$ROOT_DIR/scripts/prepare-mac-app-icons.swift" "$ROOT_DIR/apps/macos" "$WORK_DIR"

for style in paper-light paper-dark heritage-light heritage-dark clawmark-light clawmark-dark origami-light origami-dark pincer-light pincer-dark openC-light openC-dark; do
  mkdir "$WORK_DIR/$style/compiled"
  xcrun actool "$WORK_DIR/$style/Icon.icon" \
    --compile "$WORK_DIR/$style/compiled" \
    --output-format human-readable-text --notices --warnings --errors \
    --output-partial-info-plist "$WORK_DIR/$style/compiled/icon.plist" \
    --app-icon Icon --include-all-app-icons --enable-on-demand-resources NO \
    --development-region en --target-device mac --minimum-deployment-target 15.0 --platform macosx
  if [[ "$MODE" == "--check" ]]; then
    if ! cmp -s "$WORK_DIR/$style/compiled/Icon.icns" "$OUTPUT_DIR/$style.icns"; then
      echo "Stale $style icon. Run /bin/bash scripts/generate-mac-app-icons.sh with the current Xcode toolchain." >&2
      exit 1
    fi
  else
    cp "$WORK_DIR/$style/compiled/Icon.icns" "$OUTPUT_DIR/$style.icns"
  fi
done

if [[ "$MODE" == "--check" ]]; then
  cmp "$OUTPUT_DIR/paper-light.icns" "$OUTPUT_DIR/../OpenClaw.icns"
else
  cp "$OUTPUT_DIR/paper-light.icns" "$OUTPUT_DIR/../OpenClaw.icns"
fi
