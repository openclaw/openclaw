#!/usr/bin/env bash
set -euo pipefail
umask 077
export LC_ALL=C
exec 3>&2 >/dev/null 2>&1
failure=preflight
on_exit() {
  if (( $1 != 0 )); then printf 'telegram-ingress-001: %s\n' "$failure" >&3; fi
  exit "$1"
}
trap 'on_exit "$?"' EXIT
[[ "$GITHUB_RUN_ATTEMPT" == 1 && "$DEADLINE" =~ ^[0-9]{10}$ ]]
[[ "$(id -u)" != 0 && "$(id -g)" != 0 ]]
source_sha=231bccc2313f90edca7c225c2227f3774639deff
tree=719fa20aa3e0878db97d47811de716bc81216b4f
stock="$GITHUB_WORKSPACE/source"
assets="$GITHUB_WORKSPACE/harness/scripts/qa/chaos-claw"
root="$RUNNER_TEMP/telegram-ingress-001"
failure=host-directories
mkdir -m 700 "$root" "$root/app" "$root/out" "$root/tool"
failure=integrity
[[ "$(git -C "$stock" rev-parse HEAD)" == "$source_sha" && "$(git -C "$stock" rev-parse 'HEAD^{tree}')" == "$tree" ]]
failure=host-archive
git -C "$stock" archive "$source_sha" | tar -x -C "$root/app"
failure=host-workdir
cd "$root/app"
suite=extensions/telegram/src/telegram-ingress.telegram-ingress-001.test.ts
original() {
  printf '%s  %s\n' 1cdc0eb1434bee87b9ff8ffd9c1859e63a00aea15b03f96d51bd6afb982c4c99 pnpm-lock.yaml | sha256sum -c --status
  [[ ! -e "$suite" && ! -L "$suite" ]]
}
failure=integrity
original
failure=preflight
pod=(env -i PATH=/usr/bin:/bin HOME="$HOME" LANG=C.UTF-8)
if [[ -n "${XDG_RUNTIME_DIR:-}" ]]; then pod+=(XDG_RUNTIME_DIR="$XDG_RUNTIME_DIR"); fi
pod+=(/usr/bin/podman --remote=false)
budget() {
  local left=$(( DEADLINE - $(date -u +%s) - 90 ))
  (( left >= 15 )) || return 1
  if (( left > $1 )); then left=$1; fi
  printf '%d' "$left"
}
failure=hosted-linux-x64
[[ "${HOSTED_KIND:-}" == github-hosted && "$RUNNER_OS" == Linux && "$RUNNER_ARCH" == X64 ]]
[[ "$(uname -s)" == Linux && "$(uname -m)" == x86_64 ]]
release=$(python3 -I -S -B -c 'import platform; r=platform.freedesktop_os_release(); print(r["ID"],r["VERSION_ID"])')
[[ "$release" == "ubuntu 26.04" ]]
failure=podman-client
version=$(timeout -k 3 "$(budget 10)" "${pod[@]}" --version 3>&-)
[[ "$version" == "podman version 5.7.0" ]]
help=$(timeout -k 3 "$(budget 10)" "${pod[@]}" pull --help 3>&-)
grep -Eq '^[[:space:]]*--retry([[:space:]=]|$)' <<< "$help"
failure=deadline-preflight
seconds=$(budget 35)
failure=preflight
(cd "$RUNNER_TEMP" && timeout -k 3 "$seconds" "${pod[@]}" info --format json) 3>&- |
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
failure='image-authfile'
image=docker.io/library/node@sha256:a9ccfa0a937cdfbe4d6ffe4ed62802b88bdb2fcaf3d4ab7ac300e6d3f006c70d
printf '%s\n' '{"auths":{}}' > "$root/anonymous.json"
failure=deadline-pull
pull_end=$(( SECONDS + $(budget 180) ))
seconds=$(( pull_end - SECONDS )); (( seconds > 0 ))
failure='image-pull'
image_id=$(timeout -k 3 "$seconds" "${pod[@]}" pull --retry=0 --quiet --authfile="$root/anonymous.json" --platform=linux/amd64 "$image" 3>&-)
failure='image-id'
image_id=${image_id#sha256:}
[[ "$image_id" =~ ^[0-9a-f]{64}$ ]]
failure='image-platform'
seconds=$(( pull_end - SECONDS )); (( seconds > 0 ))
platform=$(timeout -k 3 "$seconds" "${pod[@]}" image inspect --format '{{.Os}}/{{.Architecture}}' "$image_id" 3>&-)
[[ "$platform" == linux/amd64 ]]
failure=container-options
flags=(--rm --pull=never --userns=keep-id --user="$(id -u):$(id -g)" --cap-drop=all
  --security-opt=no-new-privileges --init --shm-size=512m --pid=private --ipc=private --uts=private --cgroupns=private
  --http-proxy=false --no-hosts --read-only --read-only-tmpfs=false --image-volume=ignore
  --unsetenv-all --log-driver=none --stop-timeout=2 --pids-limit=512 --cpus=2 --memory=6g --memory-swap=6g
  "--tmpfs=/tmp:rw,nosuid,nodev,size=4g,mode=1777" "--tmpfs=/run:rw,nosuid,nodev,noexec,size=16m"
  --env=PATH=/tool:/usr/local/bin:/usr/bin:/bin --env=HOME=/tmp/home --env=TMPDIR=/tmp --env=CI=true
  --env=LANG=C.UTF-8 --env=RUNNER_TEMP=/tmp --env=PNPM_CONFIG_FROZEN_LOCKFILE=true --workdir=/workspace --entrypoint=/bin/sh)
failure=deadline-prep
seconds=$(budget 840)
failure=prep-container-launch
prep_status=0
timeout -k 3 "$seconds" "${pod[@]}" run "${flags[@]}" --timeout="$seconds" --network=slirp4netns:allow_host_loopback=false \
  --mount="type=bind,src=$root/app,dst=/workspace,rw" --mount="type=bind,src=$root/tool,dst=/tool,rw" \
  --interactive "$image_id" -eu -s 3>&- <<'PREP_105' || prep_status=$?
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
PREP_105
if (( prep_status != 0 )); then
  case "$prep_status" in
    40) failure=prep-workspace-mounts ;;
    41) failure=prep-temp ;;
    42) failure=prep-home ;;
    43) failure=prep-node-exec ;;
    44) failure=prep-node-version ;;
    45) failure=prep-corepack-exec ;;
    46) failure=prep-corepack-pnpm ;;
    47) failure=prep-pnpm-version ;;
    48) failure=prep-pnpm-binary-path ;;
    49) failure=prep-pnpm-binary-copy ;;
    50) failure=prep-pnpm-digest ;;
    51) failure=prep-frozen-install ;;
    52) failure=prep-dependency-layout ;;
    53) failure=prep-seed-tools ;;
    54) failure=prep-seed-helper-digest ;;
    55) failure=prep-package-manager-pin ;;
    56) failure=prep-seed-archives ;;
    57) failure=prep-seed-home ;;
    124) failure=deadline-prep-run ;;
    125|126|127) failure=prep-container-launch ;;
    *) failure=prep-container-exit ;;
  esac
  exit "$prep_status"
