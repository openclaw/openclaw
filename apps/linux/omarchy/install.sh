#!/usr/bin/env bash
set -euo pipefail

plugin_id=openclaw.desktop
source_dir=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)
config_dir=${XDG_CONFIG_HOME:-"$HOME/.config"}/omarchy
plugin_dir=$config_dir/plugins/$plugin_id
for command in omarchy omarchy-shell; do
  command -v "$command" >/dev/null || { echo "Missing $command. Install Omarchy 4 first." >&2; exit 1; }
done
omarchy plugin validate "$source_dir"
mkdir -p -- "$config_dir/plugins"
# Concurrent installs share the directory lock without adding a marker to the
# plugin registry. Staging lives outside the registry on the same filesystem.
exec {lock}<"$config_dir"
flock --exclusive "$lock"
if [[ -L $plugin_dir || ( -e $plugin_dir && ! -d $plugin_dir ) ]]; then
  echo "The OpenClaw plugin destination must be a regular directory." >&2
  exit 1
fi
stage=$(mktemp -d -- "$config_dir/.openclaw-panel.XXXXXXXX")
trap 'rm -rf -- "$stage"' EXIT
candidate=$stage/plugin
files=(manifest.json Panel.qml Service.qml CritterIcon.qml README.md)
if [[ -d $plugin_dir ]]; then
  # The directory's mode and ACL protect any accompanying user files. Clone
  # those attributes along with the files, then replace only the managed entries.
  cp -a -- "$plugin_dir" "$candidate"
  chmod u+rwx "$candidate"
  for file in "${files[@]}" openclaw-panel bridge.py; do
    if [[ -e $candidate/$file || -L $candidate/$file ]]; then rm -- "$candidate/$file"; fi
  done
else
  mkdir -- "$candidate"
fi
for file in "${files[@]}"; do
  install -m 644 -- "$source_dir/$file" "$candidate/$file"
done
"$source_dir/build-worker.sh" "$candidate/openclaw-panel"
chmod 755 "$candidate/openclaw-panel"
[[ ! -d $plugin_dir ]] || chmod --reference="$plugin_dir" "$candidate"
omarchy plugin validate "$candidate"

changed=false
for file in "${files[@]}" openclaw-panel; do
  if ! cmp -s -- "$candidate/$file" "$plugin_dir/$file"; then changed=true; break; fi
done
[[ -x $plugin_dir/openclaw-panel && ! -e $plugin_dir/bridge.py ]] || changed=true
backup_dir=""
backup() {
  if [[ -z $backup_dir ]]; then
    mkdir -p -- "$config_dir/backups"
    backup_dir=$(mktemp -d -- "$config_dir/backups/openclaw-desktop.XXXXXXXX")
    echo "Previous files: $backup_dir"
  fi
  cp -a -- "$1" "$backup_dir/$2"
}
mode=create
if $changed; then
  cc -std=c11 -O2 -Wall -Wextra "$source_dir/publish-plugin.c" -o "$stage/publish"
  if [[ -d $plugin_dir ]]; then
    backup "$plugin_dir" plugin
    mode=exchange
  fi
fi
[[ ! -f $config_dir/shell.json ]] || backup "$config_dir/shell.json" shell.json
if $changed; then "$stage/publish" "$mode" "$candidate" "$plugin_dir"; fi
if ! omarchy-shell shell rescanPlugins >/dev/null || ! omarchy plugin enable "$plugin_id"; then
  if $changed; then
    if [[ $mode == exchange ]]; then
      "$stage/publish" exchange "$candidate" "$plugin_dir"
    else
      "$stage/publish" create "$plugin_dir" "$candidate"
    fi
    omarchy-shell shell rescanPlugins >/dev/null || true
  fi
  echo "Omarchy could not enable the plugin. Check the shell and its saved layout." >&2
  exit 1
fi
echo "Enabled OpenClaw. Open its monochrome icon in the Omarchy bar."
