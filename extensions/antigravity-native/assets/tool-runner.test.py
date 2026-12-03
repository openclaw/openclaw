#!/usr/bin/python3 -I
"""Exercise the exact runner with synthetic peers, without installing the units.

Run with /usr/bin/python3 -I tool-runner.test.py [fs-safe-guest.py] on Linux with
subordinate IDs, rootless Podman, libseccomp, and a delegated cgroup v2. Supply
the exact locked guest asset to exercise the workspace file transport too.
"""

import ctypes
import errno
import json
import os
from pathlib import Path
import pwd
import select
import shutil
import socket
import subprocess
import sys
import tempfile
import uuid

HERE = Path(__file__).resolve().parent
RUNNER = Path("/run/tool-runner.py")
PYTHON = "/usr/bin/python3"
SETPRIV = "/usr/bin/setpriv"
SOCKET = "/run/openclaw-antigravity-tools.sock"
ENV = {"PATH": "/usr/bin:/bin", "LANG": "C.UTF-8"}
TOOL = 2


def cgroup():
    path = Path("/proc/self/cgroup").read_text().strip().removeprefix("0::")
    return Path("/sys/fs/cgroup") / path.lstrip("/")


def load_filter():
    seccomp = ctypes.CDLL("libseccomp.so.2")
    seccomp.seccomp_init.argtypes = [ctypes.c_uint]
    seccomp.seccomp_init.restype = ctypes.c_void_p
    seccomp.seccomp_syscall_resolve_name.argtypes = [ctypes.c_char_p]
    seccomp.seccomp_rule_add.argtypes = [ctypes.c_void_p, ctypes.c_uint, ctypes.c_int, ctypes.c_uint]
    seccomp.seccomp_load.argtypes = [ctypes.c_void_p]
    ctx = seccomp.seccomp_init(0x7FFF0000)  # SCMP_ACT_ALLOW
    assert ctx
    for name in (b"socket", b"socketcall", b"io_uring_setup", b"io_uring_enter", b"io_uring_register"):
        nr = seccomp.seccomp_syscall_resolve_name(name)
        # libseccomp reports socketcall as a negative pseudo-number on x86-64.
        if nr >= 0:
            assert seccomp.seccomp_rule_add(ctx, 0x00050000 | errno.EPERM, nr, 0) == 0
    assert seccomp.seccomp_load(ctx) == 0


def invoke(listener, arguments, *, payload=None, cancel=False):
    unit = cgroup() / ("agy-synthetic-" + uuid.uuid4().hex)
    unit.mkdir()
    client = worker = None
    try:
        with tempfile.TemporaryFile() as request:
            if payload is not None:
                request.write(payload)
                request.seek(0)
            client = subprocess.Popen(
                [RUNNER, *arguments], cwd="/", stdin=request,
                stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                env={**ENV, "SYNTHETIC_GATEWAY_ENV": "not-for-tool"},
            )
        with listener.accept()[0] as peer:
            def enter_unit():
                (unit / "cgroup.procs").write_text(str(os.getpid()))
                load_filter()

            worker = subprocess.Popen(
                [SETPRIV, "--reuid", str(TOOL), "--regid", str(TOOL), "--groups", str(TOOL),
                 "--inh-caps", "+setgid,+setpcap", "--ambient-caps", "+setgid,+setpcap",
                 "--no-new-privs",
                 SETPRIV, "--clear-groups", "--ambient-caps=-all", "--inh-caps=-all",
                 "--bounding-set=-all", "/usr/bin/env", "-i", PYTHON, "-ISB", RUNNER, "--serve"],
                stdin=peer, stdout=subprocess.DEVNULL, stderr=subprocess.PIPE,
                cwd="/", env={**ENV, "SYNTHETIC_SERVICE_ENV": "not-for-tool"}, preexec_fn=enter_unit,
            )
        if cancel:
            readable, _, _ = select.select([client.stdout], [], [], 5)
            assert readable, "tool did not start"
            assert client.stdout.readline() == b"ready" + bytes([10])
            assert "populated 1" in (unit / "cgroup.events").read_text()
            client.kill()  # Even SIGKILL must close the last client socket.
        out, err = client.communicate(timeout=8)
        assert worker.wait(3) == 0, worker.stderr.read()
        if cancel:
            assert "populated 1" in (unit / "cgroup.events").read_text(), "descendant escaped fixture cgroup"
        # Reproduce static systemd's termination of the per-connection control group.
        with (unit / "cgroup.events").open() as events:
            poll = select.poll()
            poll.register(events, select.POLLPRI | select.POLLERR)
            (unit / "cgroup.kill").write_text("1")
            events.seek(0)
            if "populated 0" not in events.read():
                assert poll.poll(3000), "cgroup did not empty"
                events.seek(0)
                assert "populated 0" in events.read()
        return client.returncode, out, err
    finally:
        (unit / "cgroup.kill").write_text("1")
        for child in (client, worker):
            if child is not None and child.poll() is None:
                child.kill()
                child.wait(3)
            if child is not None:
                for stream in (child.stdout, child.stderr):
                    if stream is not None:
                        stream.close()
        unit.rmdir()


