#!/bin/bash

disk_image_devices() {
  local devices
  # hdiutil can return binary plists and non-JSON values. Publish the selection
  # only when both the producer and the native plist reader have succeeded.
  devices="$(
    set -o pipefail
    hdiutil info -plist | osascript -l JavaScript -e '
function selectDevices(images, args, cwd, readLink, warn) {
    function realpath(file) {
        // Walk the surviving prefix too. An audit directory can disappear before detach.
        const parts = [];
        const resolving = new Set();
        function append(path) {
            if (path.startsWith("/")) parts.length = 0;
            for (const part of path.split("/")) {
                if (!part || part === ".") continue;
                if (part === "..") {
                    parts.pop();
                    continue;
                }
                // A stale image can point into a link cycle. Keep the unresolved
                // component so unrelated images still participate in cleanup.
                const name = "/" + [...parts, part].join("/");
                const link = resolving.has(name) ? null : readLink(name);
                if (!link) {
                    parts.push(part);
                    continue;
                }
                resolving.add(name);
                append(link);
                resolving.delete(name);
            }
        }
        append(file.startsWith("/") ? file : cwd + "/" + file);
        return "/" + parts.join("/");
    }

    const [target, selected, mount] = args;
    const imagePath = realpath(target);
    const expected = mount && realpath(mount);
    const devices = [];
    for (const image of images) {
        const file = image["image-path"];
        if (!file || realpath(file) !== imagePath) continue;
        // The first whole disk owns the image. Later devices may be synthesized volumes.
        const entities = image["system-entities"] ?? [];
        const device = entities.map(e => e["dev-entry"]).find(d => typeof d === "string" && /^\/dev\/disk[0-9]+$/.test(d));
        if (!device) throw Error("disk image has no whole-disk device: " + file);
        if (selected && device !== selected) continue;
        if (expected) {
            const mounts = entities.map(e => e["mount-point"]).filter(Boolean).map(realpath);
            if (!selected && !mounts.includes(expected)) continue;
            // After a failed attach the mount can vanish. A different mount means the
            // device has been reused and even a forced cleanup must leave it alone.
            if (selected && mounts.some(m => m !== expected)) {
                warn("WARN: Leaving disk image mounted outside audit path: " + file);
                continue;
            }
        }
        devices.push(device);
    }
    return devices.join("\n");
}

function run(args) {
    const data = $.NSFileHandle.fileHandleWithStandardInput.readDataToEndOfFile;
    const plist = $.NSPropertyListSerialization.propertyListWithDataOptionsFormatError(data, 0, null, null);
    if (!plist.isKindOfClass?.($.NSDictionary)) throw Error("invalid hdiutil info property list");
    const images = ObjC.deepUnwrap(plist.objectForKey("images")) ?? [];
    if (!Array.isArray(images)) throw Error("invalid hdiutil image list");
    const fs = $.NSFileManager.defaultManager;
    const readLink = path => ObjC.unwrap(fs.destinationOfSymbolicLinkAtPathError(path, null));
    return selectDevices(images, args, ObjC.unwrap(fs.currentDirectoryPath), readLink, message => console.log(message));
}' -- "$1" "${2:-}" "${3:-}" || {
      local -a status=("${PIPESTATUS[@]}")
      if (( status[0] != 0 )); then
        echo "ERROR: hdiutil info failed with exit code ${status[0]}; cannot verify $1 is detached" >&2
      fi
      exit 1
    }
  )" || return 1
  [[ -z "$devices" ]] || printf '%s\n' "$devices"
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
