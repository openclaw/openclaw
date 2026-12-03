"""Isolated filesystem worker adapter, never imported by a host client."""

import contextlib
import errno
import hashlib
import json
import os
import re
import stat
import subprocess

GUEST = "/usr/libexec/openclaw-agy-full/full-fs-safe-guest.py"
# Exact GUEST_FILESYSTEM_PYTHON from the locked @openclaw/fs-safe@0.28.2.
GUEST_SHA256 = "9146f0728d2bf6e241ff60a615b5f49dd3e4b39f9bb764878f15a069290d3306"
GUEST_MAX = 32 * 1024
DIR_FLAGS = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW | os.O_CLOEXEC

# Run the stock guest as shipped. Keep its errno text inside the worker and
# preserve the exit codes the sandbox bridge expects. No operation supplies code.
GUEST_ENTRY = """
import errno, sys
source = sys.argv.pop(1)
try:
    exec(compile(source, "<fs-safe guest>", "exec"))
except FileNotFoundError:
    if sys.argv[1] == "remove":
        sys.exit(2)
    raise
except OSError as error:
    if sys.argv[1] == "read" and error.errno == errno.EFBIG:
        sys.exit(27)
    raise
"""


def read_guest(path=GUEST):
    fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_CLOEXEC | os.O_NONBLOCK)
    with os.fdopen(fd, "rb") as source:
        info = os.fstat(source.fileno())
        if not stat.S_ISREG(info.st_mode) or info.st_uid != 0 or info.st_mode & 0o022:
            raise ValueError("invalid fs-safe guest asset")
        return source.read(GUEST_MAX + 1)


@contextlib.contextmanager
def pinned_dir(root, segments, *, allow_missing=False):
    # Metadata and bounded enumeration do not use the guest's unbounded
    # readdir. Use the same no-follow descriptor walk as the stock guest.
    fd = os.dup(root) if isinstance(root, int) else os.open(root, DIR_FLAGS)
    try:
        for name in segments:
            try:
                next_fd = os.open(name, DIR_FLAGS, dir_fd=fd)
            except FileNotFoundError:
                if not allow_missing:
                    raise
                break  # The remaining lexical suffix will be checked on use.
            os.close(fd)
            fd = next_fd
        yield fd
    finally:
        os.close(fd)


def entry_type(info):
    if stat.S_ISLNK(info.st_mode) or (stat.S_ISREG(info.st_mode) and info.st_nlink != 1):
        raise OSError(errno.EPERM, "alias refused")
    if stat.S_ISREG(info.st_mode):
        return "file"
    return "directory" if stat.S_ISDIR(info.st_mode) else "other"


def encode(value):
    return json.dumps(value, ensure_ascii=False, separators=(",", ":")).encode("utf-8", "strict")


def run(kind, suffix, options, data, *, projects, guest, output_limit, valid_segment, timeout):
    source = read_guest() if guest is None else guest
    if len(source) > GUEST_MAX or hashlib.sha256(source).hexdigest() != GUEST_SHA256:
        raise ValueError("invalid fs-safe guest asset")
    parts = suffix[1:].decode("utf-8").split("/") if suffix else []
    if kind == "canonical-parent":
        with pinned_dir(projects, parts, allow_missing=True):
            return 0, b""
    if kind in ("stat", "list"):
        try:
            if kind == "stat":
                with pinned_dir(projects, parts[:-1]) as fd:
                    info = os.stat(parts[-1], dir_fd=fd, follow_symlinks=False) if parts else os.fstat(fd)
                    return 0, encode([entry_type(info), info.st_size, info.st_mtime_ns / 1_000_000])
            with pinned_dir(projects, parts) as fd, os.scandir(fd) as entries:
                result = []
                for index, entry in enumerate(entries):
                    if index == options[0]:
                        return 27, b""  # Fail closed, not a partial directory result.
                    if not valid_segment(entry.name):
                        continue
                    info = entry.stat(follow_symlinks=False)
                    if stat.S_ISDIR(info.st_mode) or (stat.S_ISREG(info.st_mode) and info.st_nlink == 1):
                        result.append((entry.name, entry_type(info)))
                output = encode(sorted(result))
                return (0, output) if len(output) <= output_limit else (27, b"")
        except FileNotFoundError:
            return 2, b""

    # These are the same positional arguments as buildPinnedMutationArgs.
    operation = "read" if kind == "search" else kind
    inherited = isinstance(projects, int)
    root = f"/proc/self/fd/{projects}/." if inherited else os.fsdecode(projects)
    args = [operation, root, "/".join(parts[:-1]), parts[-1]]
    args.extend(["0", "0"] if kind == "remove" else [str(options[0])])
    stdin = {"input": data} if kind in ("create", "write") else {"stdin": subprocess.DEVNULL}
    result = subprocess.run(
        ["/usr/bin/python3", "-I", "-S", "-B", "-c", GUEST_ENTRY, source, *args],
        **stdin, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, cwd="/", close_fds=True,
        pass_fds=(projects,) if inherited else (), timeout=timeout,
        env={"PATH": "/usr/bin:/bin", "LANG": "C.UTF-8"},
    )
    if result.returncode:
        return result.returncode, b""  # In particular, discard any partial read.
    if kind == "search":
        _, hits_limit, literal = options
        lines = re.split(r"\r\n|\n|\r", result.stdout.decode("utf-8", "strict"))
        hits = []
        for index, line in enumerate(lines, 1):
            if literal in line:
                hits.append(index)
                if len(hits) == hits_limit:
                    break
        return 0, encode(hits)
    return 0, result.stdout
