#!/usr/bin/env bash
set -euo pipefail
umask 077
export LC_ALL=C
source_sha=1d192703af089e713df2414981e343d5f0578b05
tree=400dddbe6b38058dd77f82bb2daa14cbd61b638c
node_image=docker.io/library/node@sha256:a9ccfa0a937cdfbe4d6ffe4ed62802b88bdb2fcaf3d4ab7ac300e6d3f006c70d
pw_image=mcr.microsoft.com/playwright@sha256:47b510dd9230bf0b9bfc9b20102241e577ea7a99334ab4c3ca19f19770e9b8ea
stock="$GITHUB_WORKSPACE/source"
assets="$GITHUB_WORKSPACE/harness/scripts/qa/chaos-claw"
self="$assets/queue-105-ui-prep-run.sh"
root="$RUNNER_TEMP/queue-105-ui-prep"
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
hold() { printf 'queue-105-ui-prep: HOLD (%s)\n' "$1" >&3; }
# Scripts, package manager, build and browser logs never become workflow output or artifacts.
if [[ $# == 0 ]]; then
  exec 3>&2 >/dev/null 2>&1
  failure=preflight
  trap 'rc=$?; if (( rc != 0 )); then hold "$failure"; fi' EXIT
  mkdir -m 700 "$root" "$root/app" "$root/tool" "$root/out"
  cd "$RUNNER_TEMP"
  STOP_MS=$(( $(now) + 35000 ))
  failure=hosted-linux-x64
  [[ "${Q105_PREP_RUNNER_KIND:-}" == github-hosted && "$RUNNER_OS" == Linux && "$RUNNER_ARCH" == X64 ]]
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
  printf '%s\n' "$Q105_PREP_RUNNER_KIND" "$RUNNER_OS" "$RUNNER_ARCH" "$release" "$version" '--retry' > "$root/host"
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
  for phase in pull prep; do
    failure="$phase deadline or nonzero exit"
    cap=180
    [[ "$phase" == pull ]] || cap=840
    start=$(now)
    printf '%sStart %s %s\n' "$phase" "$start" "$(date +%s%3N)" >> "$root/times"
    export STOP_MS=$(( start + cap * 1000 ))
    timeout -k 2 "$(remaining)" bash "$self" "$phase"
    (( $(now) <= STOP_MS ))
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
    failure="$kind image platform inspection"
    platform=$("${pod[@]}" image inspect --format '{{.Os}}/{{.Architecture}}' "$value" 3>&-)
    [[ "$platform" == linux/amd64 ]]
    printf '%s %s %s\n' "$ref" "$value" "$platform" > "$root/$kind.image"
    mark "${kind}Pulled"
  done
  exit 0
fi
[[ "$1" == prep ]]
read -r _ node_id _ < "$root/node.image"
read -r _ pw_id _ < "$root/pw.image"
failure=source
[[ "$(git -C "$stock" rev-parse HEAD)" == "$source_sha" && "$(git -C "$stock" rev-parse 'HEAD^{tree}')" == "$tree" ]]
git -C "$stock" archive "$source_sha" | tar -x -C "$root/app"
cd "$root/app"
grep -Fqx "  \"$pw_image\";" scripts/lib/vitest-isolated.mts
printf '%s  pnpm-lock.yaml\n' 4c0c3abfe7586e32156b9ba7873d37ec5a334470c7a2f3ca970502c4788f2666 | sha256sum -c --status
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
timeout -k 2 "$seconds" "${pod[@]}" run "${flags[@]}" --timeout="$seconds" --network=slirp4netns:allow_host_loopback=false \
  --mount="type=bind,src=$root/app,dst=/workspace,rw" --mount="type=bind,src=$root/tool,dst=/tool,rw" \
  --env=PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1 --interactive "$node_id" -eu -s 3>&- <<'DEPS'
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
    no_oom
DEPS
mark dependenciesReady
failure=source-or-tools-changed
git --git-dir="$meta" --work-tree="$root/app" diff --quiet HEAD --
[[ ! -e dist && ! -L dist && ! -e .git && ! -L .git ]]
mkdir .git
printf '%s  %s\n' 8cca52dc2aab0081ac153a3c7ad36224cd72b6d7cfea413746b7b97f6a3d8942 "$root/tool/pnpm" | sha256sum -c --status
failure=offline-browser-or-runtime-build
mark offlineStart
seconds=$(remaining)
timeout -k 2 "$seconds" "${pod[@]}" run "${flags[@]}" --timeout="$seconds" --network=none \
  --mount="type=bind,src=$root/app,dst=/workspace,rw" --mount="type=bind,src=$meta,dst=/workspace/.git,ro" \
  --mount="type=bind,src=$root/tool,dst=/tool,ro" --mount="type=bind,src=$root/out,dst=/evidence,rw" \
  --env=COREPACK_ENABLE_NETWORK=0 --env=npm_config_offline=true --env=PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1 \
  --env=PLAYWRIGHT_BROWSERS_PATH=/ms-playwright --env=GIT_CONFIG_NOSYSTEM=1 --env=GIT_CONFIG_GLOBAL=/dev/null \
  --env=GIT_OPTIONAL_LOCKS=0 --env=OPENCLAW_BUILD_CACHE=0 --env=GIT_COMMIT="$source_sha" \
  --interactive "$pw_id" -eu -s 3>&- <<'OFFLINE'
    mkdir -m 700 "$HOME"
    test "$(ls /sys/class/net)" = lo
    test "$(id -u)" != 0
    grep -Eq "^NoNewPrivs:[[:space:]]+1$" /proc/self/status
    grep -Eq "^CapEff:[[:space:]]+0+$" /proc/self/status
    test "$(command -v node)" = /tool/node
    test "$(node -v)" = v24.24.0
    test "$(command -v pnpm)" = /tool/pnpm
    test "$(pnpm --version)" = 12.15.0
    test "$(git rev-parse HEAD)" = "$GIT_COMMIT"
    test "$(git rev-parse 'HEAD^{tree}')" = 400dddbe6b38058dd77f82bb2daa14cbd61b638c
    git diff --quiet HEAD --
    test ! -e dist
    test ! -L dist
    # The private cgroup belongs to this container; any OOM is a failed qualification.
    no_oom() { awk '$1=="oom" || $1=="oom_kill" {n++; if ($2 != 0) bad=1} END {exit (n!=2 || bad)}' /sys/fs/cgroup/memory.events; }
    no_oom
    node --input-type=module <<'BROWSER'
import { createRequire } from "node:module";
import { createHash } from "node:crypto";
import { createReadStream, realpathSync, writeFileSync } from "node:fs";
import path from "node:path";
import assert from "node:assert/strict";
const start = Date.now();
const ui = createRequire("/workspace/ui/package.json");
const pw = ui("playwright");
const core = createRequire(ui.resolve("playwright/package.json"));
const version = ui("playwright/package.json").version;
assert.equal(version, "1.66.0");
assert.equal(core("playwright-core/package.json").version, version);
const registry = core(path.join(path.dirname(core.resolve("playwright-core/package.json")), "browsers.json"));
const expected = registry.browsers.find(x => x.name === "chromium");
assert.match(expected.revision, /^[0-9]+$/);
assert.match(expected.browserVersion, /^[0-9]+(?:\.[0-9]+){3}$/);
const executable = realpathSync(pw.chromium.executablePath());
assert.ok(executable.startsWith("/ms-playwright/chromium-" + expected.revision + "/"));
const hash = createHash("sha256");
for await (const chunk of createReadStream(executable)) hash.update(chunk);
const browser = await pw.chromium.launch({ executablePath: executable, headless: true, timeout: 30_000 });
let observed;
try { assert.ok(browser.isConnected()); observed = browser.version(); assert.equal(observed, expected.browserVersion); }
finally { await browser.close(); }
assert.equal(browser.isConnected(), false);
writeFileSync("/evidence/browser.json", JSON.stringify({ playwright: version, chromium: observed,
  revision: expected.revision, executableSha256: hash.digest("hex"), startedMs: start,
  closedMs: Date.now(), closed: true }), { flag: "wx", mode: 0o600 });
BROWSER
    no_oom
    build_start=$(date +%s%3N)
    node --import ./scripts/tsx.mjs scripts/build-all.mts runtime
    build_end=$(date +%s%3N)
    no_oom
    printf '{"node":"%s","pnpm":"%s","startedMs":%s,"finishedMs":%s}\n' \
      "$(node -v)" "$(pnpm --version)" "$build_start" "$build_end" > /evidence/build.json
OFFLINE
mark offlineEnd
failure=evidence
python3 -I -S -B "$assets/queue-105-ui-prep-verify.py" 3>&-
