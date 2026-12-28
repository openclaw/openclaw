#!/usr/bin/env bash
set -euo pipefail

root="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
skill="$root/skills/meme-maker"
image="openclaw-sandbox-smoke-base:trixie-slim"
package_dir=$(mktemp -d)
trap 'rm -rf "$package_dir"' EXIT
archive=$(npm pack "$root" --offline --ignore-scripts --pack-destination "$package_dir" --silent)
tar -xzf "$package_dir/$archive" -C "$package_dir"
OPENCLAW_SANDBOX_IMAGE="$image" timeout --kill-after=30s 10m \
  "$package_dir/package/scripts/sandbox-image-build.sh"

timeout --kill-after=30s 2m docker run --rm --network none --read-only \
  --mount "type=bind,source=$root/scripts/e2e/sandbox-codex-http-smoke.mjs,target=/smoke.mjs,readonly" \
  "$image" /usr/lib/openclaw-sandbox/bin/node /smoke.mjs /usr/lib/openclaw-sandbox/codex-http-v1

timeout --kill-after=30s 2m docker run --rm --network none --read-only \
  --mount "type=bind,source=$skill,target=/skill,readonly" "$image" sh -ec '
    id -un | grep -qx sandbox
    node --version | grep -q "^v24[.]"
    exec /bin/sh -lc "/skill/scripts/meme.mjs list --json"
  ' | jq -e --slurpfile templates "$skill/references/templates.json" \
  '. == $templates[0] and length > 0' >/dev/null
