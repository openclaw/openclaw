#!/usr/bin/env bash
set -euo pipefail

if [[ "${RUNNER_ENVIRONMENT:-}" != self-hosted ]]; then
  echo '::error::Google AI Ultra requires its dedicated self-hosted release runner.' >&2
  exit 1
fi
state="$HOME/.openclaw-release-google-ultra"
if [[ ! -d "$state" || -L "$state" || ! -O "$state" || "$(stat -c %a -- "$state")" != 700 ]]; then
  echo '::error::Google AI Ultra runner is missing its private, same-host OpenClaw state directory (mode 0700).' >&2
  exit 1
fi

umask 077
scratch="$(mktemp -d "${RUNNER_TEMP:?}/google-ultra.XXXXXXXX")"
trap 'rm -rf -- "$scratch"' EXIT
mkdir "$scratch/home" "$scratch/tmp" "$scratch/workspace"
printf '{}\n' > "$scratch/openclaw.json"
probe="$(realpath -- "$(dirname -- "$0")/release-google-ultra.mts")"

# Only fixed status messages from the trusted probe use fd 3. Do not retain runtime output.
if ! env -i PATH="$PATH" LANG=C.UTF-8 HOME="$scratch/home" TMPDIR="$scratch/tmp" \
  OPENCLAW_STATE_DIR="$state" OPENCLAW_CONFIG_PATH="$scratch/openclaw.json" \
  node --import ./scripts/tsx.mjs "$probe" "$scratch/workspace" 3>&1 >/dev/null 2>&1; then
  echo '::error::Google AI Ultra validation did not complete. Check the status above and the runner provisioning instructions.' >&2
  exit 1
fi
