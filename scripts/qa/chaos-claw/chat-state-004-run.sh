#!/usr/bin/env bash
set -euo pipefail
umask 077
if [[ "${1:-}" == scope ]]; then
  p=163e4176d06bb473b4953ace6e27fbcabf22899f
b=scripts/qa/chaos-claw/chat-state-004
f=(.github/workflows/qa-profile-evidence.yml "$b"{-run.sh,-verify.py,.test.ts.txt})
git diff --name-only --no-renames "$p" HEAD | cmp - <(printf '%s\n' "${f[@]:0:3}" | LC_ALL=C sort)
for i in "${f[@]}";do [[ -f "$i" && ! -L "$i" && $(git ls-tree HEAD -- "$i"|cut -d' ' -f1) == 100644 ]];done
printf '%s  %s\n' e685ee3b473bb18789e6a6525862d2d6433fec8652ec88dd2edc90d9c32244c5 "${f[2]}" cb664c8e4d769616d98a23621f01de78be939978581693ae0cb473e46a6ae001 "${f[3]}" | sha256sum -c --strict --status
  exit 0
fi
export LC_ALL=C
source_sha=5a1d086c787a3477b745db93dfd378306649767e
tree=2f8d83a6b43a120796f3685826cd4092f43d66fc
node_image=docker.io/library/node@sha256:a9ccfa0a937cdfbe4d6ffe4ed62802b88bdb2fcaf3d4ab7ac300e6d3f006c70d
pw_image=mcr.microsoft.com/playwright@sha256:34fd38488e4367bb217f88795119f8f07eb2822ee8684d7f24d3430945319bbe
stock="$GITHUB_WORKSPACE/source"
assets="$GITHUB_WORKSPACE/harness/scripts/qa/chaos-claw"
self="$assets/chat-state-004-run.sh"
root="$RUNNER_TEMP/chat-state-004"
[[ "$GITHUB_RUN_ATTEMPT" == 1 && "$DEADLINE" =~ ^[0-9]{10}$ && "$(id -u)" != 0 && "$(id -g)" != 0 ]]
pod=(env -i PATH=/usr/bin:/bin HOME="$HOME" LANG=C.UTF-8)
if [[ -n "${XDG_RUNTIME_DIR:-}" ]]; then pod+=(XDG_RUNTIME_DIR="$XDG_RUNTIME_DIR"); fi
pod+=(/usr/bin/podman --remote=false)
flags=(--rm --pull=never --userns=keep-id --user="$(id -u):$(id -g)" --cap-drop=all
  --security-opt=no-new-privileges --init --shm-size=512m --pid=private --ipc=private --uts=private --cgroupns=private
  --http-proxy=false --no-hosts --read-only --read-only-tmpfs=false --image-volume=ignore
  --unsetenv-all --log-driver=none --stop-timeout=2 --pids-limit=512 --cpus=2 --memory=6g --memory-swap=6g
  "--tmpfs=/tmp:rw,nosuid,nodev,size=4g,mode=1777" "--tmpfs=/run:rw,nosuid,nodev,noexec,size=16m"
  --env=PATH=/tool:/usr/local/bin:/usr/bin:/bin --env=HOME=/tmp/home --env=TMPDIR=/tmp --env=CI=true
  --env=LANG=C.UTF-8 --env=RUNNER_TEMP=/tmp --env=PNPM_CONFIG_FROZEN_LOCKFILE=true --workdir=/workspace --entrypoint=/bin/sh)

