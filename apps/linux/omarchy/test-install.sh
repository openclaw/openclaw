#!/usr/bin/env bash
# Exercise the user installer against a private shell layout and IPC endpoint.
set -euo pipefail

source_dir=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)
scratch=$(mktemp -d)
config_home=$(mktemp -d /dev/shm/openclaw-panel-config.XXXXXXXX)
trap 'rm -r -- "$scratch" "$config_home"' EXIT
fixture_home="$scratch/panel user"
commands="$scratch/commands"
config_dir="$config_home/omarchy"
plugin_dir="$config_dir/plugins/openclaw.desktop"
mkdir -p -- "$commands" "$config_dir" "$fixture_home" "$scratch/registry"
ln -s -- "$scratch/registry" "$config_dir/plugins"
cat > "$commands/omarchy" <<'SH'
#!/bin/sh
case "$1 $2" in
  'plugin validate')
    test -f "$3/manifest.json" && test -f "$3/Panel.qml" || exit 3
    if test -x "$3/openclaw-panel" && test -e "$HOME/reject-candidate"; then exit 4; fi
    if test -n "$OMARCHY_TEST_VALIDATOR"; then exec "$OMARCHY_TEST_VALIDATOR" "$3"; fi
    test -z "$(find "$3" -type l -print -quit)" ;;
  'plugin list')
    if test -s "$HOME/enable-called" && test -e "$HOME/reject-readback"; then exit 1; fi
    n=$(cat "$HOME/discovery-count")
    n=$((n+1))
    echo "$n" > "$HOME/discovery-count"
    if test -e "$HOME/unreadable-registry"; then exit 1; fi
    if test "$n" -lt 3 || test -e "$HOME/never-discover"; then echo '[]';
    else jq -c '[{id:"openclaw.desktop",enabled:.enabled}]' "$XDG_CONFIG_HOME/omarchy/shell.json"; fi ;;
  'plugin enable')
    echo enable >> "$HOME/enable-called"
    test "$(cat "$HOME/discovery-count")" -ge 3 || exit 8
    test "$3" = openclaw.desktop && test ! -e "$HOME/reject-enable" || exit 1
    layout=$XDG_CONFIG_HOME/omarchy/shell.json
    if jq -e '.enabled == false' "$layout" >/dev/null; then
      jq -c '.enabled = true' "$layout" > "$layout.new" && mv -- "$layout.new" "$layout"
    fi
    test ! -e "$HOME/lose-reply" ;;
  *) exit 6 ;;
esac
SH
cat > "$commands/omarchy-shell" <<'SH'
#!/bin/sh
test "$*" = "shell rescanPlugins" || exit 2
if test -e "$HOME/lose-rescan"; then
  if test -e "$XDG_CONFIG_HOME/omarchy/plugins/openclaw.desktop/openclaw-panel"; then
    echo published >> "$HOME/rescan-calls"
  else
    echo restored >> "$HOME/rescan-calls"
  fi
  exit 1
fi
SH
chmod 755 "$commands/"*
printf '%s\n' '{"operatorPlacement":"left","enabled":true}' > "$config_dir/shell.json"
cp -- "$config_dir/shell.json" "$scratch/layout"

run_install() {
  env -i HOME="$fixture_home" XDG_CONFIG_HOME="${1:-$config_home}" \
    OMARCHY_TEST_VALIDATOR="${OMARCHY_TEST_VALIDATOR:-}" PATH="$commands:/usr/bin:/bin" bash "${2:-$source_dir}/install.sh"
}
expect_failure() {
  if run_install; then echo "Expected installer failure: $1" >&2; exit 1; fi
  test "$(stat -Lc %d:%i "$plugin_dir")" = "$old_inode"
  test "$(stat -c %d:%i "$plugin_dir")" = "$link_inode"
  cmp "$plugin_dir/Service.qml" "$scratch/old-service"
  cmp "$plugin_dir/bridge.py" "$scratch/old-worker"
  test ! -e "$plugin_dir/openclaw-panel"
  cmp "$config_dir/shell.json" "$scratch/layout"
  test -z "$(find -H "$plugin_dir" -maxdepth 1 -name '.openclaw-panel.*' -print -quit)"
}

