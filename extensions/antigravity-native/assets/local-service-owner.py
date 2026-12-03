"""Linux-only owner for one stock native or browser command."""

import ctypes
import os
import select
import signal
import subprocess
import sys
import time

CONTROL = 4
PR_SET_CHILD_SUBREAPER = 36
TERM_GRACE = 0.25
FORCE_BUDGET = 1.0


def drain_children(escaped, now):
    # Only used after the grace period. Revalidation with waitid pins the PID:
    # this single-threaded subreaper cannot reap it between waitid and kill.
    for entry in os.scandir("/proc"):
        if not entry.name.isdecimal():
            continue
        try:
            with open(entry.path + "/stat", "rb") as stat:
                parent = stat.read().rsplit(b")", 1)[1].split()[1]
            if int(parent) != os.getpid():
                continue
            pid = int(entry.name)
            if os.waitid(os.P_PID, pid, os.WEXITED | os.WNOHANG | os.WNOWAIT) is None:
                if pid not in escaped and os.getpgid(pid) != os.getpgrp():
                    # An adopted child that left the group missed its TERM.
                    os.kill(pid, signal.SIGTERM)
                    escaped[pid] = now + TERM_GRACE
                elif now >= escaped.get(pid, now):
                    os.kill(pid, signal.SIGKILL)
        except (FileNotFoundError, ProcessLookupError, ChildProcessError, PermissionError):
            # Entries may be inaccessible or retire during the scan. Neither is
            # extinction evidence; only waitpid reporting ECHILD can settle.
            continue


def run():
    if os.getpid() != os.getpgrp() or os.getpid() != os.getsid(0):
        raise RuntimeError("expected a private process group")
    # PR_SET_CHILD_SUBREAPER: descendants orphaned by the command are adopted
    # here, even if they closed all pipes. Set custody before launching anything.
    if ctypes.CDLL(None).prctl(PR_SET_CHILD_SUBREAPER, 1, 0, 0, 0) != 0:
        raise RuntimeError("could not acquire child ownership")

    reader, writer = os.pipe2(os.O_NONBLOCK | os.O_CLOEXEC)
    signal.set_wakeup_fd(writer)
    signal.signal(signal.SIGCHLD, lambda *_: None)
    # Catch rather than ignore: exec resets the command's SIGTERM disposition.
    signal.signal(signal.SIGTERM, lambda *_: None)
    poll = select.poll()
    poll.register(reader, select.POLLIN)
    poll.register(CONTROL, select.POLLIN)
    if poll.poll(0):
        return 2  # Cancelled before launch.

    # Python's locale initialization can add LC_CTYPE. Pass the launcher's
    # *original* environment, not the interpreter's normalized environment.
    with open("/proc/self/environ", "rb") as inherited:
        env = dict(item.split(b"=", 1) for item in inherited.read().split(b"\0") if item)
    pass_fds = (3,) if sys.argv[1] == "fd3" else ()
    try:
        child = subprocess.Popen(sys.argv[2:], env=env, pass_fds=pass_fds)
    except OSError:
        return 2
    for fd in (0, 1, 2, *pass_fds):
        os.close(fd)  # Only the command and its descendants own the data pipes.
    try:
        os.write(CONTROL, b"R")
    except BrokenPipeError:
        pass  # The control hangup below still retires the command.

    cancelled = False
    force_at = None
    escaped = {}
    while True:
        try:
            while True:
                pid, status = os.waitpid(-1, os.WNOHANG)
                if pid == 0:
                    break
                escaped.pop(pid, None)
                if child.returncode is None and pid == child.pid:
                    child.returncode = os.waitstatus_to_exitcode(status)
        except ChildProcessError:
            return 0 if not cancelled and child.returncode == 0 else 1

        now = time.monotonic()
        if force_at is None and (cancelled or child.returncode is not None):
            # Signal from inside the still-live private group, never from a saved
            # command PID. Give native and browser descendants a chance to quit.
            os.killpg(os.getpgrp(), signal.SIGTERM)
            force_at = now + TERM_GRACE
        if force_at is None:
            wait_ms = -1
        elif now < force_at:
            wait_ms = max(1, int((force_at - now) * 1000))
        else:
            if now >= force_at + FORCE_BUDGET:
                return 3  # Custody could not be settled; systemd stops the cgroup.
            drain_children(escaped, now)
            wait_ms = 25
        for fd, _ in poll.poll(wait_ms):
            if fd == CONTROL:
                cancelled = True
                poll.unregister(CONTROL)
            else:
                os.read(reader, 4096)


if __name__ == "__main__":
    try:
        status = run()
    except Exception:
        status = 3  # No native output or environment belongs in diagnostics.
    os._exit(status)
