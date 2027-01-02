#!/usr/bin/env bash
set -euo pipefail

source_root="$(cd "$(dirname "${BASH_SOURCE[0]}")/../../.." && pwd -P)"
action_dir="$source_root/.github/actions/setup-node-env"
preload="$source_root/scripts/pr-lib/dependency-lifetime-inherit.cjs"
root="$(mktemp -d)"
trap 'rm -rf -- "$root"' EXIT
sed -n '/^    - name: Install dependencies$/,/^    - name: /s/^      run: //p' "$action_dir/action.yml" > "$root/install-step.sh"
[[ -s "$root/install-step.sh" ]]
export GITHUB_ACTION_PATH="$action_dir"
mkdir "$root/bin" "$root/target" "$root/home"
export HOME="$root/home" GITHUB_WORKSPACE="$root/target" GITHUB_ENV="$root/environment"
NODE_BIN="$(dirname "$(command -v node)")"
export NODE_BIN FROZEN_LOCKFILE=true DEPENDENCY_CACHE=true DEPENDENCY_CACHE_HIT=false
export GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL=/dev/null GIT_TERMINAL_PROMPT=0 GIT_NO_LAZY_FETCH=1
export PNPM_CONFIG_STORE_DIR="$root/store"
QUALIFICATION_PNPM="$(command -v pnpm)"
export QUALIFICATION_PNPM
QUALIFICATION_GIT="$(command -v git)"
export QUALIFICATION_GIT QUALIFICATION_RESULT="$root/result"
cd "$GITHUB_WORKSPACE"
cat > package.json <<'JSON'
{"name":"verify-install-fixture","private":true,"version":"1.0.0","scripts":{"postinstall":"bash lifecycle.sh"}}
JSON
expected_pnpm="$(node -p 'require(process.argv[1]).packageManager.split("@")[1].split("+")[0]' "$source_root/package.json")"
[[ "$(pnpm --version)" == "$expected_pnpm" ]]
cat > lifecycle.sh <<'SH'
set -euo pipefail
git fixture-descriptors
echo "$$" > "$QUALIFICATION_RESULT.hook"
case "$QUALIFICATION_MODE" in
  changed) "$QUALIFICATION_GIT" checkout -q --detach "$QUALIFICATION_NEXT" ;;
  failure) exit 37 ;;
  timeout) sleep 60 ;;
esac
SH
cat > "$root/bin/pnpm" <<'SH'
#!/usr/bin/env bash
set -euo pipefail
if [[ "$1" == install && "$QUALIFICATION_MODE" == settlement ]]; then
  "$QUALIFICATION_PNPM" "$@"
  sleep 2 </dev/null >/dev/null 2>&1 &
  child=$!
  echo "$child" > "$QUALIFICATION_RESULT.child"
  kill -0 "$child"
  exit 0
fi
exec "$QUALIFICATION_PNPM" "$@"
SH
cat > "$root/bin/git-fixture-descriptors" <<'SH'
#!/usr/bin/env bash
set -euo pipefail
[[ /proc/self/fd/7 -ef "$OPENCLAW_PR_LIFETIME_FILE" ]]
[[ /proc/self/fd/10 -ef "$QUALIFICATION_ANCESTOR" ]]
SH
cat > "$root/bin/git" <<'SH'
#!/usr/bin/env bash
set -euo pipefail
if [[ "$1" == --no-lazy-fetch && "$2" == show-ref ]]; then
  if [[ "$QUALIFICATION_MODE" == settlement ]]; then
    pid="$(cat "$QUALIFICATION_RESULT.child")"
    [[ ! -e "/proc/$pid/stat" || "$(cut -d ' ' -f 3 "/proc/$pid/stat")" == Z ]]
  fi
  "$QUALIFICATION_GIT" fixture-descriptors
  echo observed > "$QUALIFICATION_RESULT.git"