# One host monotonic clock for both pulls, and a second shared deadline for every prep step.
now() { python3 -I -S -B -c 'import time; print(time.monotonic_ns() // 1000000)'; }
mark() { printf '%s %s %s\n' "$1" "$(now)" "$(date +%s%3N)" >> "$root/times"; }
remaining() {
  local ms global s
  ms=$(( STOP_MS - $(now) ))
  global=$(( DEADLINE - $(date +%s) - 90 ))
  s=$(( ms / 1000 - 2 ))
  (( s <= global )) || s=$global
  (( s > 0 )) || return 1
  printf '%s' "$s"
}
hold() { printf 'chat-state-004: HOLD (%s)\n' "$1" >&3; }
# Scripts, package manager, build and browser logs never become workflow output or artifacts.
if [[ $# == 0 ]]; then
  exec 3>&2 >/dev/null 2>&1
  failure=preflight
  trap 'rc=$?; if (( rc != 0 )); then hold "$failure"; fi' EXIT
  mkdir -m 700 "$root" "$root/app" "$root/tool" "$root/out"
  cd "$RUNNER_TEMP"
  STOP_MS=$(( $(now) + 35000 ))
  failure=hosted-linux-x64
  [[ "${HOSTED_KIND:-}" == github-hosted && "$RUNNER_OS" == Linux && "$RUNNER_ARCH" == X64 ]]
  [[ "$(uname -s)" == Linux && "$(uname -m)" == x86_64 ]]
  failure=ubuntu-release
  release=$(python3 -I -S -B -c 'import platform; r=platform.freedesktop_os_release(); print(r["ID"], r["VERSION_ID"])')
  [[ "$release" == "ubuntu 26.04" ]]
  failure=podman-client-version
  version=$(timeout -k 2 "$(remaining)" "${pod[@]}" --version 3>&-)
  [[ "$version" == "podman version 5.7.0" ]]
  failure=podman-pull-retry-option
  pull_help=$(timeout -k 2 "$(remaining)" "${pod[@]}" pull --help 3>&-)
  grep -Eq '^[[:space:]]*--retry([[:space:]=]|$)' <<< "$pull_help"
  printf '%s\n' "$HOSTED_KIND" "$RUNNER_OS" "$RUNNER_ARCH" "$release" "$version" '--retry' > "$root/host"
  failure=rootless-preflight
  timeout -k 2 "$(remaining)" "${pod[@]}" info --format json 3>&- |
  python3 -I -S -B -c '
import json, sys

def invalid(*_):
    raise ValueError

def unique(pairs):
    obj = dict(pairs)
    if len(obj) != len(pairs):
        invalid()
    return obj

raw = sys.stdin.buffer.read(1048577)
if len(raw) > 1048576:
    invalid()
host = json.loads(raw.decode("utf-8"), object_pairs_hook=unique, parse_constant=invalid)["host"]
s = host["security"]
sys.exit(not (s["rootless"] is True and s["seccompEnabled"] is True and
              s["selinuxEnabled"] is False and host["cgroupVersion"] == "v2"))
' 3>&-
  printf '%s\n' '{"auths":{}}' > "$root/anonymous.json"
  for phase in pull prep trial; do
    failure="$phase deadline or nonzero exit"
    cap=180
    case "$phase" in prep) cap=840 ;; trial) cap=600 ;; esac
    start=$(now)
    printf '%sStart %s %s\n' "$phase" "$start" "$(date +%s%3N)" >> "$root/times"
    export STOP_MS=$(( start + cap * 1000 ))
    stage_rc=0
    timeout -k 2 "$(remaining)" bash "$self" "$phase" || stage_rc=$?
    (( $(now) <= STOP_MS ))
    if [[ "$phase" == trial && ( "$stage_rc" == 0 || "$stage_rc" == 20 || "$stage_rc" == 21 ) && -s "$root/receipt.json" ]]; then
      printf 'receipt_ready=true\n' >> "$GITHUB_OUTPUT"
    fi
    (( stage_rc == 0 )) || exit "$stage_rc"
  done
  exit 0