def fixture(guest=None):
    assert os.getuid() == 0
    for mountpoint, mode in (("/run", "755"), ("/tmp", "1777")):
        subprocess.run(["/usr/bin/mount", "-t", "tmpfs", "-o", f"mode={mode}", "tmpfs", mountpoint],
                       check=True)
    shutil.copyfile(HERE / "tool-runner.py", RUNNER)
    RUNNER.chmod(0o755)
    if guest:
        shutil.copyfile(HERE / "full_fs.py", RUNNER.with_name("full_fs.py"))
        shutil.copyfile(guest, RUNNER.with_name("fs-safe-guest.py"))
    workspace = Path("/run/approved workspace")
    workspace.mkdir(mode=0o700)
    os.chown(workspace, TOOL, TOOL)
    Path("/run/workspace-link").symlink_to(workspace)
    for name, uid in (("gateway", 0), ("native", 1)):
        target = Path(f"/run/{name}-fixture")
        target.mkdir(mode=0o700)
        (target / "private").write_text("synthetic boundary marker")
        os.chown(target, uid, uid)
    with socket.socket(socket.AF_UNIX) as listener:
        listener.bind(SOCKET)
        os.chmod(SOCKET, 0o660)
        listener.listen()
        listener.settimeout(6)
        # Show the connector's DAC denial separately from the worker seccomp filter.
        for uid in (1, TOOL):
            subprocess.run(
                [SETPRIV, "--reuid", str(uid), "--regid", str(uid), "--clear-groups",
                 "--bounding-set=-all", "--no-new-privs", PYTHON, "-I", "-c",
                 """import socket, sys
with socket.socket(socket.AF_UNIX) as peer:
    try:
        peer.connect(sys.argv[1])
    except PermissionError:
        sys.exit(0)
sys.exit(1)
""", SOCKET], check=True, timeout=5,
            )
        command = r'''
            set -eu
            test "$(pwd -P)" = '/run/approved workspace'
            test "$PATH" = /usr/bin:/bin
            test -z "${SYNTHETIC_GATEWAY_ENV+x}${SYNTHETIC_SERVICE_ENV+x}"
            test "$HOME" = "$TMPDIR" && test -O "$HOME" && test -w "$HOME"
            test "$(readlink /proc/$$/fd/0)" = /dev/null
            test ! -r /run/gateway-fixture/private && test ! -r /run/native-fixture/private
            test ! -r "/proc/$PPID/fd/0"
            /usr/bin/python3 -I -c '
import errno, os, socket
assert os.getresuid() == (2, 2, 2) and os.getresgid() == (2, 2, 2) and not os.getgroups()
with open("/proc/self/status") as f:
    fields = dict(line.strip().split(":", 1) for line in f if ":" in line)
assert fields["NoNewPrivs"].strip() == "1" and int(fields["CapBnd"], 16) == 0
for family in (socket.AF_UNIX, socket.AF_INET):
    try:
        socket.socket(family)
    except OSError as exc:
        assert exc.errno == errno.EPERM
    else:
        raise AssertionError("new broker or network socket")'
            printf '%s\n' 'literal ; $(false)'
            printf '\377' >&2
            printf written > output
            exit 23
        '''
        success = invoke(listener, ("--", workspace, command))
        assert success == (23, b"literal ; $(false)" + bytes([10]), bytes([255])), success
        assert (workspace / "output").read_text() == "written"
        assert (workspace / "output").stat().st_uid == TOOL
        rejected = invoke(listener, ("--", Path("/run/workspace-link"), "exit 0"))
        assert rejected[0] == 125 and b"workspace unavailable" in rejected[2], rejected
        overflow = invoke(listener, ("--", workspace, "/usr/bin/head -c 1048577 /dev/zero"))
        assert overflow[0] == 125 and len(overflow[1]) <= 1048576
        assert b"output limit exceeded" in overflow[2], overflow[2]
        cancel = invoke(listener, ("--", workspace,
                        "/usr/bin/setsid /bin/sh -c 'echo ready; exec /usr/bin/sleep 99' & wait"),
                        cancel=True)
        assert cancel[0] == -9, cancel
        if guest:
            rw = ("--workspace-files", workspace)
            ro = ("--workspace-read-only", workspace)
            evidence = workspace / "notes.txt"
            assert invoke(listener, (*rw, "write", evidence, "0"), payload=b"line1\nneedle\n") == (0, b"", b"")
            assert evidence.stat().st_uid == TOOL
            assert invoke(listener, (*ro, "read", evidence, "256")) == (0, b"line1\nneedle\n", b"")
            assert invoke(listener, (*ro, "search", evidence, "256", "4", "needle")) == (0, b"[2]", b"")
            listing = invoke(listener, (*ro, "list", workspace, "64"))
            assert listing == (0, b'[["notes.txt","file"],["output","file"]]', b""), listing
            outside = Path("/run/outside.txt")
            outside.write_text("must not be read")
            alias = workspace / "alias"
            alias.symlink_to(outside)
            refused = invoke(listener, (*ro, "read", alias, "256"))
            assert refused[0] == 125 and refused[1] == b"", refused
            hardlink = workspace / "hardlink"
            os.link(outside, hardlink)
            refused = invoke(listener, (*ro, "read", hardlink, "256"))
            assert refused[0] == 125 and refused[1] == b"", refused
            refused = invoke(listener, ("--workspace-read-only", "/run/workspace-link", "list",
                                        "/run/workspace-link", "64"))
            assert refused[0] == 125 and refused[1] == b"", refused
            refused = subprocess.run([RUNNER, *ro, "write", evidence, "0"], input=b"tampered",
                                     capture_output=True, timeout=5, env=ENV)
            assert refused.returncode == 125 and evidence.read_bytes() == b"line1\nneedle\n", refused
    uid_map = [list(map(int, line.split())) for line in Path("/proc/self/uid_map").read_text().splitlines()]
    print(json.dumps({"forwarded_exit": 23, "tool_namespace_uid": TOOL, "stdout_stderr_exact": True,
                      "cwd_and_workspace_write": True, "noncanonical_cwd_refused": True,
                      "no_host_env_or_broker_sockets": True, "connector_dac_denied_other_roles": True,
                      "uid_map": uid_map, "output_limit": 1048576,
                      "client_sigkill_ends_worker_and_fixture_cgroup": True,
                      "typed_workspace_fixture": guest is not None}))


