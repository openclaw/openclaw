#!/usr/bin/python3 -I
"""Local Antigravity tool client and one-request systemd socket worker."""

import ctypes
from contextlib import contextmanager
import importlib.util
import os
import select
import socket
import stat
import struct
import subprocess
import sys
import tempfile
import time

SOCKET_PATH = "/run/openclaw-antigravity-tools.sock"
PR_SET_DUMPABLE = 4
MAX_REQUEST = 64 * 1024
MAX_OUTPUT = 1024 * 1024
CHUNK = 16 * 1024
IO_TIMEOUT = 5
CLIENT_TIMEOUT = 125  # The service's hard lifetime is 120 seconds.
FRAME = struct.Struct("!cI")
LENGTH = struct.Struct("!I")
PEER_CREDENTIALS = struct.Struct("iII")
FULL_PROJECTS = b"/projects"
FULL_FS_TAG = b"FSv1"  # Cannot be a valid shell cwd length.
FULL_FS_BYTES = 256 * 1024
FULL_FS_HEADER = 8192
FULL_FS_PATH = 4096
FULL_FS_LIST_BYTES = 64 * 1024
FULL_FS_STAT_BYTES = 128
FULL_FS_MAX_BODY = len(FULL_FS_TAG) + LENGTH.size + FULL_FS_HEADER + FULL_FS_BYTES
FULL_FS_OPTIONS = {
    "canonical-parent": 0, "read": 1, "stat": 0, "create": 1, "write": 1,
    "remove": 0, "list": 1, "search": 3,
}
FULL_FS_MUTATIONS = {"create", "write"}  # Only these accept stdin bytes.
WORKSPACE_FS_PREFIX = {"--workspace-files": "rw", "--workspace-read-only": "ro"}
FIXED_ERRORS = {
    b"invalid invocation",
    b"workspace unavailable",
    b"output limit exceeded",
    b"isolated service unavailable",
}


class RunnerError(Exception):
    pass


def unix_peer_uid(peer):
    # The peer PID may be 0 across PID namespaces. The UID is authoritative here.
    return PEER_CREDENTIALS.unpack(peer.getsockopt(socket.SOL_SOCKET, socket.SO_PEERCRED,
                                                  PEER_CREDENTIALS.size))[1]


def canonical_suffix(cwd, prefix):
    if cwd == prefix:
        return b""
    suffix = cwd[len(prefix):]
    if (cwd.startswith(prefix + b"/") and b"\0" not in suffix
            and all(part not in (b"", b".", b"..") for part in suffix[1:].split(b"/"))):
        return suffix
    raise RunnerError("workspace unavailable")


def full_fs_segment(name):
    return (name not in ("", ".", "..") and not any(char in name for char in ("/", "\\", "\0"))
            and len(name.encode("utf-8", "strict")) <= 255)


def full_fs_args(fields, projects):
    if len(fields) < 2 or FULL_FS_OPTIONS.get(fields[0]) != len(fields) - 2:
        raise RunnerError("invalid invocation")
    kind, path, *options = fields
    raw = path.encode("utf-8", "strict")
    suffix = canonical_suffix(raw, projects)
    if (len(raw) > FULL_FS_PATH or
            (not suffix and kind not in ("canonical-parent", "list", "stat")) or
            (suffix and not all(map(full_fs_segment, suffix[1:].decode("utf-8").split("/"))))):
        raise RunnerError("workspace unavailable")

    def number(value, lo, hi):
        if (not 0 < len(value) <= len(str(hi)) or not value.isascii() or not value.isdecimal()
                or not lo <= int(value) <= hi or value != str(int(value))):
            raise RunnerError("invalid invocation")
        return int(value)

    if kind in FULL_FS_MUTATIONS:
        options = [number(options[0], 0, 1)]
    elif kind == "read":
        options = [number(options[0], 0, FULL_FS_BYTES)]
    elif kind == "list":
        options = [number(options[0], 1, 64)]
    elif kind == "search":
        limit, hits, literal = options
        if not 0 < len(literal.encode("utf-8", "strict")) <= 1024 or any(c in literal for c in "\r\n\0"):
            raise RunnerError("invalid invocation")
        options = [number(limit, 0, FULL_FS_BYTES), number(hits, 1, 64), literal]
    return kind, suffix, options


