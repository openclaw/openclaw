#!/usr/bin/python3 -ISB
"""Private Full worker. Use only as the fixed rootfs service entrypoint."""

import ctypes
import errno
import importlib.util
import os
import re
import select
import socket
import stat
import subprocess
import sys
import time

CORE_SPEC = importlib.util.spec_from_file_location(
    "agy_exec_core", os.path.join(os.path.dirname(__file__), "tool-runner.py")
)
CORE = importlib.util.module_from_spec(CORE_SPEC)
CORE_SPEC.loader.exec_module(CORE)
FS_SPEC = importlib.util.spec_from_file_location(
    "agy_full_fs", os.path.join(os.path.dirname(__file__), "full_fs.py")
)
FS = importlib.util.module_from_spec(FS_SPEC)
FS_SPEC.loader.exec_module(FS)

PLACEMENT = "/etc/openclaw-agy-full/placement"
PROJECTS = CORE.FULL_PROJECTS
DENIAL = "isolated service unavailable"


def require(condition):
    if not condition:
        raise CORE.RunnerError(DENIAL)


def root_owned(st):
    return st.st_uid == 0 and not st.st_mode & 0o022


def parse_placement(raw):
    values = re.fullmatch(rb"openclaw-agy-full-v1" + rb" ([1-9][0-9]{0,19})" * 7 + rb"\n", raw)
    require(values is not None)
    gateway, uid, gid, root_dev, root_ino, export_dev, export_ino = map(int, values.groups())
    require(uid != gateway and max(uid, gateway, gid) < 2**32 - 1 and root_dev != export_dev)
    return gateway, uid, gid, (root_dev, root_ino), (export_dev, export_ino)


def read_placement():
    require(os.statvfs("/").f_flag & os.ST_RDONLY)
    for path in ("/", "/etc", "/etc/openclaw-agy-full"):
        st = os.stat(path, follow_symlinks=False)
        require(stat.S_ISDIR(st.st_mode) and root_owned(st))
    fd = os.open(PLACEMENT, os.O_RDONLY | os.O_NOFOLLOW | os.O_CLOEXEC | os.O_NONBLOCK)
    with os.fdopen(fd, "rb") as declaration:
        st = os.fstat(declaration.fileno())
        require(stat.S_ISREG(st.st_mode) and root_owned(st) and 0 < st.st_size <= 256)
        return parse_placement(declaration.read(257))


def assert_process(uid, gid):
    # systemd PrivatePIDs= makes the launcher namespace init; older kernels
    # can otherwise ignore the directive without making unit activation fail.
    require(os.getpid() == 1)
    require(os.getresuid() == (uid,) * 3 and os.getresgid() == (gid,) * 3)
    require(set(os.getgroups()) <= {gid})
    with open("/proc/self/status", encoding="ascii") as proc:
        fields = dict(line.strip().split(":", 1) for line in proc if ":" in line)
    require(fields.get("NoNewPrivs", "").strip() == "1" and fields.get("Seccomp", "").strip() == "2")
    require(all(fields.get(key, "").strip() == "0000000000000000"
                for key in ("CapInh", "CapPrm", "CapEff", "CapBnd", "CapAmb")))
    require(ctypes.CDLL(None).prctl(CORE.PR_SET_DUMPABLE, 0, 0, 0, 0) == 0)
    # Membership is a local prerequisite, not proof of effective manager controls.
    with open("/proc/self/cgroup", "rb") as cgroup:
        require(re.fullmatch(rb"0::/system\.slice/openclaw-agy-full@[^/\n]+\.service\n", cgroup.read(4097)))
    require(hasattr(os, "pidfd_open"))
    os.close(os.pidfd_open(os.getpid()))


def assert_offline():
    # This reference has no egress. Never accept a degraded socket policy.
    for family in (socket.AF_INET, socket.AF_INET6, socket.AF_UNIX):
        try:
            with socket.socket(family, socket.SOCK_STREAM):
                raise CORE.RunnerError(DENIAL)
        except PermissionError as failure:
            require(failure.errno == errno.EPERM)


