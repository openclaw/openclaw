#!/usr/bin/env bash
# Run on a disposable Linux VM as a fresh openclaw-e2e user with a systemd user bus.
set -euo pipefail

driver="${1:?expected a published release with the resident updater}"
target="${2:?expected a newer published release}"
installer="$(dirname "$0")/../install-cli.sh"
state="$HOME/.openclaw"
prefix="$HOME/private-cli"
claw="$prefix/bin/openclaw"
unit=openclaw-gateway.service
if [[ $(id -un) != openclaw-e2e || -e "$prefix" || -e "$state" ||
  $(systemctl --user show "$unit" --property=LoadState --value) != not-found ]]; then
  echo 'Expected a fresh disposable openclaw-e2e account with no Gateway.' >&2
  exit 1
fi
export PATH="$prefix/bin:$prefix/tools/node/bin:$PATH"

bash "$installer" --node-only --prefix "$state"
bash "$installer" --npm --prefix "$prefix" --version "$driver"
installed="$("$claw" --version)"
rm "$prefix/tools/node/bin/npm"
bash "$installer" --node-only --prefix "$prefix"
test "$("$claw" --version)" = "$installed"
"$claw" config set gateway.mode local
node="$state/tools/node/bin/node"
"$claw" gateway install --runtime node --runtime-path "$node"
ready() { curl -fsS --retry-connrefused --retry 12 --retry-delay 1 http://127.0.0.1:18789/readyz >/dev/null; }
ready
"$claw" update --yes --tag "$target"

resident_gateway() {
  ready
  "$claw" gateway status --json | jq -e --arg launcher "$state/git-install/openclaw-launcher.mjs" --arg version "$target" '
    .service.loaded and (.service.command.programArguments | index($launcher) != null) and
    .service.layout.packageVersion == $version and .rpc.ok'
}
invocation() { systemctl --user show "$unit" --property=InvocationID --value; }
resident_gateway
before="$(invocation)"
test -n "$before"
bash "$installer" --json --npm --prefix "$state" --version "$target" |
  jq -cse 'map(select(.name == "gateway-service")) | last | select(.status == "skip" and .reason == "unowned")'
test "$(invocation)" = "$before"
bash "$installer" --json --npm --prefix "$prefix" --version "$target" |
  jq -cse 'map(select(.name == "gateway-service")) | last | select(.status == "ok")'
test "$(invocation)" != "$before"
resident_gateway

"$claw" gateway stop --force
bash "$installer" --no-onboard --npm --prefix "$prefix" --version "$target"
test "$(systemctl --user show "$unit" --property=ActiveState --value)" = inactive
systemctl --user is-enabled --quiet "$unit"