def full_fs_response(kind, options):
    # Only explicit settled outcomes are representable; transport faults are not results.
    if kind == "read":
        return {0, 2, 27}, options[0]
    if kind == "search":
        return {0, 2, 27}, options[1] * 8 + 2
    if kind == "list":
        return {0, 2, 27}, FULL_FS_LIST_BYTES
    if kind == "stat":
        return {0, 2}, FULL_FS_STAT_BYTES
    if kind == "create":
        return {0, 17}, 0
    if kind == "remove":
        return {0, 2}, 0
    return {0}, 0


def receive_exact(peer, size, deadline):
    data = bytearray(size)
    remaining = memoryview(data)
    while remaining:
        timeout = deadline - time.monotonic()
        if timeout <= 0:
            raise TimeoutError()
        peer.settimeout(timeout)
        read = peer.recv_into(remaining)
        if not read:
            raise EOFError()
        remaining = remaining[read:]
    return bytes(data)


def send_frame(peer, kind, payload):
    peer.settimeout(IO_TIMEOUT)
    peer.sendall(FRAME.pack(kind, len(payload)) + payload)


def receive_fs_body(peer, remaining, deadline):
    if remaining <= LENGTH.size:
        raise RunnerError("invalid invocation")
    header_size, = LENGTH.unpack(receive_exact(peer, LENGTH.size, deadline))
    data_size = remaining - LENGTH.size - header_size
    if not 0 < header_size <= FULL_FS_HEADER or not 0 <= data_size <= FULL_FS_BYTES:
        raise RunnerError("invalid invocation")
    header = receive_exact(peer, header_size, deadline).decode("utf-8", "strict").split("\0")
    return header, data_size


@contextmanager
def connect_client(socket_path, verify_peer):
    with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as peer:
        peer.settimeout(IO_TIMEOUT)
        peer.connect(socket_path)
        if verify_peer is not None:
            verify_peer(peer)
        yield peer


def run_fs_client(fields, kind, options, *, socket_path, verify_peer):
    header = "\0".join(fields).encode("utf-8", "strict")
    data = sys.stdin.buffer.read(FULL_FS_BYTES + 1) if kind in FULL_FS_MUTATIONS else b""
    if len(data) > FULL_FS_BYTES:
        raise RunnerError("invocation exceeds the request limit")
    if len(header) > FULL_FS_HEADER:
        raise RunnerError("invalid invocation")
    body = FULL_FS_TAG + LENGTH.pack(len(header)) + header + data
    with connect_client(socket_path, verify_peer) as peer:
        peer.sendall(LENGTH.pack(len(body)) + body)
        deadline = time.monotonic() + CLIENT_TIMEOUT
        tag, size = FRAME.unpack(receive_exact(peer, FRAME.size, deadline))
        if tag == b"f" and 0 < size <= 64:
            detail = receive_exact(peer, size, deadline)
            if detail in FIXED_ERRORS:
                raise RunnerError(detail.decode("ascii"))
        allowed, limit = full_fs_response(kind, options)
        if tag != b"r" or not 1 <= size <= limit + 1:
            raise RunnerError("invalid service response")
        result = receive_exact(peer, size, deadline)
        code, payload = result[0], result[1:]
        if code not in allowed or (code != 0 and payload):
            raise RunnerError("invalid service response")
        if payload:
            sys.stdout.buffer.write(payload)
            sys.stdout.buffer.flush()
        return code


def workspace_fs_args(fields):
    if len(fields) < 4 or fields[0] not in WORKSPACE_FS_PREFIX.values():
        raise RunnerError("invalid invocation")
    mode, workspace, *args = fields
    root = workspace.encode("utf-8", "strict")
    if len(root) > FULL_FS_PATH or not canonical_suffix(root, b""):
        raise RunnerError("workspace unavailable")
    kind, suffix, options = full_fs_args(args, root)
    if mode == "ro" and kind in (*FULL_FS_MUTATIONS, "remove"):
        raise RunnerError("invalid invocation")
    return workspace, kind, suffix, options


def run_workspace_fs_client(flag, args):
    fields = [WORKSPACE_FS_PREFIX[flag], *args]
    _, kind, _, options = workspace_fs_args(fields)
    # The Gateway pins the client and its ancestors, including /. Refuse a
    # writable or redirected runtime directory before checking the peer.
    info = os.stat("/run", follow_symlinks=False)
    if info.st_uid != 0 or not stat.S_ISDIR(info.st_mode) or info.st_mode & 0o022:
        raise RunnerError("isolated service unavailable")
    info = os.stat(SOCKET_PATH, follow_symlinks=False)
    if info.st_uid != 0 or not stat.S_ISSOCK(info.st_mode) or stat.S_IMODE(info.st_mode) != 0o660:
        raise RunnerError("isolated service unavailable")

    def verify_server(peer):
        if unix_peer_uid(peer) != 0:  # systemd listens as root; the worker is unprivileged.
            raise RunnerError("isolated service unavailable")

    return run_fs_client(fields, kind, options, socket_path=SOCKET_PATH, verify_peer=verify_server)


