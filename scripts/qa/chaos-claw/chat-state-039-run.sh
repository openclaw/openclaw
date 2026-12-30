#!/usr/bin/env bash
set -euo pipefail
umask 077
export LC_ALL=C
[[ "$GITHUB_RUN_ATTEMPT" == 1 && "$DEADLINE" =~ ^[0-9]{10}$ ]]
[[ "$(id -u)" != 0 && "$(id -g)" != 0 ]]
source_sha=b74d23f2ad61390eb4c42a1c26bdc5d1b244cbc0
tree=f1830595a910cf1460e948972fd72b7ca2b1a33d
stock="$GITHUB_WORKSPACE/source"
assets="$GITHUB_WORKSPACE/harness/scripts/qa/chaos-claw"
root="$RUNNER_TEMP/chat-state-039"
mkdir -m 700 "$root" "$root/app" "$root/out" "$root/tool"
[[ "$(git -C "$stock" rev-parse HEAD)" == "$source_sha" && "$(git -C "$stock" rev-parse 'HEAD^{tree}')" == "$tree" ]]
git -C "$stock" archive "$source_sha" | tar -x -C "$root/app"
cd "$root/app"
suite=src/gateway/server.sessions.store-rpc.test.ts
helper=src/gateway/server.e2e-ws-harness.ts
original() {
  sha256sum -c --status <<EOF
4c0c3abfe7586e32156b9ba7873d37ec5a334470c7a2f3ca970502c4788f2666  pnpm-lock.yaml
dab88b926e32d06193c926e77ae38079c7532dd90998e1d300fa5c96c0209e40  $suite
f3626baf8d8ac31c679367d1092decf4e920d5e4308162e1a76ccfa639387668  $helper
EOF
}
original
pod=(env -i PATH=/usr/bin:/bin HOME="$HOME" LC_ALL=C)
if [[ -n "${XDG_RUNTIME_DIR:-}" ]]; then pod+=(XDG_RUNTIME_DIR="$XDG_RUNTIME_DIR"); fi
pod+=(/usr/bin/podman --remote=false)
[[ "$("${pod[@]}" info --format '{{.Host.Security.Rootless}} {{.Host.Security.SeccompEnabled}}')" == 'true true' ]]
budget() {
  local left=$(( DEADLINE - $(date -u +%s) - 90 ))
  (( left >= 15 )) || return 1
  if (( left > $1 )); then left=$1; fi
  printf '%d' "$left"
}
image=docker.io/library/node@sha256:a9ccfa0a937cdfbe4d6ffe4ed62802b88bdb2fcaf3d4ab7ac300e6d3f006c70d
printf '%s\n' '{"auths":{}}' > "$root/anonymous.json"
seconds=$(budget 180)
image_id=$(timeout -k 3 "$seconds" "${pod[@]}" pull --quiet --authfile="$root/anonymous.json" --platform=linux/amd64 "$image")
image_id=${image_id#sha256:}
[[ "$image_id" =~ ^[0-9a-f]{64}$ ]]
[[ "$("${pod[@]}" image inspect --format '{{.Os}}/{{.Architecture}}' "$image_id")" == linux/amd64 ]]
flags=(--rm --pull=never --userns=keep-id --user="$(id -u):$(id -g)" --cap-drop=all
  --security-opt=no-new-privileges --init --shm-size=512m --pid=private --ipc=private --uts=private --cgroupns=private
  --http-proxy=false --no-hosts --read-only --read-only-tmpfs=false --image-volume=ignore
  --unsetenv-all --log-driver=none --stop-timeout=2 --pids-limit=512 --cpus=2 --memory=6g --memory-swap=6g
  "--tmpfs=/tmp:rw,nosuid,nodev,size=4g,mode=1777" "--tmpfs=/run:rw,nosuid,nodev,noexec,size=16m"
  --env=PATH=/tool:/usr/local/bin:/usr/bin:/bin --env=HOME=/tmp/home --env=TMPDIR=/tmp --env=CI=true
  --env=LANG=C.UTF-8 --env=RUNNER_TEMP=/tmp --workdir=/workspace --entrypoint=/bin/sh)
seconds=$(budget 840)
timeout -k 3 "$seconds" "${pod[@]}" run "${flags[@]}" --timeout="$seconds" --network=slirp4netns:allow_host_loopback=false \
  --mount="type=bind,src=$root/app,dst=/workspace,rw" --mount="type=bind,src=$root/tool,dst=/tool,rw" \
  --interactive "$image_id" -eu -s > /dev/null 2>&1 <<'PREP_039'
    mkdir -m 700 "$HOME"
    test "$(node -v)" = v24.24.0
    export COREPACK_HOME=/tmp/corepack COREPACK_ENABLE_DOWNLOAD_PROMPT=0
    test "$(corepack pnpm --version)" = 12.15.0
    cp "$COREPACK_HOME/v1/pnpm/12.15.0/node_modules/@pnpm/exe.linux-x64/pnpm" /tool/pnpm
    printf "%s  %s\n" 8cca52dc2aab0081ac153a3c7ad36224cd72b6d7cfea413746b7b97f6a3d8942 /tool/pnpm | sha256sum -c --status
    /tool/pnpm install --frozen-lockfile --ignore-scripts --store-dir=/tmp/store
PREP_039
original
git --git-dir="$stock/.git" --work-tree="$root/app" diff --quiet HEAD --
printf '%s  %s\n' 56f91dd14cb238c9c2be638de956358a9d785fc7dec5e3751e7d82b7f6eb4d72 "$assets/chat-state-039.patch" | sha256sum -c --status
git apply --check --unidiff-zero --whitespace=error "$assets/chat-state-039.patch"
git apply --unidiff-zero --whitespace=error "$assets/chat-state-039.patch"
patched() {
  sha256sum -c --status <<EOF
4c0c3abfe7586e32156b9ba7873d37ec5a334470c7a2f3ca970502c4788f2666  pnpm-lock.yaml
4bad3ccf6437b1c4ed149037a6efd30b6bad06bf27df43dbd1ee6b86e5b2840b  $suite
c4b738a29a52ebccf98c531a0f604f7cf92140001b90e99ff1b311a50d9aad2a  $helper
8cca52dc2aab0081ac153a3c7ad36224cd72b6d7cfea413746b7b97f6a3d8942  $root/tool/pnpm
EOF
}
patched
seconds=$(budget 600)
timeout -k 3 "$seconds" "${pod[@]}" run "${flags[@]}" --timeout="$seconds" --network=none \
  --mount="type=bind,src=$root/app,dst=/workspace,rw" --mount="type=bind,src=$root/tool,dst=/tool,ro" \
  --mount="type=bind,src=$root/out,dst=/evidence,rw" --env=COREPACK_ENABLE_NETWORK=0 --env=npm_config_offline=true \
  --env=OPENCLAW_VITEST_RUNTIME=node --interactive "$image_id" -eu -s > /dev/null 2>&1 <<'TEST_039'
    mkdir -m 700 "$HOME"
    test "$(node -v)" = v24.24.0
    test "$(/tool/pnpm --version)" = 12.15.0
    test "$(ls /sys/class/net)" = lo
    test "$(id -u)" != 0
    grep -Eq "^NoNewPrivs:[[:space:]]+1$" /proc/self/status
    grep -Eq "^CapEff:[[:space:]]+0+$" /proc/self/status
    QA_CHAT_STATE_039_AUTH=$(node -p "require(\"node:crypto\").randomBytes(32).toString(\"hex\")")
    export QA_CHAT_STATE_039_AUTH
    exec node scripts/test-projects.mts src/gateway/server.sessions.store-rpc.test.ts -- \
      --isolate --maxWorkers=1 --no-file-parallelism --retry=0 \
      -t "^chat-state-039 correlates three unkeyed public writes with finals and transcript rows$" \
      --reporter=json --outputFile.json=/evidence/vitest.json
TEST_039
patched
