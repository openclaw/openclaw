#!/usr/bin/env bash
set -euo pipefail

driver="${1:?expected a published starting release}"
resident="${2:?expected a published resident release}"
candidate="$(realpath "${3:?expected a candidate tarball}")"
mode="${4:?expected running or stopped}"
installer="${5:-$(cd "$(dirname "$0")/.." && pwd)/install.sh}"
unit=openclaw-gateway.service
if [[ $(id -un) != openclaw-e2e || -e "$HOME/.openclaw/openclaw.json" ||
  $(systemctl --user show "$unit" --property=LoadState --value) != not-found ]]; then
  echo 'Expected a fresh disposable openclaw-e2e account with no Gateway.' >&2
  exit 1
fi
[[ "$mode" == running || "$mode" == stopped ]]
export npm_config_prefix="$HOME/.local" PATH="$HOME/.local/bin:$PATH"
claw="$HOME/.local/bin/openclaw"
trial="$HOME/.openclaw/git-install/releases/.trial"
expected="$(tar -xOf "$candidate" package/dist/build-info.json | jq -er .buildId)"
field() { systemctl --user show "$unit" --property="$1" --value; }
ready() { curl -fsS --retry-all-errors --retry 60 --retry-delay 1 --max-time 5 http://127.0.0.1:18789/readyz >/dev/null; }
rpc() { "$claw" gateway status --require-rpc --timeout 30000 --json; }

bash "$installer" --version "$driver" --no-onboard --no-prompt
if [[ -n "${HTTPS_PROXY:-}" ]]; then
  "$claw" config set proxy.proxyUrl "$HTTPS_PROXY"
fi
"$claw" onboard --non-interactive --accept-risk --mode local --install-daemon --daemon-runtime node
ready
"$claw" update --tag "$resident" --yes
ready
rpc | jq -e --arg version "$resident" '.rpc.ok and .rpc.server.version == $version'
jq -e '.phase == "committed"' "$trial"
systemctl --user show "$unit" --property=ExecStart --value | grep -F openclaw-launcher.mjs
if [[ "$mode" == stopped ]]; then systemctl --user stop "$unit"; fi
last_start="$(field ExecMainStartTimestampMonotonic)"
setsid --wait bash "$installer" --version "$candidate" --no-onboard --no-prompt </dev/null
if [[ "$mode" == stopped ]]; then
  test "$(field ActiveState):$(field MainPID):$(field UnitFileState)" = inactive:0:enabled
  test "$(field ExecMainStartTimestampMonotonic)" = "$last_start"
  jq -e --arg build "$expected" '.phase == "pending" and .buildId == $build and .attempts == 0' "$trial"
  systemctl --user start "$unit"
fi
ready
rpc | jq -e --arg build "$expected" '.rpc.ok and .rpc.server.buildId == $build'
jq -e --arg build "$expected" '.phase == "committed" and .buildId == $build' "$trial"
"$claw" update repair --yes
"$claw" update --tag "$candidate" --yes
rpc | jq -e --arg build "$expected" '.rpc.ok and .rpc.server.buildId == $build'
printf '%s: installer and next update succeeded; serving %s.\n' "$mode" "$expected"