expect_quiet_refusal() (
  marker=$1/.test-install-watch-finished
  LC_ALL=C stdbuf -oL inotifywait -m -r -e close_write,create,delete,move --format '%w%f' "$1" \
    > "$scratch/watch-events" 2> "$scratch/watch-status" &
  watcher=$!
  trap 'kill "$watcher" 2>/dev/null || true; wait "$watcher" 2>/dev/null || true' EXIT
  for ((i=0; i<100; i++)); do
    if grep -q 'Watches established' "$scratch/watch-status"; then break; fi
    sleep 0.02
  done
  grep -q 'Watches established' "$scratch/watch-status"
  if run_install "${2:-$config_home}"; then echo "Expected installer refusal." >&2; exit 1; fi
  # Wait for the watcher to flush every earlier event before testing silence.
  touch "$marker"
  for ((i=0; i<100; i++)); do
    if grep -Fxq -- "$marker" "$scratch/watch-events"; then break; fi
    sleep 0.02
  done
  grep -Fxq -- "$marker" "$scratch/watch-events"
  if grep -Fvx -- "$marker" "$scratch/watch-events"; then exit 1; fi
  rm -- "$marker"
)

printf '%s\n' '#!/bin/sh' 'exit 2' > "$commands/make"
chmod 755 "$commands/make"
expect_quiet_refusal "$scratch/registry"
test ! -e "$plugin_dir"
rm -- "$commands/make"
echo 0 > "$fixture_home/discovery-count"
# The documented Bash entry point only needs to read the checkout. Exercise
# the real build with the source in /dev/shm, normally mounted noexec on Linux.
cp -a -- "$source_dir" "$config_home/source"
touch "$fixture_home/lose-rescan"
run_install "$config_home" "$config_home/source"
test "$(cat "$fixture_home/rescan-calls")" = published
test "$(cat "$fixture_home/discovery-count")" = 3
test -x "$plugin_dir/openclaw-panel"
test ! -e "$plugin_dir/bridge.py"
if grep -iq python "$plugin_dir/Service.qml"; then exit 1; fi
cp -- "$plugin_dir/openclaw-panel" "$fixture_home/first-worker"
# The first install used the real compiler. Reuse that native payload while
# exercising the publication, validation and rollback decisions below.
cat > "$commands/make" <<'SH'
#!/usr/bin/env bash
set -eu
[[ ! -e $HOME/reject-build ]] || exit 2
if [[ -e $HOME/change-during-build ]]; then
  live="$XDG_CONFIG_HOME/omarchy/plugins/openclaw.desktop"
  printf '%s\n' updated > "$live/local-note"
  printf '%s\n' created > "$live/new-note"
fi
install -m 755 -- "$HOME/first-worker" openclaw-panel
SH
chmod 755 "$commands/make"
touch "$fixture_home/never-discover"
rm -- "$fixture_home/enable-called"
: > "$fixture_home/rescan-calls"
echo 0 > "$fixture_home/discovery-count"
if run_install "$scratch/undiscovered"; then echo "Expected discovery timeout." >&2; exit 1; fi
test "$(cat "$fixture_home/discovery-count")" = 40
test ! -e "$fixture_home/enable-called"
test ! -e "$scratch/undiscovered/omarchy/plugins/openclaw.desktop"
diff -u <(printf '%s\n' published restored) "$fixture_home/rescan-calls"
rm -- "$fixture_home/never-discover"
for kind in fresh upgrade; do
  uncertain=$scratch/uncertain-$kind
  mkdir -p -- "$uncertain/omarchy"
  cp -- "$scratch/layout" "$uncertain/omarchy/shell.json"
  dest=$uncertain/omarchy/plugins/openclaw.desktop
  if [[ $kind == upgrade ]]; then
    mkdir -p -- "$dest"
    cp -a -- "$plugin_dir/." "$dest/"
    echo previous > "$dest/Service.qml"
  fi
  : > "$fixture_home/rescan-calls"
  touch "$fixture_home/unreadable-registry"
  if run_install "$uncertain" > "$scratch/uncertain-log" 2>&1; then exit 1; fi
  grep -Fq "discovery is unknown. Check 'omarchy plugin list --json'" "$scratch/uncertain-log"
  test "$(cat "$fixture_home/rescan-calls")" = published
  test ! -e "$fixture_home/enable-called"
  cmp "$dest/Service.qml" "$source_dir/Service.qml"
  test -x "$dest/openclaw-panel"
  cmp "$uncertain/omarchy/shell.json" "$scratch/layout"
  rm -- "$fixture_home/unreadable-registry"