fi
exec "$QUALIFICATION_GIT" "$@"
SH
chmod +x "$root/bin/pnpm" "$root/bin/git" "$root/bin/git-fixture-descriptors"
pnpm install --lockfile-only --offline --ignore-scripts
git init -qb main
git config maintenance.auto false
git config user.name Fixture
git config user.email fixture@example.invalid
git add .
git commit -qm first
expected="$(git rev-parse HEAD)"
git commit --allow-empty -qm second
QUALIFICATION_NEXT="$(git rev-parse HEAD)"
export QUALIFICATION_NEXT
git init -q --bare "$root/other.git"
printf '%s\n' "$PWD/.git/objects" > "$root/other.git/objects/info/alternates"
git --git-dir="$root/other.git" update-ref --no-deref HEAD "$expected"
git checkout -q --detach "$expected"
git update-ref refs/heads/retained "$expected"
printf 'retained lock\n' > .git/refs/heads/retained.lock
export OPENCLAW_PR_LIFETIME_FILE="$root/primary" QUALIFICATION_ANCESTOR="$root/ancestor"
export OPENCLAW_PR_LIFETIME_ANCESTORS
OPENCLAW_PR_LIFETIME_ANCESTORS="$(node -p 'JSON.stringify([{fd:10,path:process.env.QUALIFICATION_ANCESTOR}])')"
(umask 077 && touch "$OPENCLAW_PR_LIFETIME_FILE" "$QUALIFICATION_ANCESTOR")
exec 7<"$OPENCLAW_PR_LIFETIME_FILE" 10<"$QUALIFICATION_ANCESTOR"
cp "$preload" "$root/inherited-preload.cjs"

for mode in unchanged preloaded settlement changed overridden missing failure timeout; do
  export QUALIFICATION_MODE="$mode"
  "$QUALIFICATION_GIT" checkout -q --detach "$expected"
  rm -f "$QUALIFICATION_RESULT.hook" "$QUALIFICATION_RESULT.git" "$GITHUB_ENV"
  unset GIT_DIR
  deadline=40
  expected_status=0
  options=""
  case "$mode" in
    preloaded) options="--require $root/inherited-preload.cjs" ;;
    changed|failure) expected_status=1 ;;
    overridden)
      "$QUALIFICATION_GIT" checkout -q --detach "$QUALIFICATION_NEXT"
      export GIT_DIR="$root/other.git"
      expected_status=1
      ;;
    missing)
      object=".git/objects/${expected:0:2}/${expected:2}"
      mv "$object" "$root/retained-commit"
      expected_status=128
      ;;
    timeout) expected_status=124; deadline=8 ;;
  esac
  status=0
  PATH="$root/bin:$PATH" NODE_OPTIONS="$options" EXPECTED_HEAD="$expected" \
    timeout --foreground --kill-after=10 "$deadline" bash -e -o pipefail "$root/install-step.sh" || status=$?
  unset GIT_DIR
  if [[ "$mode" == missing ]]; then mv "$root/retained-commit" "$object"; fi
  [[ "$status" == "$expected_status" && -s "$QUALIFICATION_RESULT.hook" ]]
  case "$mode" in
    failure|timeout) [[ ! -e "$QUALIFICATION_RESULT.git" && ! -e "$GITHUB_ENV" ]] ;;
    *)
      [[ -s "$QUALIFICATION_RESULT.git" ]]
      grep -Fxq OPENCLAW_BUILD_ALL_NO_PNPM=1 "$GITHUB_ENV"
      grep -Fxq pnpm_config_verify_deps_before_run=false "$GITHUB_ENV"
      ;;
  esac
  hook_pid="$(cat "$QUALIFICATION_RESULT.hook")"
  [[ ! -e "/proc/$hook_pid/stat" || "$(cut -d ' ' -f 3 "/proc/$hook_pid/stat")" == Z ]]
  [[ "$(cat .git/refs/heads/retained.lock)" == 'retained lock' ]]
  [[ "$("$QUALIFICATION_GIT" rev-parse refs/heads/retained)" == "$expected" ]]
  echo "$mode: exit $status"
done