fi
[[ $# == 1 && "$STOP_MS" =~ ^[0-9]+$ ]]
failure=setup
trap 'rc=$?; if (( rc != 0 )); then hold "$failure"; fi' EXIT
if [[ "$1" == pull ]]; then
  for kind in node pw; do
    ref=$node_image; [[ "$kind" == node ]] || ref=$pw_image
    failure="$kind image pull"
    value=$(timeout -k 2 "$(remaining)" "${pod[@]}" pull --retry=0 --quiet \
      --authfile="$root/anonymous.json" --platform=linux/amd64 "$ref" 3>&-)
    failure="$kind image ID validation"
    value=${value#sha256:}; [[ "$value" =~ ^[a-f0-9]{64}$ ]]
    if [[ "$kind" == pw ]]; then
      failure="pw image config identity"
      [[ "$value" == 4a2f204daed3246485dcb89b1acf670414e59dbd51aa4e8a49471e9eebcf15bd ]]
    fi
    failure="$kind image platform inspection"
    platform=$("${pod[@]}" image inspect --format '{{.Os}}/{{.Architecture}}' "$value" 3>&-)
    [[ "$platform" == linux/amd64 ]]
    printf '%s %s %s\n' "$ref" "$value" "$platform" > "$root/$kind.image"
    mark "${kind}Pulled"
  done
  exit 0
fi
if [[ "$1" == trial ]]; then
  failure=trial-preflight
  read -r _ pw_id _ < "$root/pw.image"
  [[ -s "$root/build-receipt.json" ]]
  suite=ui/src/e2e/chat-state-004.e2e.test.ts
  config=test/vitest/vitest.ui-e2e.config.ts
  cd "$root/app"
  [[ ! -e "$suite" && ! -L "$suite" ]]
  mkdir -m 700 "$root/trial"
  printf '%s  %s\n' cb664c8e4d769616d98a23621f01de78be939978581693ae0cb473e46a6ae001 "$assets/chat-state-004.test.ts.txt" | sha256sum -c --status
  install -m 0444 "$assets/chat-state-004.test.ts.txt" "$suite"
  cmp -s "$assets/chat-state-004.test.ts.txt" "$suite"
  failure=trial-inconclusive
  seconds=$(remaining)
  status=0
  timeout -k 2 "$seconds" "${pod[@]}" run "${flags[@]}" --timeout="$seconds" --network=none \
    --mount="type=bind,src=$root/app,dst=/workspace,rw" --mount="type=bind,src=$root/metadata/.git,dst=/workspace/.git,ro" \
    --mount="type=bind,src=$root/tool,dst=/tool,ro" --mount="type=bind,src=$root/trial,dst=/trial,rw" \
    --env=COREPACK_ENABLE_NETWORK=0 --env=npm_config_offline=true --env=PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1 \
    --env=PLAYWRIGHT_BROWSERS_PATH=/ms-playwright --env=GIT_OPTIONAL_LOCKS=0 --env=GIT_CONFIG_NOSYSTEM=1 \
    --env=CASE_HEAD="$GITHUB_SHA" --env=CASE_PRODUCT="$source_sha" --env=CASE_TREE="$tree" \
    --env=CASE_RUN="$GITHUB_RUN_ID" --env=CASE_ATTEMPT="$GITHUB_RUN_ATTEMPT" \
    --env=GIT_CONFIG_GLOBAL=/dev/null --env=OPENCLAW_VITEST_RUNTIME=node --interactive "$pw_id" -eu -s 3>&- <<'TRIAL' || status=$?
    mkdir -m 700 "$HOME"
    test "$(ls /sys/class/net)" = lo
    test "$(id -u)" != 0
    grep -Eq "^NoNewPrivs:[[:space:]]+1$" /proc/self/status
    grep -Eq "^CapEff:[[:space:]]+0+$" /proc/self/status
    test "$(node -v)" = v24.24.0
    test "$(pnpm --version)" = 12.15.0
    export PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH="$(node -p 'require("playwright").chromium.executablePath()')"
    test -x "$PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH"
    exec node scripts/run-vitest.mjs run --config test/vitest/vitest.ui-e2e.config.ts --configLoader runner \
      --project ui-e2e-bundled ui/src/e2e/chat-state-004.e2e.test.ts \
      --maxWorkers=1 --no-file-parallelism --retry=0 --passWithNoTests=false \
      --reporter=json --outputFile.json=/trial/vitest.json
TRIAL
  python3 -I -S -B "$assets/chat-state-004-verify.py" "$status" 3>&-
  exit 0
fi
[[ "$1" == prep ]]
read -r _ node_id _ < "$root/node.image"
read -r _ pw_id _ < "$root/pw.image"
failure=source
[[ "$(git -C "$stock" rev-parse HEAD)" == "$source_sha" && "$(git -C "$stock" rev-parse 'HEAD^{tree}')" == "$tree" ]]
git -C "$stock" archive "$source_sha" | tar -x -C "$root/app"
cd "$root/app"
# Bind the original stock source independently of its obsolete browser image.
printf '%s  scripts/lib/vitest-isolated.mts\n' 917dc9858d067b40aed3f58eddc3dddebcc5dc760491a328a012b3ac9b9d3f8c | sha256sum -c --status
printf '%s  pnpm-lock.yaml\n' 1cdc0eb1434bee87b9ff8ffd9c1859e63a00aea15b03f96d51bd6afb982c4c99 | sha256sum -c --status
# Supply only the pinned public commit and its tree, not a checkout's config, remotes or credentials.
git init -q --template= "$root/metadata"
meta="$root/metadata/.git"
{ printf '%s\n' "$source_sha" "$tree"; git -C "$stock" ls-tree -r -t --format='%(objectname)' "$source_sha"; } |
  sort -u | git -C "$stock" pack-objects --stdout | git --git-dir="$meta" index-pack --stdin >/dev/null
printf '%s\n' "$source_sha" > "$meta/shallow"
git --git-dir="$meta" update-ref --no-deref HEAD "$source_sha"
git --git-dir="$meta" --work-tree="$root/app" read-tree "$source_sha"
mark sourceReady
failure=frozen-dependencies
seconds=$(remaining)
deps_status=0
timeout -k 2 "$seconds" "${pod[@]}" run "${flags[@]}" --timeout="$seconds" --network=slirp4netns:allow_host_loopback=false \
  --mount="type=bind,src=$root/app,dst=/workspace,rw" --mount="type=bind,src=$root/tool,dst=/tool,rw" \
  --env=PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1 --interactive "$node_id" -eu -s 3>&- <<'DEPS' || deps_status=$?
    no_oom() { awk '$1=="oom" || $1=="oom_kill" {n++; if ($2 != 0) bad=1} END {exit (n!=2 || bad)}' /sys/fs/cgroup/memory.events; }
    no_oom
    [ "$(pwd -P)" = /workspace ] && [ -r pnpm-lock.yaml ] && [ -w . ] && [ -w /tool ] || exit 40
    [ -w "$TMPDIR" ] && [ -x "$TMPDIR" ] || exit 41
    mkdir -m 700 "$HOME" && [ -w "$HOME" ] || exit 42
    version=$(node -v) || exit 43
    [ "$version" = v24.24.0 ] || exit 44
    corepack --version >/dev/null || exit 45
    command -v curl >/dev/null && command -v tar >/dev/null || exit 53
    seed=.github/actions/setup-pnpm-store-cache/seed-pnpm-from-image.mjs
    printf "%s  %s\n" a0e948cc1725d69cef2ab048af498d6ef4c49f640488fe2a28d7bfdd8cff30f7 "$seed" | sha256sum -c --status || exit 54
    manager=$(node -p 'require("./package.json").packageManager') || exit 55
    seed_home=$(node "$seed" "$manager") || exit 56
    case "$seed_home" in "$RUNNER_TEMP"/openclaw-corepack-??????) ;; *) exit 57 ;; esac
    [ "${seed_home%/*}" = "$RUNNER_TEMP" ] && [ -d "$seed_home" ] && [ ! -L "$seed_home" ] || exit 57
    export COREPACK_HOME="$seed_home" COREPACK_ENABLE_DOWNLOAD_PROMPT=0
    bin="$COREPACK_HOME/v1/pnpm/12.15.0/node_modules/@pnpm/exe.linux-x64/pnpm"
    [ -f "$bin" ] && [ -r "$bin" ] && [ ! -L "$bin" ] || exit 48
    cp "$bin" /tool/pnpm && [ -x /tool/pnpm ] || exit 49
    printf "%s  %s\n" 8cca52dc2aab0081ac153a3c7ad36224cd72b6d7cfea413746b7b97f6a3d8942 /tool/pnpm | sha256sum -c --status || exit 50
    version=$(COREPACK_ENABLE_NETWORK=0 corepack pnpm --version) || exit 46
    [ "$version" = 12.15.0 ] || exit 47
    cp /usr/local/bin/node /tool/node && cmp -s /tool/node /usr/local/bin/node || exit 58
    /tool/pnpm install --frozen-lockfile --ignore-scripts --store-dir=/tmp/store || exit 51
    node --input-type=module -e '
      import { accessSync, constants, realpathSync } from "node:fs";
      import { fileURLToPath } from "node:url";
      for (const id of ["tsx/esm", "vitest/node"]) {
        const entry = realpathSync(fileURLToPath(import.meta.resolve(id)));
        if (!entry.startsWith("/workspace/")) process.exit(1);
        accessSync(entry, constants.R_OK);
      }
    ' || exit 52
    cmp -s /tool/node /usr/local/bin/node || exit 58
    # The worker-deploy plugin consumes both original tarballs even on Linux. Seed only
    # these frozen registry inputs; do not execute package hooks or build with egress.
    /tool/node --input-type=module <<'ARCHIVES' || exit 59
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, realpath, writeFile } from "node:fs/promises";
const root = "/workspace/.artifacts", cache = root + "/worker-native-assets";
await mkdir(root, { recursive: true, mode: 0o700 });
assert.equal(await realpath(root), root);
await mkdir(cache, { mode: 0o700 });
for (const [target, integrity] of [
  ["darwin-arm64", "sha512-edPKuNmB2NUZLNrjo9gSkTaRV7YRoITuFxyBjIyNxrdFG+RIcMmYL5gbMgzxo9pm+glQqjy2adNh8UATtXdlIg=="],
  ["darwin-x64", "sha512-etFIpuq+QkshgbqNxUEztyZQfH8y36BAXVuFY+eEvMerpiEguBaTGpHZudryiOIwPluQMgFYfcC2xYs44z4dIQ=="],
]) {
  const slug = "fs-safe-" + target, version = "0.29.1";
  const response = await fetch("https://registry.npmjs.org/@openclaw/" + slug + "/-/" + slug + "-" + version + ".tgz",
    { redirect: "error", credentials: "omit", signal: AbortSignal.timeout(60_000) });
  assert.ok(response.status === 200 && response.body);
  const chunks = []; let size = 0;
  for await (const chunk of response.body) {
    size += chunk.byteLength; assert.ok(size <= 32 * 1024 ** 2); chunks.push(chunk);
  }
  const bytes = Buffer.concat(chunks, size);
  assert.equal("sha512-" + createHash("sha512").update(bytes).digest("base64"), integrity);
  const name = target + "-" + version + "-" + createHash("sha256").update(integrity).digest("hex") + ".tgz";
  await writeFile(cache + "/" + name, bytes, { flag: "wx", mode: 0o400 });
}
ARCHIVES
    no_oom