done
rm -- "$fixture_home/lose-rescan"
for readback in enabled unknown; do
  attempt_config=$scratch/readback-$readback
  mkdir -p "$attempt_config/omarchy"
  printf '%s\n' '{"operatorPlacement":"right","enabled":false}' > "$attempt_config/omarchy/shell.json"
  : > "$fixture_home/enable-called"
  echo 0 > "$fixture_home/discovery-count"
  touch "$fixture_home/lose-reply"
  if [[ $readback == unknown ]]; then touch "$fixture_home/reject-readback"; fi
  result=0
  run_install "$attempt_config" > "$scratch/readback-log" 2>&1 || result=$?
  if [[ $readback == enabled ]]; then
    test "$result" = 0
    grep -q 'Omarchy confirms openclaw.desktop is enabled' "$scratch/readback-log"
  else
    test "$result" = 1
    grep -q "enablement is unknown. Check 'omarchy plugin list --json'" "$scratch/readback-log"
    rm -- "$fixture_home/reject-readback"
  fi
  test "$(wc -l < "$fixture_home/enable-called")" -eq 1
  jq -e '.operatorPlacement == "right" and .enabled' "$attempt_config/omarchy/shell.json" >/dev/null
  test -x "$attempt_config/omarchy/plugins/openclaw.desktop/openclaw-panel"
  rm -- "$fixture_home/lose-reply"
done
first_inode=$(stat -c %d:%i "$plugin_dir/openclaw-panel")
run_install
test "$(stat -c %d:%i "$plugin_dir/openclaw-panel")" = "$first_inode"

printf '%s\n' 'previous service' > "$scratch/old-service"
printf '%s\n' 'previous installed worker' > "$scratch/old-worker"
mv -- "$plugin_dir" "$scratch/operator plugin"
ln -s -- "$scratch/operator plugin" "$plugin_dir"
link_inode=$(stat -c %d:%i "$plugin_dir")
cp -- "$scratch/old-service" "$plugin_dir/Service.qml"
cp -- "$scratch/old-worker" "$plugin_dir/bridge.py"
printf '%s\n' retain > "$plugin_dir/local-note"
chmod 700 "$plugin_dir"
old_inode=$(stat -Lc %d:%i "$plugin_dir")
rm -- "$plugin_dir/openclaw-panel"
touch "$fixture_home/reject-build"
expect_quiet_refusal "$(realpath "$plugin_dir")"
expect_failure compile
rm -- "$fixture_home/reject-build"
touch "$fixture_home/reject-candidate"
expect_failure validation
rm -- "$fixture_home/reject-candidate"
cat > "$commands/mv" <<'SH'
#!/usr/bin/env bash
if [[ -e $HOME/damage-publication && $3 == */.openclaw-panel.*/Service.qml && $3 != */prior/Service.qml ]]; then
  echo incomplete > "$3"
fi
exec /usr/bin/mv "$@"
SH
chmod 755 "$commands/mv"
for enabled in false true; do
  printf '{"operatorPlacement":"left","enabled":%s}\n' "$enabled" > "$config_dir/shell.json"
  cp -- "$config_dir/shell.json" "$scratch/layout"
  touch "$fixture_home/damage-publication"
  expect_failure publication 2> "$scratch/publication-log"
  grep -Fq 'Installed Service.qml differs from the validated panel package' "$scratch/publication-log"
  rm -- "$fixture_home/damage-publication"
  if [[ $enabled == false ]]; then
    touch "$fixture_home/reject-enable"
    expect_failure enable
    rm -- "$fixture_home/reject-enable"
  fi
done

# A script-based installation on a noexec mount must survive a refused upgrade.
if [[ ,$(findmnt -n -o OPTIONS -T "$config_home"), == *,noexec,* ]]; then
  noexec_config=$config_home/noexec
  noexec_plugin=$noexec_config/omarchy/plugins/openclaw.desktop
  mkdir -p -- "$noexec_plugin"
  cp -a -- "$plugin_dir/." "$noexec_plugin/"
  cp -- "$scratch/layout" "$noexec_config/omarchy/shell.json"
  expect_quiet_refusal "$noexec_plugin" "$noexec_config" > "$scratch/noexec.log" 2>&1
  grep -Fq 'Cannot execute the panel worker' "$scratch/noexec.log"
  diff -r -- "$plugin_dir/" "$noexec_plugin/"
  cmp "$noexec_config/omarchy/shell.json" "$scratch/layout"
  test ! -e "$noexec_config/omarchy/backups"
  fresh_config=$config_home/fresh-noexec
  mkdir -- "$fresh_config"
  expect_quiet_refusal "$fresh_config" "$fresh_config" > "$scratch/noexec.log" 2>&1
  grep -Fq 'Cannot execute the panel worker' "$scratch/noexec.log"
  test ! -e "$fresh_config/omarchy"
  linked_config=$scratch/noexec-link
  mkdir -p -- "$linked_config/omarchy/plugins"
  ln -s -- "$noexec_plugin" "$linked_config/omarchy/plugins/openclaw.desktop"
  expect_quiet_refusal "$noexec_plugin" "$linked_config" > "$scratch/noexec.log" 2>&1
  grep -Fq 'Cannot execute the panel worker' "$scratch/noexec.log"
  test -L "$linked_config/omarchy/plugins/openclaw.desktop"
  diff -r -- "$plugin_dir/" "$noexec_plugin/"