def serve_workspace_fs(peer, remaining, deadline):
    fields, data_size = receive_fs_body(peer, remaining, deadline)
    workspace, kind, suffix, options = workspace_fs_args(fields)
    if data_size and kind not in FULL_FS_MUTATIONS:
        raise RunnerError("invalid invocation")
    data = receive_exact(peer, data_size, deadline)
    if select.select([peer], [], [], 0)[0]:
        return  # Do not dispatch a disconnected client or an additional request.

    # Fixed assets beside the installed runner; neither argv nor the wire controls code.
    libexec = os.path.dirname(__file__)
    spec = importlib.util.spec_from_file_location("agy_workspace_fs", os.path.join(libexec, "full_fs.py"))
    fs = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(fs)
    guest = fs.read_guest(os.path.join(libexec, "fs-safe-guest.py"))
    allowed, limit = full_fs_response(kind, options)
    # Anchor the workspace and every ancestor before resolving any requested path.
    # The guest inherits only this pinned workspace descriptor, never the socket.
    with fs.pinned_dir("/", workspace[1:].split("/")) as root:
        code, payload = fs.run(
            kind, suffix, options, data, projects=root, guest=guest, output_limit=limit,
            valid_segment=full_fs_segment, timeout=IO_TIMEOUT,
        )
    if code not in allowed or len(payload) > limit or (code != 0 and payload):
        raise RunnerError("isolated service unavailable")
    if not select.select([peer], [], [], 0)[0]:
        send_frame(peer, b"r", bytes([code]) + payload)


def run_client(cwd, command, *, socket_path, verify_peer=None):
    cwd, command = os.fsencode(cwd), os.fsencode(command)
    size = LENGTH.size + len(cwd) + len(command)
    if size > MAX_REQUEST:
        raise RunnerError("invocation exceeds the request limit")
    with connect_client(socket_path, verify_peer) as peer:
        # Leave our write side open after the one request: EOF means cancel.
        peer.sendall(LENGTH.pack(size) + LENGTH.pack(len(cwd)) + cwd + command)
        total = 0
        deadline = time.monotonic() + CLIENT_TIMEOUT
        while True:
            kind, size = FRAME.unpack(receive_exact(peer, FRAME.size, deadline))
            if kind == b"x" and size == 1:
                return receive_exact(peer, 1, deadline)[0]
            if kind == b"f" and 0 < size <= 64:
                detail = receive_exact(peer, size, deadline)
                if detail in FIXED_ERRORS:
                    raise RunnerError(detail.decode("ascii"))
            if kind not in (b"o", b"e") or not 0 < size <= CHUNK or total + size > MAX_OUTPUT:
                raise RunnerError("invalid service response")
            total += size
            data = memoryview(receive_exact(peer, size, deadline))
            fd = 1 if kind == b"o" else 2
            while data:
                data = data[os.write(fd, data):]


def assert_unprivileged():
    if 0 in (*os.getresuid(), *os.getresgid()) or os.getgroups():
        raise RunnerError("isolated service unavailable")
    with open("/proc/self/status", encoding="ascii") as proc:
        status = dict(line.strip().split(":", 1) for line in proc if ":" in line)
    if status.get("NoNewPrivs", "").strip() != "1" or any(
        int(status[key], 16) for key in ("CapInh", "CapPrm", "CapEff", "CapBnd", "CapAmb")
    ):
        raise RunnerError("isolated service unavailable")
    # The child shares our tool UID, but must not be able to acquire fd 0 or
    # impersonate a trusted exit frame by tracing this broker.
    if ctypes.CDLL(None).prctl(PR_SET_DUMPABLE, 0, 0, 0, 0) != 0:
        raise RunnerError("isolated service unavailable")


