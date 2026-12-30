import { parseDirectoryEntries } from "../../infra/directory-entries.js";
import { SANDBOX_PINNED_MUTATION_PYTHON_CANDIDATES } from "./fs-bridge-mutation-helper.js";
import type { AdmittedDirectoryEntry } from "./fs-bridge.types.js";

// Guest script for bound directory enumeration. Ancestors are opened with
// O_PATH when available (or traversed with chdir on guests without O_PATH), so
// execute-only/search-only ancestors remain traversable. The final directory is
// opened read-only without following symlinks. Exit codes 41/42 distinguish a
// changed directory from an unreadable one without exposing guest stderr.
export const ADMITTED_DIRECTORY_PYTHON = `# openclaw-admitted-directory-listing
import errno, json, os, stat, sys

root = sys.argv[1]
relative = sys.argv[2]
expected = sys.argv[3]
o_path = getattr(os, "O_PATH", None)
dir_flags = os.O_RDONLY | getattr(os, "O_DIRECTORY", 0) | getattr(os, "O_NOFOLLOW", 0)
path_flags = (o_path if o_path is not None else os.O_RDONLY) | getattr(os, "O_DIRECTORY", 0) | getattr(os, "O_NOFOLLOW", 0)
segments = [segment for segment in relative.split("/") if segment and segment != "."]

def owned_stage(fd, name):
    child = os.open(name, path_flags, dir_fd=fd)
    try:
        try:
            owner_stat = os.stat(".openclaw-mirror-owner", dir_fd=child, follow_symlinks=False)
            if not stat.S_ISDIR(owner_stat.st_mode):
                return False
            owner = os.open(".openclaw-mirror-owner", path_flags, dir_fd=child)
            try:
                marker = os.stat(".git", dir_fd=owner, follow_symlinks=False)
                return stat.S_ISREG(marker.st_mode) and marker.st_size == 0
            finally:
                os.close(owner)
        except FileNotFoundError:
            return False
    finally:
        os.close(child)

# ECMAScript WhiteSpace + LineTerminator, not Python's broader whitespace set.
js_trim = "".join(map(chr, (9, 10, 11, 12, 13, 32, 160, 0x1680, *range(0x2000, 0x200B), 0x2028, 0x2029, 0x202F, 0x205F, 0x3000, 0xFEFF)))
def list_fd(fd):
    rules = json.loads(sys.argv[5]) if sys.argv[4:5] == ["mirror"] else None
    entries = []
    for name in os.listdir(fd):
        if rules is not None and name not in rules.get("preserveNames", []):
            key = name.strip(js_trim).lower() if rules.get("trimNames") else name.lower()
            if key in rules.get("excludedNames", []):
                continue
        entry_stat = os.stat(name, dir_fd=fd, follow_symlinks=False)
        if rules is not None:
            if stat.S_ISDIR(entry_stat.st_mode):
                if owned_stage(fd, name):
                    continue
            elif not stat.S_ISREG(entry_stat.st_mode):
                continue
        entries.append({
            "name": name,
            "isDirectory": stat.S_ISDIR(entry_stat.st_mode),
            "isFile": stat.S_ISREG(entry_stat.st_mode),
        })
    return entries

def list_directory():
    if o_path is not None and os.path.exists("/proc/self/fd"):
        parent = None
        try:
            if segments:
                parent = os.open(root, path_flags)
                for segment in segments[:-1]:
                    next_fd = os.open(segment, path_flags, dir_fd=parent)
                    os.close(parent)
                    parent = next_fd
                fd = os.open(segments[-1], dir_flags, dir_fd=parent)
                os.close(parent)
                parent = None
            else:
                fd = os.open(root, dir_flags)
            try:
                entered = os.path.realpath("/proc/self/fd/%d" % fd)
                if entered != expected:
                    raise OSError(errno.ENOTDIR, "directory changed")
                return list_fd(fd)
            finally:
                os.close(fd)
        finally:
            if parent is not None:
                os.close(parent)
    os.chdir(root)
    for segment in segments:
        entry_stat = os.lstat(segment)
        if stat.S_ISLNK(entry_stat.st_mode) or not stat.S_ISDIR(entry_stat.st_mode):
            raise OSError(errno.ENOTDIR, "directory changed")
        os.chdir(segment)
    if os.path.realpath(".") != expected:
        raise OSError(errno.ENOTDIR, "directory changed")
    fd = os.open(".", dir_flags)
    try:
        return list_fd(fd)
    finally:
        os.close(fd)

try:
    entries = list_directory()
    print(json.dumps(entries))
except OSError as error:
    if error.errno == errno.ENOENT:
        print("directory-missing", file=sys.stderr)
        sys.exit(43)
    if error.errno in (errno.ENOTDIR, errno.ELOOP):
        print("directory-changed", file=sys.stderr)
        sys.exit(41)
    if error.errno in (errno.EACCES, errno.EPERM):
        print("directory-unreadable", file=sys.stderr)
        sys.exit(42)
    raise
`;

export function parseAdmittedDirectoryOutput(
  stdout: string,
  requestedDirectory: string,
): AdmittedDirectoryEntry[] {
  return parseDirectoryEntries(stdout, {
    includeFileKind: true,
    rejectLossyNames: true,
    requestedDirectory,
  }).map((entry) => ({
    name: entry.name,
    isDirectory: entry.isDirectory,
    isFile: entry.isFile ?? !entry.isDirectory,
  }));
}

export function admittedDirectoryListingErrorMessage(code: number, sourcePath: string): string {
  if (code === 127) {
    return `Cannot copy sandbox directory ${sourcePath}: guest directory listing interpreter is missing (python3 is required); install python3 in the sandbox guest and retry.`;
  }
  if (code === 41) {
    return `Cannot copy sandbox directory ${sourcePath}: directory changed after authorization; restart the copy from the current source path.`;
  }
  if (code === 42) {
    return `Cannot copy sandbox directory ${sourcePath}: directory is not readable by the sandbox guest; check directory permissions and retry.`;
  }
  if (code === 43) {
    return `Cannot copy sandbox directory ${sourcePath}: source directory no longer exists or changed; select the current source path and retry.`;
  }
  return `Cannot copy sandbox directory ${sourcePath}: directory listing failed; verify the source directory and retry.`;
}

export function buildAdmittedDirectoryShellScript(script: string): string {
  const escapedPython = script.replaceAll("'", "'\\''");
  return [
    "set -eu",
    "python_cmd=''",
    ...SANDBOX_PINNED_MUTATION_PYTHON_CANDIDATES.map(
      (candidate) =>
        `if [ -z "$python_cmd" ] && [ -x '${candidate}' ]; then python_cmd='${candidate}'; fi`,
    ),
    'if [ -z "$python_cmd" ]; then python_cmd=$(command -v python3 2>/dev/null || command -v python 2>/dev/null || true); fi',
    "if [ -z \"$python_cmd\" ]; then echo >&2 'sandbox directory listing requires python3 or python'; exit 127; fi",
    `exec "$python_cmd" -c '${escapedPython}' "$@"`,
  ].join("\n");
}
