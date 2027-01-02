#!/bin/bash
set -euo pipefail


if [[ "${1:-}" != --case ]]; then
  root="$(cd "$(dirname "$0")/.." && pwd)"
  default_installer="$root/scripts/install-cli.sh"
  [[ ! -f "$root/public/install-cli.sh" ]] || default_installer="$root/public/install-cli.sh"
  for installer in "${@:-$default_installer}"; do
    for scenario in branch main transient ssh exhausted authentication ssh-auth missing lightweight annotated full retained retained-annotated; do
      fixture="$(mktemp -d)"
      mkdir -p "$fixture/home"
      result=0
      env -i PATH="$PATH" HOME="$fixture/home" TMPDIR="$fixture" \
        GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL=/dev/null GIT_TERMINAL_PROMPT=0 \
        /bin/bash "$0" --case "$installer" "$scenario" >"$fixture/result.log" 2>&1 || result=$?
      cat "$fixture/result.log"
      rm -rf "$fixture"
      [[ "$result" == 0 ]] || exit "$result"
    done
  done
  exit 0
fi

installer="$2"
scenario="$3"
export OPENCLAW_INSTALL_CLI_SH_NO_RUN=1 OPENCLAW_INSTALL_SH_NO_RUN=1
# shellcheck source=/dev/null
source "$installer"
install_node() { :; }
run_quiet_step() { shift; "$@"; }
git() {
  if [[ " $* " == *' ls-remote '* ]]; then
    local count
    count="$(cat "$work/probes")"
    count=$((count + 1))
    printf '%s\n' "$count" > "$work/probes"
    if [[ "$scenario" == exhausted || ( ( "$scenario" == transient || "$scenario" == ssh ) && "$count" -lt 3 ) ]]; then
      if [[ "$scenario" == ssh ]]; then
        if [[ "$count" == 1 ]]; then
          printf '%s\n' 'kex_exchange_identification: Connection closed by remote host' >&2
        else
          printf '%s\n' 'Connection to example.invalid closed by remote host.' >&2
        fi
      elif [[ "$scenario" == transient ]]; then
        if [[ "$count" == 1 ]]; then
          printf '%s\n' 'fatal: unable to access https://user:synthetic-password@example.invalid/repo?token=synthetic-query: Empty reply from server' >&2
        else
          printf '%s\n' 'fatal: HTTP/2 stream 1 was not closed cleanly: INTERNAL_ERROR' >&2
        fi
      else
        if [[ "$count" == 2 ]]; then
          printf '%s\n' 'fatal: gnutls_handshake() failed: Error in the pull function.' >&2
        else
          printf '%s\n' 'fatal: unable to access https://user:synthetic-password@example.invalid/repo?token=synthetic-query: Could not resolve host: example.invalid' >&2
        fi
      fi
      return 128
    elif [[ "$scenario" == authentication || "$scenario" == ssh-auth ]]; then
      if [[ "$scenario" == ssh-auth ]]; then
        printf '%s\n' 'user@example.invalid: Permission denied (publickey).' 'Connection closed by remote host' >&2
      else
        printf '%s\n' 'fatal: Authentication failed for https://user:synthetic-password@example.invalid/repo' 'aUtHoRiZaTiOn: Bearer synthetic-header' 'COOKIE: synthetic-cookie' >&2
      fi
      return 128
    fi
  fi
  command git "$@"
}
work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT
seed="$work/seed"
repo="$work/repo"
ref=v2026.10.5
command git init -q --initial-branch=main "$seed"
command git -C "$seed" config user.email test@example.invalid
command git -C "$seed" config user.name test
printf 'base\n' > "$seed/state.txt"
command git -C "$seed" add state.txt
command git -C "$seed" commit -qm base
printf 'release\n' > "$seed/state.txt"
command git -C "$seed" add state.txt
command git -C "$seed" commit -qm release
expected="$(command git -C "$seed" rev-parse HEAD)"
if [[ "$scenario" == annotated || "$scenario" == retained-annotated ]]; then
  command git -C "$seed" tag -am release "$ref"
else
  command git -C "$seed" tag "$ref"
