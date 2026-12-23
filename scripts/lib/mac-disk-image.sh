#!/bin/bash






disk_image_devices() {
  /usr/bin/python3 - "$1" "${2:-}" "${3:-}" <<'PY'
import os
import plistlib
import re
import subprocess
import sys

target = os.path.realpath(sys.argv[1])
selected_device = sys.argv[2]
expected_mount = os.path.realpath(sys.argv[3]) if sys.argv[3] else ""
info = subprocess.run(["hdiutil", "info", "-plist"], stdout=subprocess.PIPE)
if info.returncode:
    raise SystemExit(f"ERROR: hdiutil info failed with exit code {info.returncode}; cannot verify {target} is detached")
for image in plistlib.loads(info.stdout).get("images", []):
    image_path = image.get("image-path")
    # hdiutil reports the path as passed to attach; the first whole disk owns the image.
    if not image_path or os.path.realpath(image_path) != target:
        continue
    entities = image.get("system-entities", [])
    for entity in entities:
        device = entity.get("dev-entry", "")
        if re.fullmatch(r"/dev/disk[0-9]+", device):
            break
    else:
        raise SystemExit(f"ERROR: disk image has no whole-disk device: {image_path}")
    if selected_device and device != selected_device:
        continue
    if expected_mount:
        mounts = [
            os.path.realpath(entity["mount-point"])
            for entity in entities if entity.get("mount-point")
        ]
        if selected_device:
            if any(mount != expected_mount for mount in mounts):
                print(f"WARN: Leaving disk image mounted outside audit path: {image_path}", file=sys.stderr)
                continue
        elif expected_mount not in mounts:
            continue
    print(device)
PY
}


detach_disk_image() {
  local image="$1" selected_device="${2:-}" expected_mount="${3:-}"
  local force="${4:-}" devices device
  devices="$(disk_image_devices "$image" "$selected_device" "$expected_mount")" || return 1
  [[ -n "$devices" ]] || return 0
  while IFS= read -r device; do

    hdiutil detach -quiet "$device" >/dev/null 2>&1 || true
  done <<< "$devices"
  devices="$(disk_image_devices "$image" "$selected_device" "$expected_mount")" || return 1
  if [[ -n "$devices" && -n "$selected_device" && -n "$expected_mount" && "$force" == "--force" ]]; then
    echo "WARN: Forcing detach of disk image: $image" >&2
    while IFS= read -r device; do
      hdiutil detach "$device" -force >/dev/null || true
    done <<< "$devices"
    devices="$(disk_image_devices "$image" "$selected_device" "$expected_mount")" || return 1
  fi
  if [[ -n "$devices" ]]; then
    echo "ERROR: disk image $image is still attached; detach it with: hdiutil detach $(printf '%s' "$devices" | tr '\n' ' ')" >&2
    return 1
  fi
}
