#!/usr/bin/env bash
# Run the published updater against a packed candidate in a disposable home.
set -euo pipefail
umask 077
candidate=$(realpath "${1:?usage: truncated-audit-upgrade.sh <candidate.tgz>}")
source "$(cd "$(dirname "$0")" && pwd)/lib/prepublish-plugin-registry.sh"
home=$(mktemp -d "$HOME/.openclaw-audit-upgrade.XXXXXXXX")
registry_pid=""
cleanup() {
  if [[ -n "$registry_pid" ]]; then
    kill "$registry_pid" 2>/dev/null || true
    wait "$registry_pid" 2>/dev/null || true
  fi
  rm -rf -- "$home"
}
trap cleanup EXIT
cd "$home"
state="$home/state"
prefix="$home/npm"
run=(env -i "PATH=$prefix/bin:$PATH" "HOME=$home" "TMPDIR=$home" "npm_config_prefix=$prefix"
  "OPENCLAW_STATE_DIR=$state" "OPENCLAW_CONFIG_PATH=$state/openclaw.json" CI=true)
"${run[@]}" npm install -g --no-audit --no-fund openclaw@2026.11.10
"${run[@]}" openclaw --version | grep -F '2026.11.10'
mkdir -p "$state/audit"
printf '%s
' '{"gateway":{"mode":"local"},"plugins":{"enabled":false}}' > "$state/openclaw.json"
source_file="$state/audit/crestodian.jsonl"
printf '%s
' '{"timestamp":"2026-11-10T00:00:00.000Z","operation":"gateway.restart","summary":"Synthetic restart"}' > "$source_file"
"${run[@]}" openclaw doctor --fix --non-interactive
companion="$source_file.migrated"
raw="$companion.raw"
test -s "$raw"
test -s "$companion"
test "$(tr -d '[:space:]' < "$raw" | wc -c)" -eq 0
truncate -s -1 "$companion"
touch -m -d @1 "$raw" # Rediscover the unchanged raw archive, as after a restore.
sha256sum "$raw" "$companion" > archives.sha256
printf '%s
' '{"version":1,"defaults":{"security":"allowlist"},"agents":{}}' > "$state/exec-approvals.json"

tar -xOf "$candidate" package/dist/build-info.json > expected-build.json
target=$(node -p 'require("./expected-build.json").version')
OPENCLAW_NPM_REGISTRY_DIST_TAGS="latest=$target" openclaw_prepublish_plugin_registry_start \
  "" "" "$target" "" "$home/registry" registry_pid openclaw "$target" "$candidate"
"${run[@]}" "NPM_CONFIG_REGISTRY=$NPM_CONFIG_REGISTRY" OPENCLAW_UPDATE_PACKAGE_SPEC=openclaw \
  openclaw update --yes --no-restart --tag "$target"
cmp expected-build.json "$prefix/lib/node_modules/openclaw/dist/build-info.json"
sha256sum -c archives.sha256
test ! -e "$state/exec-approvals.json"