fi
printf 'main\n' > "$seed/state.txt"
command git -C "$seed" commit -qam main
if [[ "$scenario" == branch || "$scenario" == main ]]; then
  if [[ "$scenario" == main ]]; then
    OPENCLAW_VERSION=main
    expected="$(command git -C "$seed" rev-parse HEAD)"
    command git clone -q --depth 1 --branch "$ref" "file://$seed" "$repo"
  else
    OPENCLAW_VERSION=release-test
    command git -C "$seed" branch release-test "$expected"
    command git clone -q --no-tags --branch release-test "file://$seed" "$repo"
    printf 'unpublished\n' > "$repo/local-note"
    command git -C "$repo" add local-note
    command git -C "$repo" -c user.email=test@example.invalid -c user.name=test commit -qm local
    local_head="$(command git -C "$repo" rev-parse HEAD)"
  fi

  ensure_node() { :; }
  ensure_pnpm() { :; }
  should_prefer_offline_pnpm_install() { return 1; }
  run_pnpm() {
    [[ "$3" == install && "$4" == --no-frozen-lockfile ]] || exit 91
    exit 73
  }
  set +e
  (set -e; install_openclaw_from_git "$repo") > "$work/reinstall.log" 2>&1
  result=$?
  set -e
  [[ "$result" == 73 ]] || { cat "$work/reinstall.log"; exit 1; }
  [[ "$(command git -C "$repo" rev-parse HEAD)" == "$expected" ]] || exit 1
  if [[ "$scenario" == main ]]; then
    [[ "$(command git -C "$repo" symbolic-ref --short HEAD)" == main ]] || exit 1
    [[ "$(command git -C "$repo" rev-parse --abbrev-ref '@{upstream}')" == origin/main ]] || exit 1
  elif [[ "$(command git -C "$repo" rev-parse refs/heads/release-test)" != "$local_head" ]]; then
    echo 'FAIL: reinstall moved the local release-test branch' >&2
    exit 1
  fi
  printf 'PASS: %s %s\n' "$(basename "$installer")" "$scenario"
  exit 0
elif [[ "$scenario" == full ]]; then
  command git clone -q --no-tags "file://$seed" "$repo"
elif [[ "$scenario" == retained* ]]; then
  command git clone -q --depth 3 --no-tags "file://$seed" "$repo"
else
  command git clone -q --depth 1 --no-tags "file://$seed" "$repo"
fi
printf '0\n' > "$work/probes"


sleep() { :; }
export GIT_UPDATE=0
if [[ "$scenario" == full ]]; then
  original="$(git -C "$repo" rev-parse HEAD)"
  git -C "$repo" config status.showUntrackedFiles no
  ensure_node() { exit 90; }
  ensure_pnpm() { exit 90; }
  PREFIX="$repo/.openclaw"
  mkdir -p "$PREFIX/tools"
  for local_file in .openclaw/tools/local-note state.txt; do
    echo keep > "$repo/$local_file"
    result=0
    (OPENCLAW_VERSION="$expected"; install_openclaw_from_git "$repo") > "$work/dirty.log" 2>&1 || result=$?
    [[ "$result" == 1 ]] && grep -Fq "$expected" "$work/dirty.log" || { cat "$work/dirty.log"; exit 1; }
    [[ "$(git -C "$repo" rev-parse HEAD)" == "$original" && "$(cat "$repo/$local_file")" == keep ]] || exit 1
    if [[ "$local_file" == state.txt ]]; then
      git -C "$repo" show HEAD:state.txt > "$repo/state.txt"
    else
      rm "$repo/$local_file"
    fi
  done
  if [[ "$(basename "$installer")" == install-cli.sh ]]; then
    git -C "$repo" worktree add -q --detach "$work/nested" HEAD
    for target in "$expected" "$original"; do
      set +e
      (
        set -e
        PREFIX="$work/nested/.openclaw"
        os_detect() { echo linux; }
        arch_detect() { echo x64; }
        is_musl_linux() { return 1; }
        install_node() {
          mkdir -p "$(node_dir)/bin"
          touch "$(node_bin)"
          ln -sfn "$(node_dir)" "$PREFIX/tools/node"
        }
        ensure_pnpm() { exit 73; }
        if [[ "$target" == "$original" ]]; then
          NODE_VERSION=26.12.1
          install_node
        fi
        main --git --git-dir "$work/nested" --prefix "$PREFIX" --version "$target"
      ) > "$work/nested.log" 2>&1
      result=$?
      set -e
      [[ "$result" == 73 && -f "$work/nested/.openclaw/tools/node/bin/node" &&
        "$(git -C "$work/nested" rev-parse HEAD)" == "$target" ]] || { cat "$work/nested.log"; exit 1; }
    done
    touch "$work/nested/.openclaw/tools/node/bin/personal"
    [[ "$(git -C "$work/nested" status --porcelain --untracked-files=all)" == '?? .openclaw/tools/node-v26.12.1/bin/personal' ]] || exit 1
  fi