DEPS
if (( deps_status != 0 )); then
  if (( deps_status == 59 )); then failure=worker-native-archive-preparation; fi
  exit "$deps_status"
fi
mark dependenciesReady
failure=source-or-tools-changed
git --git-dir="$meta" --work-tree="$root/app" diff --quiet HEAD --
[[ ! -e dist && ! -L dist && ! -e .git && ! -L .git ]]
mkdir .git
printf '%s  %s\n' 8cca52dc2aab0081ac153a3c7ad36224cd72b6d7cfea413746b7b97f6a3d8942 "$root/tool/pnpm" | sha256sum -c --status
failure=offline-container
mark offlineStart
seconds=$(remaining)
offline_status=0
timeout -k 2 "$seconds" "${pod[@]}" run "${flags[@]}" --timeout="$seconds" --network=none \
  --mount="type=bind,src=$root/app,dst=/workspace,rw" --mount="type=bind,src=$meta,dst=/workspace/.git,ro" \
  --mount="type=bind,src=$root/tool,dst=/tool,ro" --mount="type=bind,src=$root/out,dst=/evidence,rw" \
  --env=COREPACK_ENABLE_NETWORK=0 --env=npm_config_offline=true --env=PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1 \
  --env=PLAYWRIGHT_BROWSERS_PATH=/ms-playwright --env=GIT_CONFIG_NOSYSTEM=1 --env=GIT_CONFIG_GLOBAL=/dev/null \
  --env=GIT_OPTIONAL_LOCKS=0 --env=OPENCLAW_BUILD_CACHE=0 --env=GIT_COMMIT="$source_sha" \
  --interactive "$pw_id" -eu -s 3>&- <<'OFFLINE' || offline_status=$?
    phase=70
    trap 'rc=$?; if [ "$rc" -ne 0 ]; then exit "$phase"; fi' 0
    mkdir -m 700 "$HOME"
    test "$(ls /sys/class/net)" = lo
    test "$(id -u)" != 0
    grep -Eq "^NoNewPrivs:[[:space:]]+1$" /proc/self/status
    grep -Eq "^CapEff:[[:space:]]+0+$" /proc/self/status
    phase=71
    test "$(command -v node)" = /tool/node
    test "$(node -v)" = v24.24.0
    test "$(command -v pnpm)" = /tool/pnpm
    test "$(pnpm --version)" = 12.15.0
    phase=72
    test "$(git rev-parse HEAD)" = "$GIT_COMMIT"
    test "$(git rev-parse 'HEAD^{tree}')" = 2f8d83a6b43a120796f3685826cd4092f43d66fc
    git diff --quiet HEAD --
    test ! -e dist
    test ! -L dist
    # The private cgroup belongs to this container; any OOM is a failed qualification.
    no_oom() { awk '$1=="oom" || $1=="oom_kill" {n++; if ($2 != 0) bad=1} END {exit (n!=2 || bad)}' /sys/fs/cgroup/memory.events; }
    phase=73
    no_oom
    phase=74
    browser_status=0
    node --input-type=module <<'BROWSER' || browser_status=$?
