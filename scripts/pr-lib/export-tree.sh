#!/usr/bin/env bash
# The bootstrap invokes this helper in privileged mode on every Bash version.
if [[ ${OSTYPE:-} == darwin* && $BASH != /bin/bash ]] && ((BASH_VERSINFO[0] > 5 || (BASH_VERSINFO[0] == 5 && BASH_VERSINFO[1] >= 3))); then
  exec /bin/bash -p "$0" "$@"
fi

set -euo pipefail
git=("$1" -C "$2")
revision=$3
destination=$4
shift 4
case "$destination" in /*) ;; *) destination=$PWD/$destination ;; esac

absolute_command() {
  local executable
  executable=$(type -P "$1") || return 1
  case "$executable" in /*) ;; *) executable=$PWD/$executable ;; esac
  printf '%s' "$executable"
}

# Some mktemp implementations require a UTF-8 template. Resolve the tools in
# the caller's directory, then pass them ASCII names under the raw destination.
mktemp_binary=$(absolute_command mktemp)
rm_binary=$(absolute_command rm)
scratch_name=$(cd -- "$destination" && "$mktemp_binary" -d .pr-export.XXXXXXXX)
scratch=$destination/$scratch_name
trap '(cd -- "$destination" && "$rm_binary" -rf -- "$scratch_name")' EXIT
trap 'exit 129' HUP
trap 'exit 130' INT
trap 'exit 131' QUIT
trap 'exit 141' PIPE
trap 'exit 143' TERM

# Keep POSIX path bytes on the shell/Git boundary. Node's process.argv decodes
# invalid UTF-8 before application code can recover the original selector.
"${git[@]}" --literal-pathspecs ls-tree -r -z --full-tree "$revision" -- "$@" > "$scratch/list"
printf '%s\0' "$destination" "$@" > "$scratch/paths"

codec() {
  # Start both Node processes in the caller's directory for project-scoped
  # launchers. The destination and selectors arrive as raw bytes on FD 4.
  NODE_OPTIONS= NODE_PATH= node --input-type=module -e '
import {
  chmodSync, mkdirSync, readFileSync, readSync, symlinkSync, writeFileSync,
} from "node:fs";

// Latin-1 is a one-to-one view of bytes for record matching. Filesystem paths
// and link targets go back to the OS as buffers, without a UTF-8 round trip.
function records(fd) {
  const rows = readFileSync(fd).toString("latin1").split("\0");
  if (rows.pop() !== "") throw new Error("Incomplete export listing");
  return rows;
}
const [destination, ...selectors] = records(4);
const entries = records(5).map(row => {
  const match = /^(100644|100755|120000) blob ([a-f0-9]{40}|[a-f0-9]{64})\t(.+)$/s.exec(row);
  if (!match) throw new Error("Invalid export entry");
  const [, mode, oid, name] = match;
  if (name.split("/").some(part => !part || part === "." || part === "..")) {
    throw new Error("Invalid export path");
  }
  return { mode, oid, name };
});
if (process.argv[1] === "requests") {
  const names = new Set(entries.map(entry => entry.name));
  for (const selector of selectors) {
    if (!names.has(selector) && !entries.some(({ name }) => name.startsWith(selector + "/"))) {
      throw new Error("Missing export component: " + selector);
    }
  }
  writeFileSync(1, entries.map(({ oid }) => oid + "\n").join(""));
} else {
  const prefix = destination.endsWith("/") ? destination : destination + "/";
  const block = Buffer.allocUnsafe(64 * 1024);
  let offset = 0;
  let end = 0;
  function refill() {
    if (offset < end) return;
    end = readSync(0, block, 0, block.length, null);
    offset = 0;
    if (!end) throw new Error("Incomplete export blob");
  }
  function byte() {
    refill();
    return block[offset++];
  }
  for (const { mode, oid, name } of entries) {
    let header = "";
    for (let c = byte(); c !== 10; c = byte()) {
      if (header.length >= 96) throw new Error("Invalid export header");
      header += String.fromCharCode(c);
    }
    const fields = header.split(" ");
    const size = Number(fields[2]);
    if (fields.length !== 3 || fields[0] !== oid || fields[1] !== "blob" ||
        !/^\d+$/.test(fields[2]) || !Number.isSafeInteger(size)) {
      throw new Error("Unavailable export blob: " + name);
    }
    const data = Buffer.allocUnsafe(size);
    let written = 0;
    while (written < size) {
      refill();
      const length = Math.min(end - offset, size - written);
      block.copy(data, written, offset, offset + length);
      written += length;
      offset += length;
    }
    if (byte() !== 10) throw new Error("Incomplete export blob");
    const slash = name.lastIndexOf("/");
    const path = Buffer.from(prefix + name, "latin1");
    if (slash >= 0) mkdirSync(path.subarray(0, prefix.length + slash), { recursive: true });
    if (mode === "120000") {
      symlinkSync(data, path);
    } else {
      writeFileSync(path, data, { flag: "wx" });
      chmodSync(path, mode === "100755" ? 0o755 : 0o644);
    }
  }
}
' "$1"
}

codec requests 5< "$scratch/list" 4< "$scratch/paths" > "$scratch/requests"
# Regular-file stdin avoids a duplex-pipe stall. Only a local miss (or Git
# without --no-lazy-fetch) needs the selected-only index for batched hydration.
if ! "${git[@]}" --no-lazy-fetch cat-file '--batch-check=%(objectname)' --buffer < "$scratch/requests" 2>/dev/null | cmp -s /dev/fd/6 - 6< "$scratch/requests"; then
  GIT_INDEX_FILE="$scratch/index" "${git[@]}" update-index -z --index-info < "$scratch/list"
  GIT_INDEX_FILE="$scratch/index" "${git[@]}" write-tree > /dev/null
fi
"${git[@]}" cat-file --batch --buffer < "$scratch/requests" |
  codec export 5< "$scratch/list" 4< "$scratch/paths"