fi
requested="$ref"
[[ "$scenario" != missing ]] || requested=v404
result=0
(set -e; checkout_git_openclaw_ref "$repo" "$requested") > "$work/output" 2>&1 || result=$?
cat "$work/output"
if grep -Eq 'synthetic-password|synthetic-query|synthetic-header|synthetic-cookie' "$work/output"; then
  echo 'FAIL: credentials leaked in Git diagnostics' >&2
  exit 1
fi
case "$scenario" in
  transient|ssh|lightweight|annotated|full|retained|retained-annotated)
    [[ "$result" == 0 ]] || exit 1
    [[ "$(command git -C "$repo" rev-parse HEAD)" == "$expected" ]] || exit 1
    [[ -z "$(command git -C "$repo" symbolic-ref --quiet HEAD || true)" ]] || exit 1
    if [[ "$scenario" == full || "$scenario" == retained* ]]; then
      [[ "$(command git -C "$repo" rev-list --count HEAD)" == 2 ]] || exit 1
    else
      [[ "$(command git -C "$repo" rev-list --count HEAD)" == 1 ]] || exit 1
    fi
    [[ "$scenario" != retained* || "$(command git -C "$repo" rev-list --count main)" == 3 ]] || exit 1
    ;;
  exhausted|authentication|ssh-auth)
    [[ "$result" != 0 ]] || exit 1
    grep -Eq 'fatal:|Permission denied' "$work/output" || exit 1
    grep -Fq 'Could not resolve requested git ref: v2026.10.5. Check your network or authentication, then retry.' "$work/output" || exit 1
    ;;
  missing)
    [[ "$result" != 0 ]] || exit 1
    grep -q 'Requested git version not found: v404' "$work/output" || exit 1
    LC_ALL=C printf -v repo_hint '%q' "$repo"
    grep -Fq "Check the branch, tag, or commit name (run git ls-remote --heads --tags origin in the checkout directory ${repo_hint}) or retry with --version main." "$work/output" || exit 1
    ;;
esac || exit 1
case "$scenario" in
  transient|ssh|exhausted) [[ "$(cat "$work/probes")" == 3 ]] ;;
  authentication|ssh-auth|lightweight|annotated|full|retained|retained-annotated) [[ "$(cat "$work/probes")" == 1 ]] ;;
  missing) [[ "$(cat "$work/probes")" == 2 ]] ;;
esac || exit 1
if [[ "$scenario" == missing && "$(basename "$installer")" == install-cli.sh ]]; then
  if mkdir "$work/"$'caf\xe9' 2>/dev/null; then
    bad="$work/"$'caf\xe9'
    decoy="$work/"$'caf\xc3\xa9'
    command git clone -q --no-tags "file://$seed" "$bad"
    command git clone -q --no-tags "file://$seed" "$decoy"
    JSON=1
    (set -e; exec 3>"$work/events.ndjson"; JSON_EVENT_FD=3; checkout_git_openclaw_ref "$bad" v404) >/dev/null 2>&1 || true
    (set -e; exec 3>"$work/events-decoy.ndjson"; JSON_EVENT_FD=3; checkout_git_openclaw_ref "$decoy" v404) >/dev/null 2>&1 || true
    JSON=0
    command node -e 'const fs = require("fs"); const { TextDecoder } = require("util"); function check(file, want, reject) { const lines = fs.readFileSync(file).toString("latin1").split("\n").filter(Boolean); let errors = 0; for (const line of lines) { const text = new TextDecoder("utf-8", { fatal: true }).decode(Buffer.from(line, "latin1")); const event = JSON.parse(text); if (event.event === "error") { errors++; if (!event.message.includes(want) || (reject && event.message.includes(reject))) process.exit(1); } } if (errors !== 1) process.exit(1); } check(process.argv[1], "caf\\351'"'"'", "caf\\303\\251'"'"'"); check(process.argv[2], "caf\\303\\251'"'"'", null);' "$work/events.ndjson" "$work/events-decoy.ndjson" || exit 1
    hinted="$(command node -e 'const fs = require("fs"); for (const line of fs.readFileSync(process.argv[1], "utf8").split("\n").filter(Boolean)) { const event = JSON.parse(line); if (event.event === "error") { const match = event.message.match(/\$'"'"'(?:[^'"'"'\\]|\\.)*'"'"'/); if (!match) process.exit(1); process.stdout.write(match[0]); } }' "$work/events.ndjson")" || exit 1
    [[ "$(eval "printf %s $hinted")" == "$bad" ]] || exit 1
  else
    echo "SKIP: filesystem rejects raw non-UTF-8 directory names" >&2
  fi
  JSON=1
  (set -e; exec 3>"$work/events-ref.ndjson"; JSON_EVENT_FD=3; checkout_git_openclaw_ref "$repo" v404$'\xe9') >/dev/null 2>&1 || true
  JSON=0
  command node -e 'const fs = require("fs"); const { TextDecoder } = require("util"); const lines = fs.readFileSync(process.argv[1]).toString("latin1").split("\n").filter(Boolean); let errors = 0; for (const line of lines) { const text = new TextDecoder("utf-8", { fatal: true }).decode(Buffer.from(line, "latin1")); const event = JSON.parse(text); if (event.event === "error") { errors++; if (!line.includes("v404\\u00e9") || !event.message.includes("v404é")) process.exit(1); } } if (errors !== 1) process.exit(1);' "$work/events-ref.ndjson" || exit 1
