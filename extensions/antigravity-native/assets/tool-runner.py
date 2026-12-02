#!/usr/bin/python3 -I
"""Local Antigravity tool client and one-request systemd socket worker."""

import ctypes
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
FIXED_ERRORS = {
    b"invalid invocation",
    b"workspace unavailable",
    b"output limit exceeded",
    b"isolated service unavailable",
}


class RunnerError(Exception):
    pass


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


def run_client(cwd, command):
    cwd, command = os.fsencode(cwd), os.fsencode(command)
    size = LENGTH.size + len(cwd) + len(command)
    if size > MAX_REQUEST:
        raise RunnerError("invocation exceeds the request limit")
    with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as peer:
        peer.settimeout(IO_TIMEOUT)
        peer.connect(SOCKET_PATH)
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


def run_command(peer, cwd, command):
    try:
        workdir = os.open(cwd, os.O_PATH | os.O_DIRECTORY | os.O_NOFOLLOW | os.O_CLOEXEC)
    except OSError as exc:
        raise RunnerError("workspace unavailable") from exc
    # Pin the same directory we validated, rather than following a replaced path at spawn.
    pinned = b"/proc/self/fd/" + str(workdir).encode("ascii")
    try:
        if os.readlink(pinned) != cwd:
            raise RunnerError("workspace unavailable")
        home = tempfile.mkdtemp(prefix="tool-home-", dir="/tmp")  # Per-unit private tmpfs.
        shell = subprocess.Popen(
            [b"/bin/sh", b"-c", command],
            cwd=pinned,
            env={"HOME": home, "TMPDIR": home, "PATH": "/usr/bin:/bin", "LANG": "C.UTF-8"},
            stdin=subprocess.DEVNULL,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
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
        if not LENGTH.size < size <= MAX_REQUEST:
            raise RunnerError("invalid invocation")
        data = receive_exact(peer, size, deadline)
        cwd_size, = LENGTH.unpack_from(data)
        cwd, command = data[LENGTH.size:LENGTH.size + cwd_size], data[LENGTH.size + cwd_size:]
        if not cwd.startswith(b"/") or not command or b"\0" in data[LENGTH.size:]:
            raise RunnerError("invalid invocation")
        if not select.select([peer], [], [], 0)[0]:
            run_command(peer, cwd, command)
    except (RunnerError, OSError) as exc:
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
        if len(args) != 3 or args[0] != "--":
            raise RunnerError("expected -- followed by the approved cwd and command")
        return run_client(args[1], args[2])
    except (RunnerError, OSError, EOFError) as exc:
        detail = str(exc) if isinstance(exc, RunnerError) else "isolated service unavailable or disconnected"
        print(f"Antigravity tool runner: {detail}", file=sys.stderr)
        return 125


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
