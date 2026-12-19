#!/usr/bin/env bash
set -Eeuo pipefail
umask 077
failed() {
  rc=$?
  trap - EXIT
  if [ "$rc" != 0 ]; then
    for log in "$RUNNER_TEMP/acpx-upgrade-build.log" "$RUNNER_TEMP/acpx-upgrade-pack.log" "$RUNNER_TEMP/acpx-upgrade-plugin-pack.log"; do
      if [ -f "$log" ]; then printf '\nBuild/package diagnostic: %s\n' "$(basename "$log")"; tail -35 "$log"; fi
    done
  fi
  exit "$rc"
}
trap failed EXIT
candidate=6603f8ebec224020090b1b6fd306af8150642c96
[ "$(git rev-parse HEAD)" = "$candidate" ]
proof_root="${GITHUB_WORKSPACE:?}/.proof-harness"
output="$GITHUB_WORKSPACE/test-results/acpx-release-upgrade"
packages="$RUNNER_TEMP/acpx-upgrade-packages"
mkdir -p "$output" "$packages"
sha256sum src/gateway/gateway-acp-bind.live.test.ts extensions/acpx/src/runtime.ts > "$output/source-before.sha256"
corepack pnpm build > "$RUNNER_TEMP/acpx-upgrade-build.log" 2>&1
node scripts/package-openclaw-for-docker.mjs --allow-unreleased-changelog --skip-build --output-dir "$packages/core" --output-name openclaw-candidate.tgz > "$RUNNER_TEMP/acpx-upgrade-pack.log" 2>&1
version=$(node -p 'JSON.parse(require("fs").readFileSync("package.json")).version')
node scripts/prepublish-plugin-registry-artifact.mjs create --repo-root . --artifact-dir "$packages/plugins" --source-sha "$candidate" --candidate-version "$version" --required-packages-json '["@openclaw/acpx"]' > "$RUNNER_TEMP/acpx-upgrade-plugin-pack.log" 2>&1
export CANDIDATE_SHA="$candidate"
export CANDIDATE_PACKAGE="$packages/core/openclaw-candidate.tgz"
export CANDIDATE_PLUGIN="$packages/plugins/$(node -p 'JSON.parse(require("fs").readFileSync(process.argv[1])).packages.find(p=>p.name==="@openclaw/acpx").tarball' "$packages/plugins/prepublish-plugin-registry.json")"
export PROOF_OUTPUT="$output"
export PROOF_HOME="$RUNNER_TEMP/acpx-upgrade-home"
sha256sum "$CANDIDATE_PACKAGE" "$CANDIDATE_PLUGIN" | sed "s@$packages/@packages/@" > "$output/candidate-packages.sha256"
set -a
source "$RUNNER_TEMP/acpx-upgrade-live.profile"
set +a
node "$proof_root/.github/proof/acpx-release-upgrade.mjs"
sha256sum src/gateway/gateway-acp-bind.live.test.ts extensions/acpx/src/runtime.ts > "$output/source-after.sha256"
cmp "$output/source-before.sha256" "$output/source-after.sha256"
git diff --exit-code
