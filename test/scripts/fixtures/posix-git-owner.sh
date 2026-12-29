#!/usr/bin/env bash
set -euo pipefail

root="${1:?fixture directory required}"
action=.github/actions/prepare-posix-git-owner
export RUNNER_TEMP="$root" GITHUB_OUTPUT="$root/output"
export GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL=/dev/null GIT_ALLOW_PROTOCOL=file GIT_NO_LAZY_FETCH=1
case "$(uname -s)" in Darwin) export RUNNER_OS=macOS ;; Linux) export RUNNER_OS=Linux ;; *) exit 1 ;; esac
unset NODE_OPTIONS

stage() {
  : > "$GITHUB_OUTPUT"
  GITHUB_ACTION_PATH="$1" /bin/bash "$1/stage.sh"
  local output
  IFS= read -r output < "$GITHUB_OUTPUT"
  [[ "$output" == owner-path="$root"/* ]]
  printf '%s\n' "${output#owner-path=}"
}

# Freeze the same files that a pinned action would receive. Its selected target
# then changes the runner import, so using those target bytes would visibly fail.
entry="$(stage "$PWD/$action")"
target="${entry%/"$action"/owner.mts}"
cp "$action/action.yml" "$action/stage.sh" "$target/$action/"
"$FIXTURE_GIT" -C "$target" init -q --template=
"$FIXTURE_GIT" -C "$target" add .
"$FIXTURE_GIT" -C "$target" -c user.name=Fixture -c user.email=fixture@example.invalid commit -qm workflow
workflow="$("$FIXTURE_GIT" -C "$target" rev-parse HEAD)"
printf '%s\n' 'throw new Error("selected target executed");' > "$target/scripts/lib/managed-child-process.mts"
mkdir "$root/pinned-action" "$root/bin"
"$FIXTURE_GIT" -C "$target" archive "$workflow" | tar -x -C "$root/pinned-action"
cd "$target"
export ENTRY
ENTRY="$(stage "$root/pinned-action/$action")"

cat > "$root/bin/git" <<'GIT'
#!/bin/bash
set -eu
[[ "$PPID" == "$OWNER_PID" ]]
if IFS= read -r -n 1 _; then echo "Git received setup input" >&2; exit 1; fi
if [[ -n "${GIT_LAUNCH_WITNESS:-}" ]]; then : > "$GIT_LAUNCH_WITNESS"; fi
export PATH="$FIXTURE_PATH"
if [[ "${!#}" == cancel-during-drain ]]; then
  # The deadline sends the first TERM to this group. Keep its leader alive until
  # escalation so the parent receives cancellation while it still owns cleanup.
  trap 'printf "%s\n" "$$" > "$ROOT/draining-pid"; : > "$LOCKS/new.lock"; kill -TERM "$OWNER_PID"; exec sleep 12' TERM
  "$FIXTURE_GIT" "$@"
else
  exec "$FIXTURE_GIT" "$@"
fi
GIT
cat > "$root/bin/git-fixture" <<'HELPER'
#!/bin/bash
set -eu
case "$1" in
  probe) exec "$FIXTURE_NODE" "$ROOT/probe.cjs" ;;
  error) : > "$LOCKS/new.lock"; exit 42 ;;
  raw-error)
    IFS= read -r component < "$ROOT/lock-component"
    : > "$LOCKS/$component/new-$component.lock"
    exit 42 ;;
  timeout|signal|cancel-during-drain)
    printf '%s\n' "$$" > "$ROOT/pid"
    if [[ "$1" != cancel-during-drain ]]; then : > "$LOCKS/new.lock"; fi
    if [[ "$1" == signal ]]; then kill -TERM "$OWNER_PID"; fi
    exec sleep 12 ;;
  linger)
    # Keep both output pipes open after Git returns. Only TERM starts the
    # helper's final write; it finishes after the leader's deadline.
    "$FIXTURE_NODE" -e '
      const fs = require("node:fs");
      process.once("SIGTERM", () => setTimeout(() => {
        fs.writeFileSync(process.env.ROOT + "/drained", "settled");
        process.exit(0);
      }, 2500));
      fs.writeFileSync(process.env.ROOT + "/pid", process.pid + "\n");
      setTimeout(() => process.exit(1), 12000);
    ' </dev/null &
    for ((i=0; i<200; i++)); do
      [[ ! -s "$ROOT/pid" ]] || exit 0
      sleep 0.02
    done
    exit 1 ;;
esac
HELPER
chmod 700 "$root/bin/git" "$root/bin/git-fixture"
export ROOT="$root" FIXTURE_PATH="$PATH" LOCKS="$target/.git/refs/heads"
export PATH="$root/bin:$PATH"
# shellcheck disable=SC2016 # Git expands the alias in the fixture environment.
"$FIXTURE_GIT" config alias.fixture '!exec "$ROOT/bin/git-fixture"'
: > "$LOCKS/existing.lock"
cat > "$root/probe.cjs" <<'PROBE'
const assert = require("node:assert/strict");
const fs = require("node:fs");
const root = process.env.ROOT;
const primary = process.env.OPENCLAW_PR_LIFETIME_FILE;
const ancestors = JSON.parse(process.env.OPENCLAW_PR_LIFETIME_ANCESTORS);
assert.equal(primary, root + "/primary");
assert(ancestors.some(({path}) => path === root + "/ancestor"));
for (const {path, fd} of [{path: primary, fd: 7}, ...ancestors]) {
  const held = fs.fstatSync(fd), named = fs.statSync(path);
  assert.equal(held.dev, named.dev);
  assert.equal(held.ino, named.ino);
}
assert.equal(fs.readSync(0, Buffer.alloc(1), 0, 1, null), 0);
PROBE

# Preserve any enclosing test lease before replacing FD7 with the fixture
# primary. Only reserve descriptors that are unused in this fixture process.
[[ ! -e /dev/fd/62 && ! -e /dev/fd/63 ]]
if [[ -n "${OPENCLAW_PR_LIFETIME_FILE:-}" ]]; then exec 62<&7; fi
umask 077
: > "$root/ancestor"
: > "$root/primary"
export OPENCLAW_PR_LIFETIME_ANCESTORS
OPENCLAW_PR_LIFETIME_ANCESTORS="$("$FIXTURE_NODE" -e '
  const a = JSON.parse(process.env.OPENCLAW_PR_LIFETIME_ANCESTORS || "[]");
  if (process.env.OPENCLAW_PR_LIFETIME_FILE) a.push({path: process.env.OPENCLAW_PR_LIFETIME_FILE, fd: 62});
  a.push({path: process.env.ROOT + "/ancestor", fd: 63});
  process.stdout.write(JSON.stringify(a));')"
exec 7<"$root/primary" 63<"$root/ancestor"
export OPENCLAW_PR_LIFETIME_FILE="$root/primary"

assert_settled() {
  local pid
  IFS= read -r pid < "$1"
  [[ "$pid" =~ ^[1-9][0-9]*$ ]]
  # Include our own shell so ps succeeds even if the fixture process is gone.
  ps -p "$$,$pid" -o pid=,stat= | awk -v pid="$pid" '$1 == pid && $2 !~ /^Z/ { exit 1 }'
}

staged_git() {
  /bin/bash -c 'export OWNER_PID=$$; exec "$FIXTURE_NODE" "$ENTRY" "$@"' fixture "${OWNER_MODE:---git}" "$@"
}

run_case() {
  local expected="$1" seconds="$2" operation="$3" status=0
  rm -f "$root/pid" "$root/draining-pid"
  staged_git "$seconds" fixture "$operation" \
    <<< "stdin must not reach Git" || status=$?
  case "$operation" in
    timeout|signal|linger|cancel-during-drain) assert_settled "$root/pid" ;;
  esac
  if [[ "$operation" == cancel-during-drain ]]; then assert_settled "$root/draining-pid"; fi
  if [[ "$status" != "$expected" ]]; then
    echo "$operation returned $status, expected $expected" >&2
    return 1
  fi
  if [[ "$operation" == linger ]]; then [[ "$(cat "$root/drained")" == settled ]]; fi
  if [[ "${OWNER_MODE:---git}" == --checkout-git ]]; then
    [[ -f "$LOCKS/existing.lock" && ! -e "$LOCKS/new.lock" ]]
  fi
  printf '%s: %s\n' "$operation" "$status"
}

run_case 0 0 probe
NODE_OPTIONS="--require \"$root/pinned-action/scripts/pr-lib/dependency-lifetime-inherit.cjs\"" run_case 0 0 probe
run_case 42 0 error
[[ -f "$LOCKS/new.lock" ]]
rm -- "$LOCKS/new.lock"
OWNER_MODE=--checkout-git run_case 42 0 error
OWNER_MODE=--checkout-git run_case 124 2 timeout
OWNER_MODE=--checkout-git run_case 143 0 signal
run_case 0 2 linger
OWNER_MODE=--checkout-git run_case 143 2 cancel-during-drain

if [[ "$RUNNER_OS" == Linux ]]; then
  lock_component="$(printf '\377')"
else
  lock_component="$(printf '\303\251')"
fi
"$FIXTURE_GIT" check-ref-format "refs/heads/$lock_component/raw"
printf '%s\n' "$lock_component" > "$root/lock-component"
mkdir "$LOCKS/$lock_component"
: > "$LOCKS/$lock_component/existing-$lock_component.lock"
OWNER_MODE=--checkout-git run_case 42 0 raw-error
[[ -f "$LOCKS/$lock_component/existing-$lock_component.lock" ]]
[[ ! -e "$LOCKS/$lock_component/new-$lock_component.lock" ]]

printf '%s\n' "$workflow" > "$root/external-shallow"
ln -s "$root/external-shallow" "$target/.git/shallow"
status=0
GIT_LAUNCH_WITNESS="$root/launch-witness" OWNER_MODE=--checkout-git \
  staged_git 0 rev-parse --absolute-git-dir 2> "$root/admission.err" || status=$?
[[ "$status" == 125 && ! -e "$root/launch-witness" ]]
admission_diagnostic="$(cat "$root/admission.err")"
[[ "$admission_diagnostic" == *"exclusive access"* && "$admission_diagnostic" == *"Use plain --git"* ]]
GIT_LAUNCH_WITNESS="$root/launch-witness" staged_git 0 rev-parse --absolute-git-dir > /dev/null
[[ -f "$root/launch-witness" && -L "$target/.git/shallow" ]]
[[ "$(cat "$root/external-shallow")" == "$workflow" ]]
rm -- "$target/.git/shallow"

# Real upload-pack and cat-file need no credentials. The repeated byte range
# includes NUL and invalid UTF-8 and crosses pipe buffers on either stream.
"$FIXTURE_NODE" -e '
  const bytes = Buffer.alloc(1024 * 1024 + 503);
  for (let i = 0; i < bytes.length; i++) bytes[i] = i % 256;
  process.stdout.write(bytes);
' > transport.bin
"$FIXTURE_GIT" add transport.bin
"$FIXTURE_GIT" -c user.name=Fixture -c user.email=fixture@example.invalid commit -qm transport
oid="$("$FIXTURE_GIT" rev-parse HEAD)"
"$FIXTURE_GIT" init -q --bare --template= "$root/origin.git"
"$FIXTURE_GIT" push -q "$root/origin.git" HEAD:refs/heads/fixture
remote="$("$FIXTURE_NODE" -e 'console.log(require("node:url").pathToFileURL(process.argv[1]).href)' "$root/origin.git")"
fetch=(-c protocol.version=2 fetch --no-tags --depth=1 "$remote" +refs/heads/fixture:refs/remotes/origin/fixture)
for dir in direct staged; do "$FIXTURE_GIT" init -q --template= "$root/$dir"; done
"$FIXTURE_GIT" -C "$root/direct" "${fetch[@]}" > "$root/direct.out" 2> "$root/direct.err"
cd "$root/staged"
staged_git 10 "${fetch[@]}" > "$root/staged.out" 2> "$root/staged.err"
cmp "$root/direct.out" "$root/staged.out"
cmp "$root/direct.err" "$root/staged.err"
[[ "$("$FIXTURE_GIT" rev-parse refs/remotes/origin/fixture)" == "$oid" ]]
[[ "$("$FIXTURE_GIT" rev-parse --is-shallow-repository)" == true ]]
staged_git 10 cat-file blob FETCH_HEAD:transport.bin > "$root/staged.out" 2> "$root/staged.err"
cmp "$target/transport.bin" "$root/staged.out"
[[ ! -s "$root/staged.err" ]]
staged_git 10 -c 'alias.side=!git cat-file blob FETCH_HEAD:transport.bin >&2' side > "$root/staged.out" 2> "$root/staged.err"
cmp "$target/transport.bin" "$root/staged.err"
[[ ! -s "$root/staged.out" ]]

"$FIXTURE_GIT" -C "$target" worktree add -q --detach "$root/linked"
for checkout in "$target" "$root/linked"; do
  status=0
  (cd "$checkout" && OWNER_MODE=--checkout-git staged_git 0 status) || status=$?
  [[ "$status" == 125 ]]
done
[[ -f "$LOCKS/existing.lock" ]]

for redirect in "GIT_DIR=$root/direct/.git" "GIT_OBJECT_DIRECTORY=$root/direct/.git/objects"; do
  status=0
  (export "${redirect:?}"; OWNER_MODE=--checkout-git staged_git 0 status) || status=$?
  [[ "$status" == 125 ]]
done
