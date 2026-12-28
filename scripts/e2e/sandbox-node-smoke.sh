#!/usr/bin/env bash
set -euo pipefail

root="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
skill="$root/skills/meme-maker"
image="openclaw-sandbox-smoke-base:trixie-slim"
OPENCLAW_SANDBOX_IMAGE="$image" timeout --kill-after=30s 10m "$root/scripts/sandbox-image-build.sh"

timeout --kill-after=30s 2m docker run --rm --network none --read-only \
  --mount "type=bind,source=$skill,target=/skill,readonly" "$image" sh -ec '
    id -un | grep -qx sandbox
    node --version | grep -q "^v24[.]"
    exec /bin/sh -lc "/skill/scripts/meme.mjs list --json"
  ' | jq -e --slurpfile templates "$skill/references/templates.json" \
  '. == $templates[0] and length > 0' >/dev/null