else
  echo "Skipped noexec upgrade check because /dev/shm permits execution."
fi

# The operator can edit the live directory while the compiler runs. Its
# unrelated files and open handles must refer to the same entries afterwards.
local_inode=$(stat -c %d:%i "$plugin_dir/local-note")
ln -s -- "$plugin_dir/local-note" "$plugin_dir/note-link"
note_link_inode=$(stat -c %d:%i "$plugin_dir/note-link")
legacy_inode=$(stat -c %d:%i "$plugin_dir/bridge.py")
touch "$fixture_home/change-during-build"
# A previous placement survives an unacknowledged enable on upgrade too.
touch "$fixture_home/lose-reply"
: > "$fixture_home/enable-called"
run_install > "$scratch/upgrade-result"
grep -q 'Omarchy confirms openclaw.desktop is enabled' "$scratch/upgrade-result"
test "$(wc -l < "$fixture_home/enable-called")" -eq 1
cmp "$plugin_dir/openclaw-panel" "$fixture_home/first-worker"
cmp "$plugin_dir/bridge.py" "$scratch/old-worker"
test "$(stat -c %d:%i "$plugin_dir/bridge.py")" = "$legacy_inode"
test "$(stat -c %d:%i "$plugin_dir/note-link")" = "$note_link_inode"
test "$(readlink "$plugin_dir/note-link")" = "$plugin_dir/local-note"
test "$(stat -Lc %a "$plugin_dir")" = 700
test "$(stat -Lc %d:%i "$plugin_dir")" = "$old_inode"
test "$(stat -c %d:%i "$plugin_dir")" = "$link_inode"
test "$(stat -c %d:%i "$plugin_dir/local-note")" = "$local_inode"
test "$(cat "$plugin_dir/local-note")" = updated
test "$(cat "$plugin_dir/new-note")" = created
cmp "$config_dir/shell.json" "$scratch/layout"

reported_backup() {
  local path
  path=$(sed -n 's/^Previous files: //p' "$1")
  [[ -d $path && ${path%/*} == "$2/backups" ]] || { echo "Missing backup in $2: $path" >&2; return 1; }
  printf '%s\n' "$path"
}
upgrade_backup=$(reported_backup "$scratch/upgrade-result" "$config_dir")
cmp "$upgrade_backup/plugin/bridge.py" "$scratch/old-worker"

rm -- "$fixture_home/change-during-build" "$fixture_home/lose-reply"
backup_home="$scratch/config with spaces"
backup_config="$backup_home/omarchy"
registry="$backup_config/plugins"
widget="$registry/openclaw.desktop"
neighbor="$registry/other.widget"
expected="$scratch/expected-backups"
mkdir -p -- "$widget/local" "$neighbor" "$expected" "$scratch/original/plugin"
printf '%s\n' '{"id":"openclaw.desktop","version":"0.9.0"}' > "$widget/manifest.json"
cp -- "$scratch/old-service" "$widget/Service.qml"
cp -- "$scratch/old-worker" "$widget/bridge.py"
cp -- "$widget/"{manifest.json,Service.qml,bridge.py} "$scratch/original/plugin/"
printf '%s\n' '{ "operatorPlacement": "left", "enabled": false }' > "$scratch/original/shell.json"
cp -- "$scratch/original/shell.json" "$backup_config/shell.json"
printf '%s\n' custom > "$widget/local/custom.qml"
printf '%s\n' 'other widget' > "$neighbor/Panel.qml"
cp -a -- "$widget/local" "$neighbor" "$scratch/"

run_install "$backup_home" > "$scratch/replacement-result"
first=$(reported_backup "$scratch/replacement-result" "$backup_config")
mv -- "$scratch/original" "$expected/${first##*/}"
diff -r --no-dereference -- "$expected" "$backup_config/backups"
cmp "$backup_config/shell.json" "$scratch/layout"
cmp "$widget/manifest.json" "$source_dir/manifest.json"

run_install "$backup_home" > "$scratch/reinstall-result"
second=$(reported_backup "$scratch/reinstall-result" "$backup_config")
test "$second" != "$first"
mkdir -- "$expected/${second##*/}"
cp -- "$scratch/layout" "$expected/${second##*/}/shell.json"
diff -r --no-dereference -- "$expected" "$backup_config/backups"
cmp "$backup_config/shell.json" "$scratch/layout"
diff -r --no-dereference -- "$scratch/local" "$widget/local"
diff -r --no-dereference -- "$scratch/other.widget" "$neighbor"
echo "Panel install, idempotent reinstall, rollback and preserved upgrade passed."