fi
if [[ "$scenario" == full ]]; then
  node_bin="$(command -v node)"
  PREFIX="$work/prefix"
  mkdir -p "$PREFIX/tools/node/bin"
  ln -s "$node_bin" "$PREFIX/tools/node/bin/node"
  printf 'dist/\npackage.json\nrelease-launcher-forward.mjs\n' >> "$repo/.git/info/exclude"
  git -C "$repo" worktree add -q --detach "$work/linked" "$expected"
  printf 'console.log("previous-release");\n' > "$work/launcher.mjs"
  ensure_node() { :; }
  ensure_pnpm() { :; }
  ensure_user_local_bin_on_path() { mkdir -p "$HOME/.local/bin"; }
  should_prefer_offline_pnpm_install() { return 1; }
  run_pnpm() {
    [[ "$3" == build ]] || return 0
    [[ "$build_mode" != failed ]] || return 41
    mkdir -p "$repo/dist"
    payload='console.log("requested-checkout");'
    [[ "$build_mode" != invalid ]] || payload='process.exit(42);'
    printf 'import { forwardToReleaseLauncher } from "../release-launcher-forward.mjs";\nif (!(await forwardToReleaseLauncher(new URL("../", import.meta.url)))) %s\n' "$payload" > "$repo/dist/entry.js"
  }
  for repo in "$repo" "$work/linked"; do
    printf '{"type":"module"}\n' > "$repo/package.json"
    cp "$(dirname "$0")/../release-launcher-forward.mjs" "$repo/release-launcher-forward.mjs"
    marker="$repo/.openclaw-launcher"
    [[ ! -d "$repo/.git" ]] || marker="$repo/.git/openclaw-launcher"
    printf '%s\n' "$work/launcher.mjs" > "$marker"
    build_mode=valid
    run_pnpm -C "$repo" build
    [[ "$("$node_bin" "$repo/dist/entry.js" --version)" == previous-release ]] || exit 1
    for build_mode in valid failed invalid; do
      printf '%s\n' "$work/launcher.mjs" > "$marker"
      set +e
      (set -e; OPENCLAW_VERSION="$expected"; install_openclaw_from_git "$repo") > "$work/reinstall.log" 2>&1
      result=$?
      set -e
      if [[ "$build_mode" != valid ]]; then
        [[ "$result" != 0 && "$(cat "$marker")" == "$work/launcher.mjs" ]] || { cat "$work/reinstall.log"; exit 1; }
        [[ "$("$node_bin" "$repo/dist/entry.js" --version)" == previous-release ]] || exit 1
      else
        [[ "$result" == 0 ]] || { cat "$work/reinstall.log"; exit 1; }
        wrapper="$PREFIX/bin/openclaw"
        [[ -x "$wrapper" ]] || wrapper="$HOME/.local/bin/openclaw"
        [[ "$("$wrapper" --version)" == requested-checkout ]] || { cat "$work/reinstall.log"; exit 1; }
        [[ "$("$node_bin" "$work/launcher.mjs" --version)" == previous-release ]] || exit 1
      fi
    done
  done
fi
printf 'PASS: %s %s\n' "$(basename "$installer")" "$scenario"