import { createRequire } from "node:module";
import { createHash } from "node:crypto";
import { createReadStream, realpathSync, writeFileSync } from "node:fs";
import path from "node:path";
import assert from "node:assert/strict";
const start = Date.now();
let stage = 80;
try {
  const ui = createRequire("/workspace/ui/package.json");
  const pw = ui("playwright");
  const core = createRequire(ui.resolve("playwright/package.json"));
  stage = 81;
  const version = ui("playwright/package.json").version;
  assert.equal(version, "1.66.0");
  assert.equal(core("playwright-core/package.json").version, version);
  stage = 82;
  const registry = core(path.join(path.dirname(core.resolve("playwright-core/package.json")), "browsers.json"));
  const entries = registry.browsers.filter(x => x.name === "chromium");
  assert.equal(entries.length, 1);
  const [expected] = entries;
  assert.equal(expected.revision, "1259");
  assert.equal(expected.browserVersion, "160.0.8195.19");
  stage = 83;
  const executable = realpathSync(pw.chromium.executablePath());
  assert.ok(executable.startsWith("/ms-playwright/chromium-" + expected.revision + "/"));
  stage = 84;
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(executable)) hash.update(chunk);
  const executableSha256 = hash.digest("hex");
  stage = 75;
  const browser = await pw.chromium.launch({ executablePath: executable, headless: true, timeout: 30_000 });
  stage = 85;
  let observed;
  try { assert.ok(browser.isConnected()); observed = browser.version(); assert.equal(observed, expected.browserVersion); }
  finally { await browser.close().catch(() => process.exit(76)); }
  if (browser.isConnected()) process.exit(76);
  stage = 86;
  writeFileSync("/evidence/browser.json", JSON.stringify({ playwright: version, chromium: observed,
    revision: expected.revision, executableSha256, startedMs: start,
    closedMs: Date.now(), closed: true }), { flag: "wx", mode: 0o600 });
} catch { process.exitCode = stage; }
BROWSER
    if [ "$browser_status" -ne 0 ]; then
      case "$browser_status" in 75|76|80|81|82|83|84|85|86) phase=$browser_status ;; esac
      exit 1
    fi
    phase=73
    no_oom
    phase=77
    build_start=$(date +%s%3N)
    node --import ./scripts/tsx.mjs scripts/build-all.mts runtime
    build_end=$(date +%s%3N)
    phase=73
    no_oom
    phase=78
    printf '{"node":"%s","pnpm":"%s","startedMs":%s,"finishedMs":%s}\n' \
      "$(node -v)" "$(pnpm --version)" "$build_start" "$build_end" > /evidence/build.json
