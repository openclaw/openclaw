#!/usr/bin/env bash
set -euo pipefail
umask 077
export LC_ALL=C
exec 3>&2 >/dev/null 2>&1
failure=preflight
on_exit() {
  if (( $1 != 0 )); then printf 'backup-restore-105: %s\n' "$failure" >&3; fi
  exit "$1"
}
trap 'on_exit "$?"' EXIT
[[ "$GITHUB_RUN_ATTEMPT" == 1 && "$DEADLINE" =~ ^[0-9]{10}$ ]]
[[ "$(id -u)" != 0 && "$(id -g)" != 0 ]]
source_sha=0c5b79ecece149ea162ff80d4b38a95709bcd3c3
tree=dd0bb343f1ffb73f5d37e8954a0bd30e39b7c3d1
stock="$GITHUB_WORKSPACE/source"
assets="$GITHUB_WORKSPACE/harness/scripts/qa/chaos-claw"
root="$RUNNER_TEMP/backup-restore-105"
failure=host-directories
mkdir -m 700 "$root" "$root/app" "$root/out" "$root/tool"
failure=integrity
[[ "$(git -C "$stock" rev-parse HEAD)" == "$source_sha" && "$(git -C "$stock" rev-parse 'HEAD^{tree}')" == "$tree" ]]
failure=host-archive
git -C "$stock" archive "$source_sha" | tar -x -C "$root/app"
failure=host-workdir
cd "$root/app"
suite=src/commands/backup-restore.backup-restore-105.test.ts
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
install -m 0444 "$assets/backup-restore-105.test.ts.txt" "$suite"
patched() {
  printf '%s  %s\n' 171d6b08d6249cadb621e145cc04bf8165eb28fb5c6f56b90e67ec88aee51237 "$suite" \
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
    export OPENCLAW_VITEST_INCLUDE_FILE=/tmp/backup-restore-105-include.json
    (set -C; printf '%s\n' '["src/commands/backup-restore.backup-restore-105.test.ts"]' > "$OPENCLAW_VITEST_INCLUDE_FILE")
    exec node scripts/run-vitest.mjs --config test/vitest/vitest.every-file.config.ts src/commands/backup-restore.backup-restore-105.test.ts \
      --isolate --maxWorkers=1 --no-file-parallelism --retry=0 --passWithNoTests=false \
      -t "^rejects an invalid backup manifest without changing the existing empty target$" \
      --reporter=json --outputFile.json=/evidence/vitest.json
TEST_105
failure=post-trial-integrity
patched
git --git-dir="$stock/.git" --work-tree="$root/app" diff --quiet HEAD --
failure=observation-verification
rc=0
python3 -I -S -B "$assets/backup-restore-105-verify.py" "$test_status" 3>&- || rc=$?
if [[ -s "$root/receipt.json" && ( "$rc" == 0 || "$rc" == 20 || "$rc" == 21 ) ]]; then
  printf 'receipt_ready=true\n' >> "$GITHUB_OUTPUT"
fi
exit "$rc"

# Signed validation history
 # Archive queue_105 4790f598207023473594334e672c242fb3ecbe05 run 52851767444 job 163611012100 artifact 18282970996 sha256 4b9e50203f3cbaaca604ff1e89ed17848640d8273c9a352088bdec26075ae9de inconclusive
 # Archive queue_105_ui_prep 8678cef487d558f0605a716a0d7f908cfac5d097 run 52862523074 job 163647540247 artifact 18287136988 sha256 014b59bfcb0c3d7c7428b9eba08523b97e2e41db463c22dc5ed2ab4759b7bb60 prep only
 # Archive queue_105_ui 5f697d58e84cd51f9404982b767559fb34997d87 run 52890551071 job 163741373915 artifact 18298803468 sha256 6b6ea9f11370fb3fe0b2e5430d749e319346986fc36baeb5145ec901b2378329 failed
 # Archive responses_phases_235877 9519c1fa3916219df6ce3f7a153c958a7a61f161 run 52905979096 job 163791935363 artifact 18305659989 sha256 4960822b350149112f7a89651b6ad4ae80fb4541436a3ee77d3e731e59014d91 inconclusive
 # Archive child_result_pending fe5c24b0ba2322d3dc5a11ef5d00deedbc0314f2 run 52950893230 job 163940226876 artifact 18324233055 sha256 1e6a7acff6f38f50495aa16c29f94c2e8cf1deecc1e84b7c85ca39570464b8b0 inconclusive
 # Archive agent_tools_031 18ff074435694c202a16d39b8b557b102c72b4a1 run 53001377439 job 164108274696 artifact 18345211125 sha256 df0ad6b347ce94c86990773bc9725ef686bd80b5b497383a7ef6c1ca40147113 inconclusive
 # Archive agent_tools_004 fd8eeacb7230101b7b2b76357fef6c65c3bc35e0 run 53016674644 job 164159557271 artifact 18351850500 sha256 33f5e21fdfe0f67191138fc2b4a4eda1e3e581e067ec913e95a66dfa78c67a15 inconclusive
 # Archive agent_tools_005 074f0d6023693e10bbb96b345e2c7246261bc934 run 53031245052 job 164208028526 artifact 18357004382 sha256 757e592ef95077275bc110215e0e88fbdba2f4a2883b75a279dc79ae066ad8cf
 # Archive agent_tools_003 f6ee74cb990fe5e65f414f4cccba1585a2ee19a2 run 53041389016 job 164241544417 artifact 18360138827 sha256 5488adc9239906d22b168cb7416e3aae9d99f070723d1bb3a90e3984d265898f (inconclusive)
 # Archive chat_state_019 fc4415ba5c02e88df6f8399051cabdd6feb32aea run 53047376026 job 164261242652 artifact 18363253480 sha256 79e1df5f9f6bc5dc7ccc560f2b2d50d2ec4917a90f308963957b3dc1e52a498d
 # Archive chat_state_014 2a811acae5461c378cded8f7024487ba50d3fae5 run 53053590787 job 164281607875 skipped zero artifacts
 # Archive agent_tools_037 cc409c275669a5b0154dacace5deaeb2a74378b3 run 53063403610 job 164313653783 artifact 18371155248 sha256 ff8286441f0dd6d36c02d93343c59270b96a207afae2e5bfa86b6fb6eb48763a
 # Archive skill_snapshot_002 019dcfcdfb253a1c255c048ea1aefbd23a24416b run 53050563310 job 164271701219 artifact 18364163786 sha256 42019b770f081e0fc57dfe2d9b5a486db19d9e04b3abaa36fcf66b415e060556
 # Archive agent_tools_051 15caa9091cf33cb4634def09d779712a16c3cd41 run 52995519841 job 164088653101 artifact 18341992888 sha256 53ec3faf564f021329dece3e313934816fae69fc788190423327bccfc6a78901
 # Archive agent_tools_049 eabf6a6a7e49724e40ac26af7039c0044ddc7faf run 52992395490 job 164078086396 artifact 18342150528 sha256 17713bd49d8861891159f4c45db1c69fcc7fa795070009e0d71ae39a4a9c8cbf
 # Archive chat_state_006 e781fa8d6fbd8b41b71dd8682afd83f695250ffd run 52987477894 job 164061563079 artifact 18340615011 sha256 a0054661a0e406e9613ee08cd7167bbeb82435817f6869c4a9825b6c0d53f940
 # Archive chat_state_012 a987ba055a403cbd9072c3434f2fd44c961ea118 run 52975491514 job 164021686558 skipped zero artifacts
 # Archive agent_tools_050 6f018268ce634a919fd722beea2326305a5fa602 run 53083047259 job 164378393755 artifact 18378817287 sha256 987f7b504b97bb2cc79e3ffd29045602f63eed079333a2fdc68b3b65f570736d
 # Archive config_reload_001 3632a3512f034c17bda57c37af5a64ff542571ea run 53067437652 job 164326840561 artifact 18371069302 sha256 f8b1b4ea3ed76cf5d7cbc70cc1075c4a62bf8ec491b6c81dec85eabf48d52d96.
 # Archive config_reload_002 deda27ede5ef42dfa37b1451483013a4e61d8aab run 53069607151 job 164333830523 artifact 18372872826 sha256 4c24354b76833a66f0545598c346bc48d794c1ea7293f36c14c13e10c0c67383.
 # Archive broadcast_fanout_001 50bce3a020b67818a959d10a972ca162789e92fc run 53073337017 job 164345775786 artifact 18373224929 sha256 50d9b8f47ce896b3f251741261fdbfdfbb16a681bdfc5b0a8d20ab22fb35407c.
 # Archive imessage_001 21adb2e757bd65e473b93142d2d648c6c4e11f94 run 53088037217 job 164392950998 artifact 18380524557 sha256 c31eae9a229a09df8dfa2caaf62ea385398b91382d6ceb2b8e98688794eec98b
 # Archive gateway_health_001 b088a13cafea9f40ee46bff247b9977846355627 run 53075137999 job 164351630839 artifact 18376045555 sha256 b9742327ba57aa63322aa7abb4b698a54567e5acee81bd416523a6a3fd96f52d.
 # Archive outbound_delivery_004 a47c2616fa22001667fc42775d2fa81a2185fbb0 run 53077598663 job 164359589949 artifact 18376890948 sha256 76192283dde38e86f1dbd5f0f4f77e5934b456dcc6db5238bf66b8d5acafdd9c.
 # Archive scheduled_monitor_001 7db8f5a9499b00446126a8908d614f245bc2f012 run 53071459668 job 164339759438 artifact 18374710117 sha256 29b3fed371283a136e3b2b7bcfc3dfae8ea152f4f5fc45494f070e3129492834.
 # Archive teams_001 db10bf124d16f9e605a9789ae8824b288fcb4402 run 53090125208 job 164399556633 skipped zero artifacts
 # Archive telegram_ingress_001 100cf524bb4d7e1def7892b2573a65a63cad9dfc run 53109136331 job 164458972719 skipped zero artifacts
 # Archive chat_state_026 df3e0190fba3fa2181eb5f3d0e7f3331f3e3d2b8 run 53112007438 job 164467879929 artifact 18390269991 sha256 c872e1777762179851847d3f86a5c521217637399942ed24824fd2cabaee0e80 pass
 # Archive cron_schedule_003 3633f0a02b087bb1d7a00a33a46d3fa29b9fd261 run 53114035854 job 164474185922 artifact 18390299357 sha256 9f3990b2f7d075a8e58939c6ff3452746aff4e60d7a338f9a31349ffcb6e08a8 pass
 # Archive agent_tools_014 379eda2c9cc2323529cbf2fd46f0594af5f9273c run 53116395753 job 164481650993 artifact 18391424634 sha256 190b8c47e2805b59a5ed15597c2d3f175af39f353c582faae67b90b0ddb57978 pass
 # Archive discord_001 34e437553aff62189d6b85c08fb6364aabf3d6a3 run 53105206066 job 164447481776 skipped zero artifacts
 # Archive talk_turn_001 35c49f46e792492ac275bebd2bf9285f16629c37 run 53099824314 job 164430149966 skipped zero artifacts
 # Archive agent_tools_029 79a9f36471ad58b4837e4ae56d717ac8a101ee78 run 53098059153 job 164424493282 artifact 18384978599 sha256 63055895dbc84488ca25949081612eaa3a1eb16ceddda314d9db3bf14de11f7a
 # Archive agent_tools_046 f5e00c639af2f95b71f7c4fa59b6c80834645a57 run 53094918660 job 164414681714 artifact 18382809118 sha256 8be11692b4112b89a8f948d642b9dd51ca8df8502911b76001769e08b010a09f
