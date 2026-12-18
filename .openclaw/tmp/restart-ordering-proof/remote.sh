#!/usr/bin/env bash
set -euo pipefail
: "${PROOF_ID:?Use the frozen-ref preparer}"
: "${PROOF_INPUT:?No standalone template execution}"
: "${RESTART_ORDERING_EXECUTION:?Explicit parent execution instruction required}"
test "$RESTART_ORDERING_EXECUTION" = authorized-frozen-pair || exit 39
export PROOF_DEADLINE_MS=$(( $(date +%s) * 1000 + 3300000 ))
bounded() {
  local cap=$1
  shift
  local remaining=$((PROOF_DEADLINE_MS / 1000 - $(date +%s)))
  test "$remaining" -gt 0 || return 124
  test "$remaining" -ge "$cap" || cap=$remaining
  timeout --signal=TERM --kill-after=30s "${cap}s" "$@"
}
root=$PWD
proof="$root/.openclaw/tmp/restart-ordering-proof/remote-$PROOF_ID"
test ! -e "$proof" || exit 39
mkdir -p "$proof/results"
base=$(node -p 'JSON.parse(require("fs").readFileSync(process.env.PROOF_INPUT+"/source-manifest.json")).before')
head=$(node -p 'JSON.parse(require("fs").readFileSync(process.env.PROOF_INPUT+"/source-manifest.json")).after')
cp "$PROOF_INPUT/source-manifest.json" "$proof/results/source-manifest.json"
owned=()
finish() {
  rc=$?
  trap - EXIT
  set +e
  cd "$root" || exit 1
  printf 'REMOTE_EXIT=%s\n' "$rc" > "$proof/results/exit.txt"
  for work in "${owned[@]}"; do
    git -C "$root" worktree remove --force "$work" >> "$proof/results/worktree-cleanup.log" 2>&1
    status=$?
    printf '%s CLEANUP_EXIT=%s\n' "$work" "$status" >> "$proof/results/worktree-cleanup.log"
    test "$status" -eq 0 || rc=1
  done
  disposition=success
  test "$rc" -eq 0 || disposition=failure
  archive="$root/.openclaw/tmp/restart-ordering-proof/$PROOF_ID-$disposition.tgz"
  tar -czf "$archive" -C "$proof" results || rc=1
  printf 'ARTIFACT_ARCHIVE=%s\n' "$archive"
  exit "$rc"
}
trap finish EXIT
export CI=1
node --input-type=module - <<'MANAGER' > "$proof/results/manager-preflight.json"
import assert from "node:assert/strict";
import {execFileSync} from "node:child_process";
assert(process.platform === "linux", "Existing Linux source-bundle execution environment required");
assert(process.env.XDG_RUNTIME_DIR || process.env.DBUS_SESSION_BUS_ADDRESS, "No existing user manager environment; do not enable/install a manager");
const cli = execFileSync("systemctl", ["--user", "--version"], {encoding:"utf8",timeout:10000});
const manager = execFileSync("systemctl", ["--user", "show", "--property=Version"], {encoding:"utf8",timeout:10000});
const cliVersion = Number(/^systemd (\d+)/m.exec(cli)?.[1]);
const managerVersion = Number(/^Version=(\d+)/m.exec(manager)?.[1]);
assert(cliVersion >= 250 && managerVersion >= 250, "Existing systemd 250+ user manager is required");
console.log(JSON.stringify({cliVersion,managerVersion,managerEnvironmentChanged:false,proxyEnvironmentChanged:false,proxyPresent:!!(process.env.HTTPS_PROXY || process.env.HTTP_PROXY),runtimeDurabilityStillRequiresActualReceipt:true}));
MANAGER
node --input-type=module - <<'PRE' > "$proof/results/bundle-prerequisites.txt"
import fs from "node:fs";
import assert from "node:assert/strict";
const m=JSON.parse(fs.readFileSync(process.env.PROOF_INPUT+"/source-manifest.json"));
assert(m.status==="prepared-not-executed");
for(const sha of m.bundle.prerequisites){assert(/^[0-9a-f]{40}$/.test(sha));console.log(sha)}
PRE
while IFS= read -r prerequisite; do
  if ! git cat-file -e "$prerequisite^{commit}" 2>/dev/null; then
    bounded 180 git fetch --filter=blob:none --no-write-fetch-head --no-tags --depth=1 https://github.com/openclaw/openclaw.git "$prerequisite" >> "$proof/results/baseline-fetch.log" 2>&1
  fi
