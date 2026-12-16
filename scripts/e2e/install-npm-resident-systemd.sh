#!/usr/bin/env bash
set -euo pipefail

driver="${1:?expected a published starting release}"
resident="${2:?expected a published resident release}"
candidate="$(realpath "${3:?expected a candidate tarball}")"
mode="${4:?expected running, stopped, pending or failed}"
installer="${5:-$(cd "$(dirname "$0")/.." && pwd)/install.sh}"
unit=openclaw-gateway.service
if [[ $(id -un) != openclaw-e2e || -e "$HOME/.openclaw/openclaw.json" ||
  $(systemctl --user show "$unit" --property=LoadState --value) != not-found ]]; then
  echo 'Expected a fresh disposable openclaw-e2e account with no Gateway.' >&2
  exit 1
fi
[[ "$mode" == running || "$mode" == stopped || "$mode" == pending || "$mode" == failed ]]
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
if [[ "$mode" == pending ]]; then
  "$claw" update --tag "${6:?expected a different pending package}" --no-restart --yes
  pending_before="$(sha256sum "$trial")"
fi
if [[ "$mode" == failed ]]; then
  systemctl --user stop "$unit"
  definition="$(field FragmentPath)"
  sed -i -e "s|^ExecStart=[^ ]* |ExecStart=$HOME/missing-node |" \
    -e 's/^Restart=.*/Restart=no/' -e '/^Type=/d' -e '/^\[Service\]$/a Type=exec' "$definition"
  systemctl --user daemon-reload
  systemctl --user start "$unit" || true
  test "$(field ActiveState)" = failed
fi
last_start="$(field ExecMainStartTimestampMonotonic)"
installer_status=0
started_at="$(date +%s.%6N)"
setsid --wait bash "$installer" --version "$candidate" --no-onboard --no-prompt </dev/null || installer_status=$?
finished_at="$(date +%s.%6N)"
activations="$(journalctl --no-pager -o json --since="@$started_at" --until="@$finished_at" \
  _UID="$(id -u)" USER_UNIT="$unit" + _UID="$(id -u)" _SYSTEMD_USER_UNIT="$unit" | \
  jq -s '[.[] | select(._COMM == "systemd" and .MESSAGE_ID == "39f53479d3a045ac8e11786248231fbf")] | length')"
if [[ "$mode" == pending ]]; then
  test "$installer_status" = 1
  test "$activations" = 0
  test "$(sha256sum "$trial")" = "$pending_before"
  test "$(field ExecMainStartTimestampMonotonic)" = "$last_start"
  rpc | jq -e --arg version "$resident" '.rpc.ok and .rpc.server.version == $version'
  echo 'The unrelated pending release and running Gateway were preserved.'
  exit 0
fi
test "$installer_status" = 0
if [[ "$mode" == stopped ]]; then
  test "$activations" = 0
  test "$(field ActiveState):$(field MainPID):$(field UnitFileState)" = inactive:0:enabled
  test "$(field ExecMainStartTimestampMonotonic)" = "$last_start"
  jq -e --arg build "$expected" '.phase == "pending" and .buildId == $build and .attempts == 0' "$trial"
  systemctl --user start "$unit"
else
  test "$activations" = 1
fi
ready
rpc | jq -e --arg build "$expected" '.rpc.ok and .rpc.server.buildId == $build'
jq -e --arg build "$expected" '.phase == "committed" and .buildId == $build' "$trial"
"$claw" update repair --yes
"$claw" update --tag "$candidate" --yes
rpc | jq -e --arg build "$expected" '.rpc.ok and .rpc.server.buildId == $build'
printf '%s: installer and next update succeeded; serving %s.\n' "$mode" "$expected"
