#!/usr/bin/env bash
# Exercise the user installer against a private shell layout and IPC endpoint.
set -euo pipefail

source_dir=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)
scratch=$(mktemp -d)
trap 'rm -r -- "$scratch"' EXIT
fixture_home="$scratch/panel user"
commands="$scratch/commands"
config_dir="$fixture_home/.config/omarchy"
plugin_dir="$config_dir/plugins/openclaw.desktop"
mkdir -p -- "$commands" "$config_dir"
cat > "$commands/omarchy" <<'SH'
#!/bin/sh
case "$1 $2" in
  'plugin validate')
    test -f "$3/manifest.json" && test -f "$3/Panel.qml" || exit 3
    if test -x "$3/openclaw-panel" && test -e "$HOME/reject-candidate"; then exit 4; fi
    if test -n "$OMARCHY_TEST_VALIDATOR"; then exec "$OMARCHY_TEST_VALIDATOR" "$3"; fi ;;
  'plugin enable') test "$3" = openclaw.desktop && test ! -e "$HOME/reject-enable" ;;
  *) exit 6 ;;
esac
SH
printf '%s\n' '#!/bin/sh' 'test "$*" = "shell rescanPlugins"' > "$commands/omarchy-shell"
chmod 755 "$commands/"*
printf '%s\n' '{"operatorPlacement":"left"}' > "$config_dir/shell.json"
cp -- "$config_dir/shell.json" "$scratch/layout"

run_install() {
  env -i HOME="$fixture_home" XDG_CONFIG_HOME="$fixture_home/.config" \
    OMARCHY_TEST_VALIDATOR="${OMARCHY_TEST_VALIDATOR:-}" PATH="$commands:/usr/bin:/bin" "$source_dir/install.sh"
}
expect_failure() {
  if run_install; then echo "Expected installer failure: $1" >&2; exit 1; fi
  test "$(stat -c %d:%i "$plugin_dir")" = "$old_inode"
  cmp "$plugin_dir/Service.qml" "$scratch/old-service"
  cmp "$plugin_dir/bridge.py" "$scratch/old-worker"
  cmp "$config_dir/shell.json" "$scratch/layout"
  test -z "$(find "$config_dir" -maxdepth 1 -name '.openclaw-panel.*' -print -quit)"
}

run_install
test -x "$plugin_dir/openclaw-panel"
if grep -iq python "$plugin_dir/Service.qml"; then exit 1; fi
cp -- "$plugin_dir/openclaw-panel" "$scratch/first-worker"
first_inode=$(stat -c %d:%i "$plugin_dir/openclaw-panel")
run_install
test "$(stat -c %d:%i "$plugin_dir/openclaw-panel")" = "$first_inode"

printf '%s\n' 'previous service' > "$scratch/old-service"
printf '%s\n' 'previous installed worker' > "$scratch/old-worker"
cp -- "$scratch/old-service" "$plugin_dir/Service.qml"
cp -- "$scratch/old-worker" "$plugin_dir/bridge.py"
printf '%s\n' retain > "$plugin_dir/local-note"
chmod 700 "$plugin_dir"
old_inode=$(stat -c %d:%i "$plugin_dir")
printf '%s\n' '#!/bin/sh' 'exit 2' > "$commands/c++"
chmod 755 "$commands/c++"
expect_failure compile
rm -- "$commands/c++"
touch "$fixture_home/reject-candidate"
expect_failure validation
rm -- "$fixture_home/reject-candidate"
touch "$fixture_home/reject-enable"
expect_failure enable
rm -- "$fixture_home/reject-enable"

run_install
cmp "$plugin_dir/openclaw-panel" "$scratch/first-worker"
test ! -e "$plugin_dir/bridge.py"
test "$(stat -c %a "$plugin_dir")" = 700
test "$(cat "$plugin_dir/local-note")" = retain
cmp "$config_dir/shell.json" "$scratch/layout"
found=false
for old in "$config_dir"/backups/*/plugin/bridge.py; do
  if cmp -s "$old" "$scratch/old-worker"; then found=true; break; fi
done
$found || { echo "Prior plugin backup missing." >&2; exit 1; }
echo "Panel install, idempotent reinstall, rollback and preserved upgrade passed."
