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
export PATH="$FIXTURE_PATH"
if [[ "${!#}" == cancel-during-drain ]]; then
  # The deadline sends the first TERM to this group. Keep its leader alive until
  # escalation so the parent receives cancellation while it still owns cleanup.
  trap 'printf "%s\n" "$$" > "$ROOT/draining-pid"; kill -TERM "$OWNER_PID"; exec sleep 12' TERM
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
  error) exit 42 ;;
  timeout|signal|cancel-during-drain)
    printf '%s\n' "$$" > "$ROOT/pid"
    if [[ "$1" == signal ]]; then kill -TERM "$OWNER_PID"; fi
    exec sleep 12 ;;
  linger)
    sleep 12 </dev/null >/dev/null 2>&1 &
    printf '%s\n' "$!" > "$ROOT/pid" ;;
esac
HELPER
chmod 700 "$root/bin/git" "$root/bin/git-fixture"
export ROOT="$root" FIXTURE_PATH="$PATH"
export PATH="$root/bin:$PATH"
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

run_case() {
  local expected="$1" seconds="$2" operation="$3" status=0
  rm -f "$root/pid" "$root/draining-pid"
  /bin/bash -c 'export OWNER_PID=$$; exec "$FIXTURE_NODE" "$ENTRY" --git "$@"' fixture \
    "$seconds" -c 'alias.fixture=!exec "$ROOT/bin/git-fixture"' fixture "$operation" \
    <<< "stdin must not reach Git" || status=$?
  case "$operation" in
    timeout|signal|linger|cancel-during-drain) assert_settled "$root/pid" ;;
  esac
  if [[ "$operation" == cancel-during-drain ]]; then assert_settled "$root/draining-pid"; fi
  if [[ "$status" != "$expected" ]]; then
    echo "$operation returned $status, expected $expected" >&2
    return 1
  fi
  printf '%s: %s\n' "$operation" "$status"
}

run_case 0 0 probe
NODE_OPTIONS="--require \"$root/pinned-action/scripts/pr-lib/dependency-lifetime-inherit.cjs\"" run_case 0 0 probe
run_case 42 0 error
run_case 124 2 timeout
run_case 143 0 signal
run_case 125 0 linger
run_case 143 2 cancel-during-drain