def assert_no_host_runtime():
    entries = os.listdir("/run")
    if not entries:
        return
    # Recent systemd leaves this dangling link when the host-release mount is
    # masked. No mounted subtree or readable runtime data is accepted.
    host = "/run/host"
    release = host + "/os-release"
    st = os.lstat(host)
    require(entries == ["host"] and stat.S_ISDIR(st.st_mode) and root_owned(st))
    require(os.listdir(host) == ["os-release"])
    st = os.lstat(release)
    require(st.st_uid == 0 and stat.S_ISLNK(st.st_mode))
    require(os.readlink(release) == ".os-release-stage/os-release" and not os.path.exists(release))


def assert_layout(root_id, export_id):
    root = os.stat("/", follow_symlinks=False)
    export = os.stat(PROJECTS, follow_symlinks=False)
    require((root.st_dev, root.st_ino) == root_id and os.path.samestat(root, os.stat(".")))
    require(stat.S_ISDIR(export.st_mode) and (export.st_dev, export.st_ino) == export_id)
    expected = {b"/projects": None, b"/tmp": b"tmpfs", b"/run": b"tmpfs"}
    seen = set()
    with open("/proc/self/mountinfo", "rb") as mountinfo:
        for entry in mountinfo:
            left, right = entry.split(b" - ", 1)
            target, fs_type = left.split()[4], right.split()[0]
            require(not any(target.startswith(base + b"/") for base in expected))
            require(target in expected or target in (b"/", b"/home", b"/root") or any(
                target == base or target.startswith(base + b"/")
                for base in (b"/proc", b"/sys", b"/dev")
            ))
            if target in expected:
                require(target not in seen and expected[target] in (None, fs_type))
                seen.add(target)
    require(seen == expected.keys())
    assert_no_host_runtime()
    for path in ("/home", "/root", "/sys"):
        require(not os.access(path, os.X_OK))
    for path in (PROJECTS, "/tmp"):
        vfs = os.statvfs(path)
        need = os.ST_NOSUID | os.ST_NODEV
        if path == "/tmp":
            need |= os.ST_NOEXEC
            require(0 < vfs.f_blocks * vfs.f_frsize <= 256 * 1024 * 1024)
        require(vfs.f_flag & need == need and not vfs.f_flag & os.ST_RDONLY)
    require(os.statvfs("/run").f_flag & os.ST_RDONLY)
    shell = os.stat("/bin/sh")
    require(stat.S_ISREG(shell.st_mode) and root_owned(shell) and shell.st_mode & 0o111)


def prepare_stdio():
    # The control stream belongs only to this worker; never forward its fd 0.
    require(stat.S_ISSOCK(os.fstat(0).st_mode))
    os.set_inheritable(0, False)
    with open("/dev/null", "wb", buffering=0) as null:
        st = os.fstat(null.fileno())
        require(stat.S_ISCHR(st.st_mode) and (os.major(st.st_rdev), os.minor(st.st_rdev)) == (1, 3))
        for fd in (1, 2):
            os.dup2(null.fileno(), fd, inheritable=False)
    for name in os.listdir("/proc/self/fd"):
        fd = int(name)
        if fd > 2:
            try:
                os.close(fd)
            except OSError as failure:
                if failure.errno != errno.EBADF:
                    raise
    os.umask(0o077)


def verify_peer(peer, gateway_uid):
    require(gateway_uid > 0 and peer.family == socket.AF_UNIX and peer.type == socket.SOCK_STREAM)
    peer.getpeername()  # Reject listening and unconnected fds.
    require(CORE.unix_peer_uid(peer) == gateway_uid)


