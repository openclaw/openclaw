#!/usr/bin/env bash
set -euo pipefail

plugin_id=openclaw.desktop
source_dir=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)
config_dir=${XDG_CONFIG_HOME:-"$HOME/.config"}/omarchy
registry=$config_dir/plugins
registered=$registry/$plugin_id
for command in omarchy omarchy-shell; do
  command -v "$command" >/dev/null || { echo "Missing $command. Install Omarchy 4 first." >&2; exit 1; }
done
omarchy plugin validate "$source_dir"
created=false
plugin_dir=$registered
candidate=""
backup_dir=""
stage=""
installed=()
finish() {
  local status=$? restored=true i file
  trap - EXIT
  set +e
  if (( status != 0 && ${#installed[@]} )); then
    for ((i=${#installed[@]}-1; i>=0; i--)); do
      file=${installed[i]}
      if [[ -e $stage/prior/$file ]]; then
        mv -T -- "$stage/prior/$file" "$plugin_dir/$file" || restored=false
      else
        [[ ! -e $plugin_dir/$file ]] || rm -- "$plugin_dir/$file" || restored=false
      fi
    done
    omarchy-shell shell rescanPlugins >/dev/null || true
  fi
  [[ -z $candidate ]] || rm -r -- "$candidate"
  if $restored; then
    [[ -z $stage ]] || rm -r -- "$stage"
    if $created && (( status != 0 )); then rmdir -- "$plugin_dir" 2>/dev/null; fi
  else
    echo "Could not restore every managed file. Recovery copies: $stage/prior and $backup_dir" >&2
  fi
  exit "$status"
}
trap finish EXIT
# Omarchy recursively watches its registry. Build and validate before even
# creating a fresh registration, so a failed build cannot reload the shell.
build_parent=$(realpath -e -- "${TMPDIR:-/tmp}")
for path in "$registry" "$registered"; do
  watched=$(realpath -m -- "$path")
  if [[ $build_parent/ == "${watched%/}/"* ]]; then
    echo "Choose a TMPDIR outside the Omarchy plugin directory to build the panel." >&2
    exit 1
  fi
done
candidate=$(mktemp -d -- "$build_parent/openclaw-panel.XXXXXXXX")
files=(openclaw-panel CritterIcon.qml Panel.qml README.md Service.qml manifest.json)
for file in "${files[@]:1}"; do
  install -m 644 -- "$source_dir/$file" "$candidate/$file"
done
bash "$source_dir/build-worker.sh" "$candidate/openclaw-panel"
chmod 755 "$candidate/openclaw-panel"
omarchy plugin validate "$candidate"

mkdir -p -- "$registry"
exec {registry_lock}<"$registry"
flock --exclusive "$registry_lock"
if [[ ! -e $registered && ! -L $registered ]]; then
  mkdir -- "$registered"
  created=true
fi
if [[ ! -d $registered || $registered -ef $registry ]]; then
  echo "Expected an Omarchy plugin directory at $registered." >&2
  exit 1
fi
# Omarchy follows user plugin directory links. Keep that link and the target
# directory intact, even when the registry or the plugin is a separate mount.
plugin_dir=$(cd -P -- "$registered" && pwd)
exec {plugin_lock}<"$plugin_dir"
flock --exclusive "$plugin_lock"
for file in "${files[@]}" bridge.py; do
  if [[ -L $plugin_dir/$file || ( -e $plugin_dir/$file && ! -f $plugin_dir/$file ) ]]; then
    echo "Expected a regular managed file at $plugin_dir/$file." >&2
    exit 1
  fi
done
fresh=true
if [[ -e $plugin_dir/manifest.json ]]; then
  fresh=false
  jq -e --arg id "$plugin_id" '.id == $id' "$plugin_dir/manifest.json" >/dev/null || {
    echo "A different or unreadable plugin manifest already occupies $registered." >&2
    exit 1
  }
elif ! $created && [[ -n $(find "$plugin_dir" -mindepth 1 -maxdepth 1 -print -quit) ]]; then
  echo "The nonempty directory at $registered has no OpenClaw plugin manifest." >&2
  exit 1
fi

[[ $registered -ef /proc/$$/fd/$plugin_lock ]] || { echo "The registered plugin directory changed during installation." >&2; exit 1; }

matches_candidate() {
  local file=$1
  [[ -f $plugin_dir/$file && ! -L $plugin_dir/$file &&
    ( $file != openclaw-panel || -x $plugin_dir/$file ) ]] &&
    cmp -s -- "$candidate/$file" "$plugin_dir/$file"
}
changed=()
for file in "${files[@]}"; do
  if ! matches_candidate "$file"; then changed+=("$file"); fi
done
# Keep atomic renames on the target filesystem, including separately mounted
# plugin directories. Only validated final files enter the watched tree.
if (( ${#changed[@]} )); then
  stage=$(mktemp -d -- "$plugin_dir/.openclaw-panel.XXXXXXXX")
  mkdir -- "$stage/prior"
  for file in "${changed[@]}"; do
    cp -p -- "$candidate/$file" "$stage/$file"
  done
  [[ ! -e $stage/openclaw-panel || -x $stage/openclaw-panel ]] || {
    echo "Cannot execute the panel worker from $plugin_dir. Choose a plugin directory on a filesystem that permits execution." >&2
    exit 1
  }
fi
backup_plugin=false
if ! $created && (( ${#changed[@]} )); then backup_plugin=true; fi
if $backup_plugin || [[ -f $config_dir/shell.json ]]; then
  mkdir -p -- "$config_dir/backups"
  backup_dir=$(mktemp -d -- "$config_dir/backups/openclaw-desktop.XXXXXXXX")
  echo "Previous files: $backup_dir"
  [[ ! -f $config_dir/shell.json ]] || cp -a -- "$config_dir/shell.json" "$backup_dir/shell.json"
fi
if $backup_plugin; then
  mkdir -- "$backup_dir/plugin"
  for file in "${files[@]}" bridge.py; do
    [[ ! -f $plugin_dir/$file ]] || cp -a -- "$plugin_dir/$file" "$backup_dir/plugin/$file"
  done
fi
# The worker precedes its QML consumer; a fresh manifest is published last.
# Unmanaged files never leave the live directory, including concurrent writes.
for file in "${changed[@]}"; do
  [[ ! -f $plugin_dir/$file ]] || cp -a -- "$plugin_dir/$file" "$stage/prior/$file"
  installed+=("$file")
  mv -T -- "$stage/$file" "$plugin_dir/$file"
done
# Omarchy already validated the whole candidate. Check its publication without
# treating independent files in the operator's directory as part of our package.
for file in "${files[@]}"; do
  matches_candidate "$file" || { echo "Installed $file differs from the validated panel package." >&2; exit 1; }
done
# A running Omarchy shell can retain the prior Service.qml after a rescan.
# Its reconnect timer still needs the installed bridge.py until that shell exits.
omarchy-shell shell rescanPlugins >/dev/null
# The shell discovers new manifests asynchronously. Use Omarchy's own
# bounded plugin-add check before asking it to enable a fresh registration.
if $fresh; then
  for ((attempt=0; attempt<40; attempt++)); do
    if omarchy plugin list --json | jq -e --arg id "$plugin_id" 'any(.[]; .id == $id)' >/dev/null; then break; fi
    sleep 0.05
  done
  if (( attempt == 40 )); then
    echo "Omarchy did not discover $plugin_id after rescanning." >&2
    exit 1
  fi
fi
# Enabling can change placement. Finish every fallible file operation first.
if ! omarchy plugin enable "$plugin_id"; then
  # A lost IPC reply can follow a committed placement. Roll back only when
  # the registry confirms the plugin is disabled, and never repeat the write.
  state=$(omarchy plugin list --json | jq -er --arg id "$plugin_id" '
    map(select(.id == $id) | .enabled) |
    if . == [true] then "enabled" elif . == [false] then "disabled" else "unknown" end
  ') || state=unknown
  if [[ $state == disabled ]]; then
    echo "Omarchy reports $plugin_id is disabled. Restoring the previous installation." >&2
    exit 1
  fi
  installed=()
  created=false
  if [[ $state == enabled ]]; then
    echo "Omarchy confirms $plugin_id is enabled."
  else
    echo "Installed $plugin_id, but enablement is unknown. Check 'omarchy plugin list --json' when the shell is responding. If disabled, run 'omarchy plugin enable $plugin_id'." >&2
    exit 1
  fi
fi