def rootless(guest=None):
    gateway_uid = os.getuid()
    assert gateway_uid != 0
    owner = pwd.getpwuid(gateway_uid).pw_name
    with open("/etc/subuid", encoding="ascii") as subuids:
        subuid = next(int(start) for key, start, count in (line.strip().split(":") for line in subuids)
                      if key in (owner, str(gateway_uid)) and int(count) >= TOOL)
    with tempfile.TemporaryDirectory(prefix="agy-tool-proof-") as scratch:
        root = Path(scratch)
        for name in ("runtime", "config", "data", "root", "run", "state"):
            (root / name).mkdir(mode=0o700)
        env = {**ENV, "HOME": scratch, "XDG_RUNTIME_DIR": str(root / "runtime"),
               "XDG_CONFIG_HOME": str(root / "config"), "XDG_DATA_HOME": str(root / "data")}
        env.update({key: os.environ[key] for key in ("TMPDIR", "TMP", "TEMP") if key in os.environ})
        podman = ["/usr/bin/podman", "--root", str(root / "root"), "--runroot", str(root / "run"),
                  "--tmpdir", str(root / "state"), "--storage-driver=vfs", "--events-backend=none",
                  "--cgroup-manager=cgroupfs"]
        try:
            result = subprocess.check_output(
                [*podman, "unshare", "/usr/bin/unshare", "--mount", "--net", "--fork", PYTHON, "-I",
                 __file__, "fixture", *([str(Path(guest).resolve())] if guest else [])],
                env=env, timeout=60, text=True,
            )
            receipt = json.loads(result)
            assert receipt["uid_map"][0] == [0, gateway_uid, 1]
            assert receipt["uid_map"][1][:2] == [1, subuid] and receipt["uid_map"][1][2] >= TOOL
            print(json.dumps({**receipt, "gateway_host_uid": gateway_uid,
                              "native_host_uid": subuid, "tool_host_uid": subuid + TOOL - 1}))
        finally:
            if (root / "runtime/libpod/tmp/pause.pid").exists():
                subprocess.run([*podman, "system", "migrate"], env=env, check=True, timeout=10)


if __name__ == "__main__":
    if sys.argv[1:2] == ["fixture"]:
        fixture(*sys.argv[2:])
    else:
        rootless(*sys.argv[1:])