def receive_request(peer):
    deadline = time.monotonic() + CORE.IO_TIMEOUT
    size, = CORE.LENGTH.unpack(CORE.receive_exact(peer, CORE.LENGTH.size, deadline))
    if not CORE.LENGTH.size + 1 < size <= CORE.FULL_FS_MAX_BODY:
        raise CORE.RunnerError("invalid invocation")
    head = CORE.receive_exact(peer, CORE.LENGTH.size, deadline)
    remaining = size - CORE.LENGTH.size
    if head == CORE.FULL_FS_TAG:
        if remaining <= CORE.LENGTH.size:
            raise CORE.RunnerError("invalid invocation")
        header_size, = CORE.LENGTH.unpack(CORE.receive_exact(peer, CORE.LENGTH.size, deadline))
        data_size = remaining - CORE.LENGTH.size - header_size
        if not 0 < header_size <= CORE.FULL_FS_HEADER or not 0 <= data_size <= CORE.FULL_FS_BYTES:
            raise CORE.RunnerError("invalid invocation")
        header = CORE.receive_exact(peer, header_size, deadline)
        kind, suffix, options = CORE.full_fs_args(header.decode("utf-8", "strict").split("\0"), PROJECTS)
        if data_size and kind not in CORE.FULL_FS_MUTATIONS:
            raise CORE.RunnerError("invalid invocation")
        return kind, suffix, options, CORE.receive_exact(peer, data_size, deadline)
    cwd_size, = CORE.LENGTH.unpack(head)
    if not 0 < cwd_size < remaining or size > CORE.MAX_REQUEST:
        raise CORE.RunnerError("invalid invocation")
    body = CORE.receive_exact(peer, remaining, deadline)
    if b"\0" in body:
        raise CORE.RunnerError("invalid invocation")
    return None, CORE.canonical_suffix(body[:cwd_size], PROJECTS), (), body[cwd_size:]


def serve(peer, gateway_uid, *, projects=PROJECTS, tmp_dir="/tmp", guest=None):
    # Only the unprivileged same-UID tests inject paths here. The executable does not
    # accept CLI/env/wire overrides for the declaration, mount, uid, or temp directory.
    try:
        verify_peer(peer, gateway_uid)
    except (CORE.RunnerError, OSError):
        return 125  # Do not even read a request from an unauthorized peer.
    try:
        kind, suffix, options, data = receive_request(peer)
        if select.select([peer], [], [], 0)[0]:
            return 125  # Trailing data or disconnect already pending, before spawn.
        if kind is None:
            CORE.run_command(peer, projects + suffix, data, tmp_dir=tmp_dir)
        else:
            allowed, limit = CORE.full_fs_response(kind, options)
            code, payload = FS.run(
                kind, suffix, options, data, projects=projects, guest=guest, output_limit=limit,
                valid_segment=CORE.full_fs_segment, timeout=CORE.IO_TIMEOUT,
            )
            if code not in allowed or len(payload) > limit or (code != 0 and payload):
                raise CORE.RunnerError(DENIAL)
            if select.select([peer], [], [], 0)[0]:
                return 125  # Side effects may have landed; do not settle/replay.
            CORE.send_frame(peer, b"r", bytes([code]) + payload)
    except EOFError:
        return 125
    except (CORE.RunnerError, OSError, ValueError, subprocess.TimeoutExpired) as failure:
        message = str(failure).encode("ascii") if isinstance(failure, CORE.RunnerError) else b""
        if message not in CORE.FIXED_ERRORS:
            message = DENIAL.encode("ascii")
        try:
            CORE.send_frame(peer, b"f", message)
        except OSError:
            pass
        return 125
    # Any failure after dispatch, disconnect, or normal exit retires this instance.
    # No work is replayed. Only the service manager owns descendant cleanup.
    return 0


def main():
    if (sys.argv[1:] or sys.platform != "linux" or not sys.flags.isolated
            or not sys.flags.no_site or not sys.flags.dont_write_bytecode):
        return 125
    os.environ.clear()
    try:
        prepare_stdio()
        gateway_uid, uid, gid, root_id, export_id = read_placement()
        assert_process(uid, gid)
        assert_offline()
        assert_layout(root_id, export_id)
        with socket.socket(fileno=0) as peer:
            return serve(peer, gateway_uid)
    except (CORE.RunnerError, OSError, ValueError, OverflowError):
        return 125  # No command, path or raw OS error from preflight reaches logs.


if __name__ == "__main__":
    sys.exit(main())