OFFLINE
if (( offline_status != 0 )); then
  case "$offline_status" in
    70) failure=offline-isolation ;; 71) failure=offline-node-pnpm ;;
    72) failure=offline-source ;; 73) failure=offline-memory-check ;;
    74) failure=browser-probe-process ;; 75) failure=chromium-launch ;; 76) failure=chromium-close ;;
    80) failure=playwright-module-resolution ;; 81) failure=playwright-package-identity ;;
    82) failure=chromium-registry-identity ;; 83) failure=chromium-executable-path ;;
    84) failure=chromium-executable-digest ;; 85) failure=chromium-runtime-identity ;;
    86) failure=chromium-receipt-write ;;
    77) failure=stock-runtime-build ;; 78) failure=build-observation ;;
    124|137) failure=offline-timeout-or-kill ;;
  esac
  exit "$offline_status"
fi
mark offlineEnd
failure=evidence
python3 -I -S -B "$assets/chat-state-004-verify.py" 3>&-

 # Archived plugin_lifecycle_001: 6910553b4f9c31516a7fbe9f38ec4e71fa308852 workflow 9142833eb3cc547a6a3f92b0da754c12ce1060bf25c765fae08c3ac963e1cccf run 53055914038 artifact 18366932766.
 # Archives: scripts/qa/chaos-claw/backup-restore-105-run.sh
 # Archive backup_restore_105 9a7303c8fc99d09bbc95b99fac0f11cb4d4b0558 run 53121575940 job 164497873514 artifact 18393833196 sha256 f399952f5fffe859b4c03dc3a52cd983f8bbd78a01b9550f9f74a23ecbe31862
 # Archive model_fallback_004 a3f25acbb684cf65e204c9419b67a6f55e6b7490 run 53119288878 job 164490714304 artifact 18393796093 sha256 62b6f6be1d650412db7a592beb6c4e0160fe952e071e47b315b9443313637386
 # Archive chat_state_039 ed13f1ce05929c59223944a685da05a03232ec51 run 52847012999 job 163594901132 artifact 18279569615 sha256 299275b99d33f244acea1a704b70746419d6b3108b7ab4eec579050a163f958a
 # Before dispatch: retain the zero runs for the exact fresh remote signed SHA, all dates, branches and events (outside the in-job reads).
