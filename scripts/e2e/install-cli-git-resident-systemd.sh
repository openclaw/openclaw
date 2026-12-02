#!/usr/bin/env bash
# Run as a fresh disposable Linux user with a systemd user bus.
set -euo pipefail

driver="${1:?expected an older Git SHA with the resident updater}"
target="${2:?expected a newer Git SHA}"
second="${3:?expected the next Git SHA}"
installer="$(dirname "$0")/../install-cli.sh"
prefix="$HOME/private-cli"
checkout="$HOME/checkout"
claw="$prefix/bin/openclaw"
unit=openclaw-gateway.service
if [[ $(id -un) != openclaw-e2e || -e "$prefix" || -e "$checkout" || -e "$HOME/.openclaw" ||
  $(systemctl --user show "$unit" --property=LoadState --value) != not-found ]]; then
  echo 'Expected a fresh disposable openclaw-e2e account with no Gateway.' >&2
  exit 1
fi
export PATH="$prefix/bin:$prefix/tools/node/bin:$PATH"
install_git() { bash "$installer" --git --prefix "$prefix" --git-dir "${2:-$checkout}" --version "$1"; }
invocation() { systemctl --user show "$unit" --property=InvocationID --value; }

ready() { curl -fsS --retry-all-errors --retry 24 --retry-delay 2 http://127.0.0.1:18789/readyz >/dev/null; }

install_git "$driver"
"$claw" config set gateway.mode local
"$claw" gateway install
ready
update_to() { "$claw" update --channel dev --sha "$1" --yes --json | jq -e --arg sha "$1" '.status == "succeeded" and .target.sha == $sha'; }
update_to "$target"
selected=$(realpath "$HOME/.openclaw/git-install/openclaw")
"$claw" gateway status --json | jq -e --arg checkout "$checkout/dist/index.js" --arg selected "$selected" '
  (.service.command.programArguments | index($checkout) != null) and .service.layout.packageRootReal == $selected and .rpc.ok'
before=$(invocation)
install_git "$target"
test -n "$before"
ready
test "$(invocation)" != "$before"
"$claw" gateway status --json | jq -e --arg selected "$selected" '.service.loaded and .service.layout.packageRootReal == $selected and .rpc.ok'

update_to "$second"
ready
current=$(realpath "$HOME/.openclaw/git-install/openclaw")
test "$current" != "$selected"
before=$(invocation)
test -n "$before"
install_git "$target" "$selected"
test "$(invocation)" = "$before"
"$claw" gateway status --json | jq -e --arg current "$current" '.service.loaded and .service.layout.packageRootReal == $current and .rpc.ok'
