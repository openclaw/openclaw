import { parseDirectoryEntries } from "../../infra/directory-entries.js";
import { SANDBOX_PINNED_MUTATION_PYTHON_CANDIDATES } from "./fs-bridge-mutation-helper.js";
import type { AdmittedDirectoryEntry } from "./fs-bridge.types.js";

// Guest script for bound directory enumeration. Ancestors are opened with
// O_PATH when available (or traversed with chdir on guests without O_PATH), so
// execute-only/search-only ancestors remain traversable. The final directory is
// opened read-only without following symlinks.
export const ADMITTED_DIRECTORY_PYTHON = [
  "# openclaw-admitted-directory-listing",
  "import errno, json, os, stat, sys",
  "root = sys.argv[1]",
  "relative = sys.argv[2]",
  "expected = os.path.realpath(sys.argv[3])",
  "o_path = getattr(os, 'O_PATH', None)",
  "dir_flags = os.O_RDONLY | getattr(os, 'O_DIRECTORY', 0) | getattr(os, 'O_NOFOLLOW', 0)",
  "path_flags = (o_path if o_path is not None else os.O_RDONLY) | getattr(os, 'O_DIRECTORY', 0) | getattr(os, 'O_NOFOLLOW', 0)",
  "segments = [segment for segment in relative.split('/') if segment and segment != '.']",
  "def list_fd(fd):",
  "    entries = []",
  "    for name in os.listdir(fd):",
  "        entry_stat = os.stat(name, dir_fd=fd, follow_symlinks=False)",
  "        entries.append({",
  "            'name': name,",
  "            'isDirectory': stat.S_ISDIR(entry_stat.st_mode),",
  "            'isFile': stat.S_ISREG(entry_stat.st_mode),",
  "        })",
  "    return entries",
  "if o_path is not None:",
  "    parent = None",
  "    try:",
  "        if segments:",
  "            parent = os.open(root, path_flags)",
  "            for segment in segments[:-1]:",
  "                next_fd = os.open(segment, path_flags, dir_fd=parent)",
  "                os.close(parent)",
  "                parent = next_fd",
  "            fd = os.open(segments[-1], dir_flags, dir_fd=parent)",
  "            os.close(parent)",
  "            parent = None",
  "        else:",
  "            fd = os.open(root, dir_flags)",
  "        try:",
  "            if os.path.exists('/proc/self/fd'):",
  "                entered = os.path.realpath('/proc/self/fd/%d' % fd)",
  "                if entered != expected:",
  "                    raise OSError(errno.ENOTDIR, 'directory changed')",
  "            entries = list_fd(fd)",
  "        finally:",
  "            os.close(fd)",
  "    finally:",
  "        if parent is not None:",
  "            os.close(parent)",
  "    print(json.dumps(entries))",
  "else:",
  "    os.chdir(root)",
  "    for segment in segments:",
  "        entry_stat = os.lstat(segment)",
  "        if stat.S_ISLNK(entry_stat.st_mode) or not stat.S_ISDIR(entry_stat.st_mode):",
  "            raise OSError(errno.ENOTDIR, 'directory changed', segment)",
  "        os.chdir(segment)",
  "    if os.path.realpath('.') != expected:",
  "        raise OSError(errno.ENOTDIR, 'directory changed')",
  "    fd = os.open('.', dir_flags)",
  "    try:",
  "        entries = list_fd(fd)",
  "    finally:",
  "        os.close(fd)",
  "    print(json.dumps(entries))",
].join("\n");

export function parseAdmittedDirectoryOutput(stdout: string): AdmittedDirectoryEntry[] {
  return parseDirectoryEntries(stdout, { includeFileKind: true }).map((entry) => ({
    name: entry.name,
    isDirectory: entry.isDirectory,
    isFile: entry.isFile ?? !entry.isDirectory,
  }));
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
    `exec "$python_cmd" -c '${escapedPython}' "$1" "$2" "$3"`,
  ].join("\n");
}