fi
failure=integrity
original
git --git-dir="$stock/.git" --work-tree="$root/app" diff --quiet HEAD --
install -m 0444 "$assets/telegram-ingress-001.test.ts.txt" "$suite"
patched() {
  printf '%s  %s\n' 6ebb6c2fde7a71cf931082f9582ce281e36a1266102e0ab9439103e1b256601c "$suite" \
    1cdc0eb1434bee87b9ff8ffd9c1859e63a00aea15b03f96d51bd6afb982c4c99 pnpm-lock.yaml \
    8cca52dc2aab0081ac153a3c7ad36224cd72b6d7cfea413746b7b97f6a3d8942 "$root/tool/pnpm" | sha256sum -c --status
}
patched
failure=deadline-test
seconds=$(budget 600)
failure=test-reporter-invalid
test_status=0
timeout -k 3 "$seconds" "${pod[@]}" run "${flags[@]}" --timeout="$seconds" --network=none \
  --mount="type=bind,src=$root/app,dst=/workspace,rw" --mount="type=bind,src=$root/tool,dst=/tool,ro" \
  --mount="type=bind,src=$root/out,dst=/evidence,rw" --env=COREPACK_ENABLE_NETWORK=0 --env=npm_config_offline=true \
  --env=CASE_HEAD="$GITHUB_SHA" --env=CASE_PRODUCT="$source_sha" --env=CASE_TREE="$tree" \
  --env=CASE_RUN="$GITHUB_RUN_ID" --env=CASE_ATTEMPT="$GITHUB_RUN_ATTEMPT" \
  --env=OPENCLAW_VITEST_RUNTIME=node --interactive "$image_id" -eu -s 3>&- <<'TEST_105' || test_status=$?
    mkdir -m 700 "$HOME"
    test "$(node -v)" = v24.24.0
    test "$(/tool/pnpm --version)" = 12.15.0
    test "$(ls /sys/class/net)" = lo
    test "$(id -u)" != 0
    grep -Eq "^NoNewPrivs:[[:space:]]+1$" /proc/self/status
    grep -Eq "^CapEff:[[:space:]]+0+$" /proc/self/status
    export OPENCLAW_VITEST_INCLUDE_FILE=/tmp/telegram-ingress-001-include.json
    (set -C; printf '%s\n' '["extensions/telegram/src/telegram-ingress.telegram-ingress-001.test.ts"]' > "$OPENCLAW_VITEST_INCLUDE_FILE")
    exec node scripts/run-vitest.mjs --config test/vitest/vitest.extension-database-workers.config.ts extensions/telegram/src/telegram-ingress.telegram-ingress-001.test.ts \
      --isolate --maxWorkers=1 --no-file-parallelism --retry=0 --passWithNoTests=false \
      -t "^delivers the adopted Telegram topic once after a clean monitor restart$" \
      --reporter=json --outputFile.json=/evidence/vitest.json
TEST_105
failure=post-trial-integrity
patched
git --git-dir="$stock/.git" --work-tree="$root/app" diff --quiet HEAD --
failure=observation-verification
rc=0
python3 -I -S -B "$assets/telegram-ingress-001-verify.py" "$test_status" 3>&- || rc=$?
if [[ -s "$root/receipt.json" && ( "$rc" == 0 || "$rc" == 20 || "$rc" == 21 ) ]]; then
  printf 'receipt_ready=true\n' >> "$GITHUB_OUTPUT"
fi
exit "$rc"