done < "$proof/results/bundle-prerequisites.txt"
git cat-file -e "$base^{commit}"
git bundle verify "$PROOF_INPUT/sources.bundle" > "$proof/results/bundle-verify.log" 2>&1
git fetch --no-write-fetch-head "$PROOF_INPUT/sources.bundle" HEAD >> "$proof/results/bundle-verify.log" 2>&1
git cat-file -e "$head^{commit}"
export PROOF_BASELINE_GATE="$proof/results/baseline-qualified.json"
for stage in before after; do
  sha=$base
  test "$stage" != after || sha=$head
  if test "$stage" = after; then
    test -s "$PROOF_BASELINE_GATE" || { echo "Candidate gated: no qualifying main negative control"; exit 42; }
  fi
  work="$proof/$stage"
  git worktree add --detach "$work" "$sha" >> "$proof/results/worktrees.log" 2>&1
  owned+=("$work")
  cd "$work"
  test "$(git rev-parse HEAD)" = "$sha"
  test -z "$(git status --porcelain --untracked-files=no)"
  mkdir -p .openclaw/tmp/restart-ordering-proof
  cp "$PROOF_INPUT/durable-flow.test.ts" "$PROOF_INPUT/proof.config.ts" "$PROOF_INPUT/durable-worker.cjs" .openclaw/tmp/restart-ordering-proof/
  export PROOF_STAGE="$stage" PROOF_SOURCE="$sha" PROOF_OUTPUT="$proof/results/$stage"
  export OPENCLAW_VITEST_FS_MODULE_CACHE_PATH="$work/.openclaw/tmp/restart-ordering-proof/vitest-cache"
  mkdir -p "$PROOF_OUTPUT"
  node --input-type=module - <<'VERIFY' > "$PROOF_OUTPUT/source-verification.json"
import fs from "node:fs";
import assert from "node:assert/strict";
import {createHash} from "node:crypto";
import {execFileSync} from "node:child_process";
const m=JSON.parse(fs.readFileSync(process.env.PROOF_INPUT+"/source-manifest.json"));
const stage=process.env.PROOF_STAGE;
assert(execFileSync("git",["rev-parse","HEAD^{tree}"],{encoding:"utf8"}).trim()===m[stage+"Tree"]);
for(const [file,refs] of Object.entries(m.files)){
 const expected=refs[stage];
 if(expected) assert(createHash("sha256").update(fs.readFileSync(file)).digest("hex")===expected.sha256,"Source differs: "+file);
 else assert(!fs.existsSync(file),"Unexpected source file: "+file);
}
for(const [file,hash] of Object.entries(m.fixtureHashes))
 assert(createHash("sha256").update(fs.readFileSync(".openclaw/tmp/restart-ordering-proof/"+file)).digest("hex")===hash);
console.log(JSON.stringify({stage,source:process.env.PROOF_SOURCE,tree:m[stage+"Tree"],scenarioSha256:m.scenarioSha256,files:m.files},null,2));
VERIFY
  bounded 600 corepack pnpm install --frozen-lockfile > "$PROOF_OUTPUT/dependencies.log" 2>&1
  test ! -L node_modules || { echo "Borrowed dependency root refused"; exit 39; }
  node -e 'const fs=require("fs");if(!fs.realpathSync("node_modules").startsWith(process.cwd()+"/"))throw new Error("Foreign dependencies")'
  bounded 900 corepack pnpm build:runtime > "$PROOF_OUTPUT/build.log" 2>&1
  bounded 180 corepack pnpm exec playwright install chromium > "$PROOF_OUTPUT/browser-install.log" 2>&1
  node --input-type=module -e 'import {chromium} from "playwright";import fs from "node:fs";const p=chromium.executablePath();if(!fs.existsSync(p))throw new Error("Browser missing");console.log(p)' > "$PROOF_OUTPUT/browser.txt"
  set +e
  bounded 1200 node scripts/run-vitest.mjs run --config .openclaw/tmp/restart-ordering-proof/proof.config.ts --configLoader runner --maxWorkers=1 --reporter=verbose > "$PROOF_OUTPUT/test.log" 2>&1
  rc=$?
  set -e
  printf '%s TEST_EXIT=%s\n' "$stage" "$rc" >> "$proof/results/status.txt"
  git diff --exit-code && git diff --cached --exit-code
  test "$rc" -eq 0 || exit "$rc"
done
