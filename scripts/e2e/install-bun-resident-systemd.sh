#!/usr/bin/env bash
set -euo pipefail

driver="${1:?expected a published release with the resident updater}"
resident="${2:?expected a newer published release}"
candidate="${3:?expected an absolute candidate tarball path}"
bun="${4:?expected its pinned Bun executable}"
installer="$(cd "$(dirname "$0")/.." && pwd)/install.sh"
state="$HOME/.openclaw"
prefix="$HOME/.npm"
claw="$prefix/bin/openclaw"
unit=openclaw-gateway.service
if [[ $(id -un) != openclaw-e2e || -e "$prefix" || -e "$state" ||
  $(systemctl --user show "$unit" --property=LoadState --value) != not-found ]]; then
  echo 'Expected a fresh disposable openclaw-e2e account with no Gateway.' >&2
  exit 1
fi
cd "$HOME"
bash "$(dirname "$installer")/install-cli.sh" --node-only --prefix "$state"
export PATH="$state/tools/node/bin:$prefix/bin:$PATH"
export npm_config_prefix="$prefix"
npm install -g --no-audit --no-fund "openclaw@$driver"
"$claw" config set gateway.mode local
"$claw" gateway install --runtime node --runtime-path "$(command -v node)"
ready() { curl -fsS --retry-all-errors --retry 24 --retry-delay 2 http://127.0.0.1:18789/readyz >/dev/null; }
ready
"$claw" update --yes --tag "$resident"
ready
trial="$state/git-install/releases/.trial"
before="$(jq -er .runId "$trial")"
expected="$(tar -xOf "$candidate" package/dist/build-info.json | jq -er .buildId)"
reinstall() { bash "$installer" --runtime bun --bun-path "$bun" --version "$candidate" --no-onboard --no-prompt; }

reinstall
ready
status="$(mktemp)"
trap 'rm -f "$status"' EXIT
for attempt in {1..60}; do
  if "$claw" gateway status --deep --require-rpc --json >"$status"; then break; fi
  sleep 1
done
jq -e --arg build "$expected" --arg bun "$bun" '
  .rpc.ok and .rpc.server.buildId == $build and .service.loaded and
  .service.targetRole == "target" and .service.command.programArguments[0] == $bun' "$status"
test "$(readlink -f "/proc/$(jq -er .service.runtime.pid "$status")/exe")" = "$(readlink -f "$bun")"
jq -e --arg build "$expected" --arg before "$before" '
  .phase == "committed" and .buildId == $build and .runId != $before' "$trial"
committed="$(jq -er .runId "$trial")"
systemctl --user stop "$unit"
reinstall
test "$(systemctl --user show "$unit" --property=ActiveState --value)" = inactive
test "$(jq -er .runId "$trial")" = "$committed"
