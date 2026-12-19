#!/usr/bin/env bash
set +x
set -Eeuo pipefail
umask 077
workspace="${GITHUB_WORKSPACE:?}"
scratch="$workspace/.openclaw/tmp/pi-gateway-proof"
output="$workspace/test-results/pi-gateway-compat"
proof_root="$workspace/.proof-harness"
packages="$scratch/acpx-upgrade-packages"
stage=preflight
block_reason=""
mkdir -p "$scratch" "$output" "$packages"
finish() {
  rc=$?
  trap - EXIT
  set +e
  source_check=not-started
  if [ -f "$output/source-before.sha256" ]; then
    sha256sum src/gateway/gateway-acp-bind.live.test.ts extensions/acpx/src/runtime.ts > "$output/source-after.sha256" 2> "$scratch/source-check.stderr.log"
    if [ "$?" = 0 ] && cmp -s "$output/source-before.sha256" "$output/source-after.sha256" && git diff --quiet; then
      source_check=unchanged
    else
      source_check=changed-or-unverified
      rc=1
    fi
  fi
  status=completed
  if [ "$rc" = 2 ] && [ "$stage" = preflight ]; then status=blocked; elif [ "$rc" != 0 ]; then status=failed; fi
  printf '{"status":"%s","stage":"%s","exitCode":%s,"sourceCheck":"%s","preflightBlock":"%s","rawLogsExported":false}\n' "$status" "$stage" "$rc" "$source_check" "$block_reason" > "$output/wrapper-result.json"
  printf 'Pi proof wrapper: status=%s stage=%s exit=%s. Sanitized evidence: test-results/pi-gateway-compat.\n' "$status" "$stage" "$rc"
  exit "$rc"
}
trap finish EXIT
block() {
  block_reason="$1"
  printf 'Pi proof preflight blocked: %s\n' "$1"
  exit 2
}
cd "$workspace"
if [ -n "${PROOF_OUTPUT:-}" ] && [ "$PROOF_OUTPUT" != "$output" ]; then
  block "PROOF_OUTPUT must be the normal test-results/pi-gateway-compat artifact directory."
fi
if [ ! -f "$scratch/live.profile" ]; then
  block "The existing trusted CI hydrator profile is absent; no alternate credential route is attempted."
fi
set -a
source "$scratch/live.profile" > "$scratch/profile-import.stdout.log" 2> "$scratch/profile-import.stderr.log"
set +a
set +x
if [ -n "${PI_ACP_PI_COMMAND:-}" ]; then block "Native Pi launcher overrides are not permitted in this proof."; fi
if [ -n "${PI_LIVE_PROVIDER:-}" ]; then
  export PI_LIVE_SELECTION=explicit-provider
else
  export PI_LIVE_SELECTION=preflight-key-presence
  if [ -n "${ANTHROPIC_API_KEY:-}" ]; then
    export PI_LIVE_PROVIDER=anthropic
  elif [ -n "${OPENAI_API_KEY:-}" ]; then
    export PI_LIVE_PROVIDER=openai
  else
    block "The hydrator supplied no direct Anthropic or OpenAI API key; OAuth/token fallbacks are not used."
  fi
fi
case "$PI_LIVE_PROVIDER" in
  anthropic)
    [ -n "${ANTHROPIC_API_KEY:-}" ] || block "The explicitly selected Anthropic API key is absent."
    case "$ANTHROPIC_API_KEY" in sk-ant-oat*) block "An OAuth token is not substituted for a direct Anthropic API key.";; esac
    export PI_LIVE_MODEL="${PI_LIVE_MODEL:-claude-sonnet-4-6}"
    ;;
  openai)
    [ -n "${OPENAI_API_KEY:-}" ] || block "The explicitly selected OpenAI API key is absent."
    export PI_LIVE_MODEL="${PI_LIVE_MODEL:-gpt-4.1}"
    ;;
  *) block "The selected provider must be anthropic or openai.";;
esac
candidate=97365c331a4bdb0054e8a190742a6a8765e0fb07
[ "$(git rev-parse HEAD)" = "$candidate" ]
[ -f "$proof_root/.github/proof/pi-gateway-upgrade.mjs" ]
export CANDIDATE_SHA="$candidate"
export PROOF_OUTPUT="$output"
export PROOF_HOME="$scratch/native-home"
sha256sum src/gateway/gateway-acp-bind.live.test.ts extensions/acpx/src/runtime.ts > "$output/source-before.sha256"
stage=build
corepack pnpm build > "$scratch/acpx-upgrade-build.log" 2>&1
stage=package-core
node scripts/package-openclaw-for-docker.mjs --allow-unreleased-changelog --skip-build --output-dir "$packages/core" --output-name openclaw-candidate.tgz > "$scratch/acpx-upgrade-pack.log" 2>&1
stage=package-plugin
version=$(node -p 'JSON.parse(require("fs").readFileSync("package.json")).version')
node scripts/prepublish-plugin-registry-artifact.mjs create --repo-root . --artifact-dir "$packages/plugins" --source-sha "$candidate" --candidate-version "$version" --required-packages-json '["@openclaw/acpx"]' > "$scratch/acpx-upgrade-plugin-pack.log" 2>&1
export CANDIDATE_PACKAGE="$packages/core/openclaw-candidate.tgz"
export CANDIDATE_PLUGIN="$packages/plugins/$(node -p 'JSON.parse(require("fs").readFileSync(process.argv[1])).packages.find(p=>p.name==="@openclaw/acpx").tarball' "$packages/plugins/prepublish-plugin-registry.json")"
sha256sum "$CANDIDATE_PACKAGE" "$CANDIDATE_PLUGIN" | sed "s@$packages/@packages/@" > "$output/candidate-packages.sha256"
stage=gateway-observation
node "$proof_root/.github/proof/pi-gateway-upgrade.mjs" > "$scratch/driver.stdout.log" 2> "$scratch/driver.stderr.log"
stage=observation-complete
