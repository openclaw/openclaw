#!/usr/bin/env bash
# Run as a fresh disposable Linux user with a systemd user bus and a packed candidate.
set -euo pipefail
pkg="${1:?expected a packed candidate}"
installer="${2:-$(dirname "$0")/../install-cli.sh}"
claw="$HOME/.openclaw/bin/openclaw"
unit=openclaw-gateway.service
field() { systemctl --user show "$unit" --property="$1" --value; }
if [[ $(id -un) != openclaw-e2e || -e "$HOME/.openclaw" || $(field LoadState) != not-found ]]; then
  echo 'Expected a fresh disposable openclaw-e2e account with no Gateway.' >&2; exit 1
fi
install=(bash "$installer" --no-onboard)
if [[ ${installer##*/} == install.sh ]]; then
  export npm_config_prefix="$HOME/.local" PATH="$HOME/.local/bin:$PATH"
  claw="$HOME/.local/bin/openclaw"
  install=(setsid --wait bash "$installer")
fi
reinstall() { "${install[@]}" --version "${1:-$pkg}" </dev/null; }
reinstall "${3:-$pkg}"
"$claw" config set gateway.mode local
"$claw" gateway install --force --port 28789
"$claw" gateway start
"$claw" gateway stop --force
test "$(field ActiveState)" = inactive
last_start=$(field ExecMainStartTimestampMonotonic)
sed -i 's/^Description=.*/Description=Stale test description/' "$(field FragmentPath)"
systemctl --user daemon-reload
test "$(field Description)" = 'Stale test description'
reinstall
test "$(field ActiveState):$(field MainPID):$(field UnitFileState)" = inactive:0:enabled
test "$(field ExecMainStartTimestampMonotonic)" = "$last_start"
test "$(field Description)" != 'Stale test description'
echo "Stopped: $(field Description); $(field ActiveState), PID $(field MainPID), $(field UnitFileState)."
"$claw" gateway start
before=$(field InvocationID)
reinstall
test -n "$before"
test "$(field InvocationID)" != "$before"
curl -fsS --retry-all-errors --retry 30 --retry-delay 1 http://127.0.0.1:28789/healthz
echo "Running: $(field InvocationID), PID $(field MainPID), healthy on port 28789."