def run_command(peer, cwd, command, *, tmp_dir="/tmp"):
    try:
        workdir = os.open(cwd, os.O_PATH | os.O_DIRECTORY | os.O_NOFOLLOW | os.O_CLOEXEC)
    except OSError as exc:
        raise RunnerError("workspace unavailable") from exc
    # Pin the same directory we validated, rather than following a replaced path at spawn.
    pinned = b"/proc/self/fd/" + str(workdir).encode("ascii")
    try:
        if os.readlink(pinned) != cwd:
            raise RunnerError("workspace unavailable")
        home = tempfile.mkdtemp(prefix="tool-home-", dir=tmp_dir)  # Per-unit private tmpfs.
        shell = subprocess.Popen(
            [b"/bin/sh", b"-c", command],
            cwd=pinned,
            env={"HOME": home, "TMPDIR": home, "PATH": "/usr/bin:/bin", "LANG": "C.UTF-8"},
            stdin=subprocess.DEVNULL,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            close_fds=True,
        )
    finally:
        os.close(workdir)
    # No process-group cleanup here: the main process exiting retires the unit's
    # whole cgroup, even descendants that called setsid or kept pipes open.
    with shell.stdout as out, shell.stderr as err:
        pidfd = os.pidfd_open(shell.pid)
        try:
            pipes = {out.fileno(): b"o", err.fileno(): b"e"}
            total = 0
            exited = False
            while True:
                fds = [peer.fileno(), *pipes, *([] if exited else [pidfd])]
                ready, _, _ = select.select(fds, [], [], 0 if exited else None)
                if peer.fileno() in ready:
                    return  # Disconnect or unexpected input: end the service, not just the shell.
                if not ready:
                    break  # The shell has exited and there is no more buffered output.
                exited = exited or pidfd in ready
                for fd in ready:
                    if fd == pidfd:
                        continue
                    chunk = os.read(fd, CHUNK)
                    if not chunk:
                        del pipes[fd]
                        continue
                    total += len(chunk)
                    if total > MAX_OUTPUT:
                        raise RunnerError("output limit exceeded")
                    send_frame(peer, pipes[fd], chunk)
            code = shell.wait()
            send_frame(peer, b"x", bytes([code if code >= 0 else 128 - code]))
        finally:
            os.close(pidfd)


def serve(peer):
    try:
        assert_unprivileged()
        deadline = time.monotonic() + IO_TIMEOUT
        size, = LENGTH.unpack(receive_exact(peer, LENGTH.size, deadline))
        if not LENGTH.size < size <= FULL_FS_MAX_BODY:
            raise RunnerError("invalid invocation")
        head = receive_exact(peer, LENGTH.size, deadline)
        remaining = size - LENGTH.size
        if head == FULL_FS_TAG:
            return serve_workspace_fs(peer, remaining, deadline)
        cwd_size, = LENGTH.unpack(head)
        if not 0 < cwd_size < remaining or size > MAX_REQUEST:
            raise RunnerError("invalid invocation")
        data = receive_exact(peer, remaining, deadline)
        cwd, command = data[:cwd_size], data[cwd_size:]
        if not cwd.startswith(b"/") or b"\0" in data:
            raise RunnerError("invalid invocation")
        if not select.select([peer], [], [], 0)[0]:
            run_command(peer, cwd, command)
    except (RunnerError, OSError, ImportError, ValueError, subprocess.TimeoutExpired) as exc:
        # Never return operating-system errors or log requested commands or paths.
        detail = str(exc).encode("ascii") if isinstance(exc, RunnerError) else b"isolated service unavailable"
        try:
            send_frame(peer, b"f", detail)
        except OSError:
            pass
    except EOFError:
        pass


def main(args):
    if args == ["--serve"]:
        if not stat.S_ISSOCK(os.fstat(0).st_mode):
            return 125
        with socket.socket(fileno=0) as peer:
            if peer.family != socket.AF_UNIX or peer.type != socket.SOCK_STREAM:
                return 125
            serve(peer)
        return 0
    try:
        if args and args[0] in WORKSPACE_FS_PREFIX:
            return run_workspace_fs_client(args[0], args[1:])
        if len(args) != 3 or args[0] != "--":
            raise RunnerError("expected -- followed by the approved cwd and command")
        return run_client(args[1], args[2], socket_path=SOCKET_PATH)
    except (RunnerError, OSError, EOFError, ValueError) as exc:
        detail = str(exc) if isinstance(exc, RunnerError) else "isolated service unavailable or disconnected"
        print(f"Antigravity tool runner: {detail}", file=sys.stderr)
        return 125


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
