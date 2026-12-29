"""Kernel leases and bounded retirement for the PR dependency lifetime owner."""

import ctypes
import datetime
import errno
import fcntl
import json
import math
import os
import re
import selectors
import shutil
import stat
import subprocess
import sys
import time


DAY_SECONDS = 24 * 60 * 60


def matches(value, expected):
    return all(str(getattr(value, "st_" + key)) == str(expected[key])
               for key in ("dev", "ino", "uid", "mode"))


def physical(path):
    if not os.path.isabs(path) or os.path.realpath(path) != path:
        raise ValueError("aliased-path")
    return os.lstat(path)


def lease_file(value):
    if (not stat.S_ISREG(value.st_mode) or value.st_uid != os.getuid()
            or stat.S_IMODE(value.st_mode) != 0o600 or value.st_nlink != 1):
        raise ValueError("unsafe-lease")


def shared(fd):
    lease_file(os.fstat(fd))
    # flock belongs to the inherited open-file description. The shell retains
    # this shared lock after the helper exits and passes it to operation children.
    fcntl.flock(fd, fcntl.LOCK_SH)


def reference(path, target):
    path = path.removesuffix(" (deleted)")
    return path == target or path.startswith(target + "/")


def linux_scan(targets, strict=False):
    if strict:
        return linux_task_scan(targets)
    with open("/proc/stat", encoding="ascii") as source:
        boot = next(int(line.split()[1]) for line in source if line.startswith("btime "))
    ticks = os.sysconf("SC_CLK_TCK")
    processes = {}
    references = set()
    for name in os.listdir("/proc"):
        if not name.isdecimal():
            continue
        root = "/proc/" + name
        try:
            if os.stat(root).st_uid != os.getuid():
                continue
            with open(root + "/stat", encoding="utf8") as source:
                fields = source.read().rsplit(")", 1)[1].split()
            processes[int(name)] = None if fields[0] == "Z" else (boot + int(fields[19]) / ticks) * 1000
            if fields[0] == "Z":
                # exit_mm/files/fs precede EXIT_ZOMBIE, but a leader can exit
                # while other threads still retain the group's references.
                if int(fields[17]) != 1:
                    raise ValueError("zombie-group-has-threads")
                continue
            paths = []
            try:
                paths.append(os.readlink(root + "/cwd"))
            except FileNotFoundError:
                pass
            for fd in os.listdir(root + "/fd"):
                try:
                    paths.append(os.readlink(root + "/fd/" + fd))
                except FileNotFoundError:
                    pass
            with open(root + "/maps", encoding="utf8") as source:
                for line in source:
                    row = line.split(None, 5)
                    if len(row) == 6 and row[5].startswith("/"):
                        paths.append(re.sub(r"\\([0-7]{3})", lambda m: chr(int(m[1], 8)), row[5].rstrip("\n")))
            references.update(target for target in targets if any(reference(path, target) for path in paths))
        except (FileNotFoundError, ProcessLookupError):
            # A reaped process cannot retain a mapping, cwd or descriptor.
            continue
    return processes, references


CENSUS_CHILD_SECONDS = 15
CENSUS_OUTPUT_BYTES = 16 * 1024 * 1024
CENSUS_SCAN_SECONDS = 45
CENSUS_TASK_LIMIT = 32768
CENSUS_ENTRY_LIMIT = 131072


class CensusFailure(ValueError):
    def __init__(self, phase, category):
        self.phase = phase
        self.category = category
        super().__init__(f"{phase}/{category}")


def object_identity(value):
    return (os.major(value.st_dev), os.minor(value.st_dev), value.st_ino)


class LinuxReferences(set):
    def __init__(self):
        super().__init__()
        self.objects = set()


def linux_task_scan(targets):
    deadline = time.monotonic() + CENSUS_SCAN_SECONDS
    phase = "before"
    consumed = 0
    entries = 0

    def budget(size=0):
        nonlocal consumed, entries
        consumed += size
        entries += 1
        if consumed > CENSUS_OUTPUT_BYTES or entries > CENSUS_ENTRY_LIMIT or time.monotonic() >= deadline:
            raise CensusFailure(phase, "budget")

    def read(path):
        budget()
        with open(path, "rb") as source:
            value = source.read(CENSUS_OUTPUT_BYTES - consumed + 1)
        budget(len(value))
        return value.decode("utf8")

    def number(name):
        if not name.isascii() or not name.isdecimal() or not 0 <= int(name) <= 0x7FFFFFFF:
            raise CensusFailure(phase, "malformed")
        return name

    def numbers(path, root=False):
        result = set()
        with os.scandir(path) as stream:
            for entry in stream:
                budget()
                name = entry.name
                if root and not name.isdecimal():
                    continue
                if number(name) in result:
                    raise CensusFailure(phase, "malformed")
                result.add(name)
        return result

    def status(path, pid, group):
        fields = {}
        for line in read(path + "/status").splitlines():
            key, _, value = line.partition(":")
            if key not in {"Uid", "Pid", "Tgid"}:
                continue
            if key in fields or not re.fullmatch(r"[ \t]*[0-9]+(?:[ \t]+[0-9]+)*", value):
                raise CensusFailure(phase, "malformed")
            fields[key] = tuple(map(int, value.split()))
        if set(fields) != {"Uid", "Pid", "Tgid"} or len(fields["Uid"]) != 4:
            raise CensusFailure(phase, "malformed")
        if fields["Pid"] != (int(pid),) or fields["Tgid"] != (int(group),):
            raise CensusFailure(phase, "identity-mismatch")
        return fields["Uid"]

    def identity(path, pid, group):
        budget()
        owner = os.stat(path)
        value = read(path + "/stat")
        prefix, fields = value.rsplit(") ", 1)
        fields = fields.split()
        if not prefix.startswith(pid + " (") or len(fields) < 20 or fields[0] not in {"R", "S", "D", "Z", "T", "t", "I"}:
            raise CensusFailure(phase, "malformed")
        uids = status(path, pid, group)
        if os.getuid() not in uids[:2]:
            raise CensusFailure(phase, "identity-mismatch")
        count, birth = int(fields[17]), int(fields[19])
        if count < 1 or birth < 0:
            raise CensusFailure(phase, "identity-invalid-birth")
        return (owner.st_dev, owner.st_ino, owner.st_uid, birth, count, fields[0] == "Z", uids)

    def snapshot():
        result = {}
        tasks = 0
        for pid in numbers("/proc", root=True):
            root = "/proc/" + pid
            budget()
            if os.getuid() not in status(root, pid, pid)[:2]:
                continue
            leader = identity(root, pid, pid)
            tids = numbers(root + "/task")
            tasks += len(tids)
            if tasks > CENSUS_TASK_LIMIT:
                raise CensusFailure(phase, "budget")
            if pid not in tids or len(tids) != leader[4]:
                raise CensusFailure(phase, "membership-changed")
            group = {tid: identity(root + "/task/" + tid, tid, pid) for tid in tids}
            if leader[2:] != group[pid][2:]:
                raise CensusFailure(phase, "identity-mismatch")
            if any(item[4] != len(tids) for item in group.values()):
                raise CensusFailure(phase, "membership-changed")
            if any(item[5] for item in group.values()) and not (leader[5] and len(tids) == 1):
                raise CensusFailure(phase, "identity-nonlive")
            result[int(pid)] = (leader, group)
        if os.getpid() not in result:
            raise CensusFailure(phase, "incomplete")
        return result

    def link(path, cwd=False):
        budget()
        before = os.stat(path)
        name = os.readlink(path)
        budget(len(os.fsencode(name)))
        if not name.startswith("/") and (cwd or not re.fullmatch(r"(?:socket|pipe):\[[0-9]+\]|anon_inode:(?:\[[^]\n]+\]|[a-zA-Z0-9_-]+)", name)):
            raise CensusFailure(phase, "unresolved")
        after = os.stat(path)
        budget()
        if object_identity(before) != object_identity(after) or before.st_mode != after.st_mode:
            raise CensusFailure(phase, "object-changed")
        references.objects.add(object_identity(before))
        return name

    try:
        boot_rows = [line.split() for line in read("/proc/stat").splitlines() if line.startswith("btime ")]
        if len(boot_rows) != 1 or len(boot_rows[0]) != 2:
            raise CensusFailure(phase, "malformed")
        boot, ticks = int(boot_rows[0][1]), os.sysconf("SC_CLK_TCK")
        if boot <= 0 or ticks <= 0:
            raise CensusFailure(phase, "identity-invalid-birth")
        before = snapshot()
        phase = "files"
        references = LinuxReferences()
        for pid, (leader, tasks) in before.items():
            if leader[5]:
                continue
            for tid in tasks:
                root = f"/proc/{pid}/task/{tid}"
                paths = [link(root + "/cwd", cwd=True)]
                descriptors = set()
                with os.scandir(root + "/fd") as stream:
                    for entry in stream:
                        budget()
                        fd = number(entry.name)
                        if fd in descriptors:
                            raise CensusFailure(phase, "malformed")
                        descriptors.add(fd)
                        paths.append(link(root + "/fd/" + fd))
                maps = read(root + "/maps")
                if not maps:
                    raise CensusFailure(phase, "incomplete")
                for line in maps.splitlines():
                    budget()
                    row = re.fullmatch(r"[0-9a-f]+-[0-9a-f]+ [r-][w-][x-][ps] [0-9a-f]+ ([0-9a-f]+):([0-9a-f]+) ([0-9]+)(?: +([^\n]*))?", line)
                    if not row:
                        raise CensusFailure(phase, "malformed")
                    inode = int(row[3])
                    if inode:
                        references.objects.add((int(row[1], 16), int(row[2], 16), inode))
                    name = row[4] or ""
                    if name.startswith("/"):
                        if not inode:
                            raise CensusFailure(phase, "incomplete")
                        if re.search(r"\\[0-7]{3}", name):
                            raise CensusFailure(phase, "unresolved")
                        paths.append(name)
                    elif name and not re.fullmatch(r"\[[^]\n]+\]", name):
                        raise CensusFailure(phase, "unresolved")
                references.update(target for target in targets if any(reference(path, target) for path in paths))
        phase = "after"
        if snapshot() != before:
            raise CensusFailure(phase, "incarnation-changed")
        return ({pid: None if item[0][5] else (boot + item[0][3] / ticks) * 1000
                 for pid, item in before.items()}, references)
    except CensusFailure:
        raise
    except OSError as error:
        category = "denied" if error.errno in (errno.EPERM, errno.EACCES) else "missing" if error.errno in (errno.ENOENT, errno.ESRCH) else "unavailable"
        raise CensusFailure(phase, category) from None
    except (ValueError, IndexError, UnicodeError):
        raise CensusFailure(phase, "malformed") from None


def capture_census(args, env, lifetime_fds, phase):
    deadline = time.monotonic() + CENSUS_CHILD_SECONDS
    reading_deadline = deadline - min(1, CENSUS_CHILD_SECONDS / 4)
    child = None
    output = bytearray()
    try:
        child = subprocess.Popen(args, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                                 env=env, pass_fds=lifetime_fds)
        with selectors.DefaultSelector() as selected:
            for stream in (child.stdout, child.stderr):
                os.set_blocking(stream.fileno(), False)
                selected.register(stream, selectors.EVENT_READ)
            while selected.get_map():
                remaining = reading_deadline - time.monotonic()
                if remaining <= 0:
                    raise CensusFailure(phase, "capture-timeout")
                for key, _ in selected.select(remaining):
                    diagnostic = key.fileobj is child.stderr
                    room = CENSUS_OUTPUT_BYTES - len(output)
                    try:
                        data = os.read(key.fd, 1 if diagnostic else min(65536, room + 1))
                    except BlockingIOError:
                        continue
                    if not data:
                        selected.unregister(key.fileobj)
                        continue
                    if diagnostic:
                        raise CensusFailure(phase, "capture-diagnostic")
                    if len(data) > room:
                        raise CensusFailure(phase, "capture-budget")
                    output.extend(data)
        child.wait(timeout=max(0, reading_deadline - time.monotonic()))
        if child.returncode != 0:
            raise CensusFailure(phase, "capture-exit")
        return output.decode("utf8"), child.pid
    except UnicodeError:
        raise CensusFailure(phase, "capture-encoding") from None
    except subprocess.TimeoutExpired:
        raise CensusFailure(phase, "capture-timeout") from None
    except OSError:
        raise CensusFailure(phase, "capture-unavailable") from None
    finally:
        if child is not None:
            for stream in (child.stdout, child.stderr):
                stream.close()
            if child.poll() is None:
                try:
                    child.kill()
                except OSError:
                    pass
            try:
                child.wait(timeout=max(0, deadline - time.monotonic()))
            except subprocess.TimeoutExpired:
                raise CensusFailure(phase, "capture-reap-timeout") from None


class DarwinBsdInfo(ctypes.Structure):
    _fields_ = [(name, ctypes.c_uint32) for name in
                ("flags", "status", "xstatus", "pid", "ppid", "uid")] + [
        ("unused", ctypes.c_ubyte * 96),
        ("start_sec", ctypes.c_uint64), ("start_usec", ctypes.c_uint64),
    ]


def darwin_incarnation(pid, phase="before"):
    if ctypes.sizeof(DarwinBsdInfo) != 136:
        raise CensusFailure(phase, "identity-abi")
    try:
        lib = ctypes.CDLL("/usr/lib/libproc.dylib", use_errno=True)
        query = lib.proc_pidinfo
        query.argtypes = [ctypes.c_int, ctypes.c_int, ctypes.c_uint64, ctypes.c_void_p, ctypes.c_int]
        query.restype = ctypes.c_int
        info = DarwinBsdInfo()
        ctypes.set_errno(0)
        size = query(pid, 3, 0, ctypes.byref(info), ctypes.sizeof(info))
        error = ctypes.get_errno()
    except (OSError, AttributeError):
        raise CensusFailure(phase, "identity-unavailable") from None
    if error in (errno.EPERM, errno.EACCES):
        raise CensusFailure(phase, "identity-denied")
    if size != 136:
        raise CensusFailure(phase, "identity-short-read")
    if error:
        raise CensusFailure(phase, "identity-unavailable")
    if info.pid != pid or info.uid != os.getuid():
        raise CensusFailure(phase, "identity-mismatch")
    if info.status not in (1, 2, 3, 4):
        raise CensusFailure(phase, "identity-nonlive")
    if not 0 < info.start_sec <= 253402300799 or info.start_usec >= 1000000:
        raise CensusFailure(phase, "identity-invalid-birth")
    return (info.start_sec, info.start_usec)


def darwin_scan(targets, strict=False):
    env = {**os.environ, "LC_ALL": "C", "TZ": "UTC0"}
    lifetime_fds = ((7,) if env.get("OPENCLAW_PR_LIFETIME_FILE") else ()) + tuple(
        item["fd"] for item in json.loads(env.get("OPENCLAW_PR_LIFETIME_ANCESTORS", "[]")))

    def run(args, phase):
        if strict:
            return capture_census(args, env, lifetime_fds, phase)
        result = subprocess.run(args, capture_output=True, text=True, check=True, timeout=15,
                                pass_fds=lifetime_fds, **({"env": env} if phase == "before" else {}))
        return result.stdout, None

    def processes(phase):
        output, census_pid = run(["ps", "-axo", "pid=,uid=,lstart="], phase)
        result = {}
        identities = {}
        for line in output.splitlines():
            try:
                pid, uid, started = line.split(None, 2)
                if not pid.isascii() or not pid.isdecimal() or not 0 < int(pid) <= 0x7FFFFFFF or not re.fullmatch(r"-?[0-9]+", uid):
                    raise ValueError("malformed-process-census")
                if int(uid) != os.getuid() or (strict and int(pid) == census_pid):
                    continue
                birth = datetime.datetime.strptime(started.strip(), "%a %b %d %H:%M:%S %Y")
                if strict and int(pid) in result:
                    raise ValueError("duplicate-process-census")
            except ValueError:
                raise CensusFailure(phase, "malformed") from None
            started_ms = birth.replace(tzinfo=datetime.timezone.utc).timestamp() * 1000
            if strict:
                incarnation = darwin_incarnation(int(pid), phase)
                if incarnation[0] * 1000 != started_ms:
                    raise CensusFailure(phase, "incarnation-changed")
                identities[int(pid)] = incarnation
            result[int(pid)] = started_ms
        if strict and len(result) > 32768:
            raise CensusFailure(phase, "budget")
        if os.getpid() not in result:
            raise CensusFailure(phase, "incomplete")
        return result, identities

    before = processes("before")
    if not strict:
        output, _ = run(["lsof", "-nP", "-Fpn"], "files")
        if not output:
            raise ValueError("incomplete-file-census")
        return before[0], {target for line in output.splitlines() if line.startswith("n")
                        for target in targets if reference(line[1:], target)}
    output, census_pid = run(["lsof", "-nP", "+w", "-u", str(os.getuid()), "-F0pufnt"], "files")
    observed, references = darwin_files(output, targets)
    observed.discard(census_pid)
    after = processes("after")
    if before != after:
        raise CensusFailure("after", "incarnation-changed")
    if observed != set(before[0]):
        raise CensusFailure("files", "incomplete")
    return before[0], references


def darwin_files(output, targets):
    if not output or not output.endswith("\0\n"):
        raise CensusFailure("files", "malformed")
    processes = set()
    references = set()
    pid = None
    uid = None
    file = {}
    cwd = False
    mapped = False
    filesystem = {"REG", "DIR", "CHR", "BLK", "FIFO", "LINK"}
    other = {"IPv4", "IPv6", "unix", "PIPE", "KQUEUE"}

    def finish_file():
        nonlocal cwd, mapped
        if not file:
            return
        if set(file) != {"f", "t", "n"} or uid != os.getuid():
            raise CensusFailure("files", "incomplete")
        fd, kind, name = file["f"], file["t"], file["n"]
        if not (fd.isascii() and fd.isdecimal()) and fd not in {"cwd", "rtd", "txt", "mem"}:
            raise CensusFailure("files", "unobservable")
        if kind not in filesystem | other or not name:
            raise CensusFailure("files", "unobservable")
        if kind in filesystem or (kind == "unix" and name.startswith("/")) or fd in {"cwd", "rtd", "txt", "mem"}:
            if (not name.startswith("/") or " -- " in name or kind not in filesystem | {"unix"}
                    or re.search(r"\((?:[^)]*?(?:denied|error|unknown|unavailable|cannot|can't|stat:|readlink:|revoked))", name, re.I)):
                raise CensusFailure("files", "unresolved")
            references.update(target for target in targets if reference(name, target))
        elif ((kind in {"unix", "PIPE"} and not re.fullmatch(r"->0x[0-9a-fA-F]+", name))
              or (kind == "KQUEUE" and not re.fullmatch(r"count=[0-9]+, state=(?:0x[0-9a-fA-F]+|[0-9]+)", name))
              or (kind in {"IPv4", "IPv6"} and not re.fullmatch(
                  r"(?:[0-9.]+|\[[0-9a-fA-F:.%]+\]|\*):[0-9*]+(?:->(?:[0-9.]+|\[[0-9a-fA-F:.%]+\]|\*):[0-9*]+)?", name))):
            raise CensusFailure("files", "unresolved")
        cwd |= fd == "cwd" and kind == "DIR"
        mapped |= fd in {"txt", "mem"} and kind == "REG"

    def finish_process():
        finish_file()
        if pid is not None and (uid != os.getuid() or not cwd or not mapped):
            raise CensusFailure("files", "incomplete")

    for raw in output.split("\0"):
        field = raw.removeprefix("\n")
        if not field:
            continue
        tag, value = field[0], field[1:]
        if tag == "p":
            finish_process()
            if not value.isascii() or not value.isdecimal() or not 0 < int(value) <= 0x7FFFFFFF or int(value) in processes:
                raise CensusFailure("files", "malformed")
            pid = int(value)
            processes.add(pid)
            if len(processes) > 32768:
                raise CensusFailure("files", "budget")
            uid, file, cwd, mapped = None, {}, False, False
        elif tag == "u":
            if pid is None or uid is not None or file or not value.isascii() or not value.isdecimal():
                raise CensusFailure("files", "malformed")
            uid = int(value)
        elif tag == "f":
            finish_file()
            file = {"f": value}
        elif tag in {"t", "n"}:
            if not file or tag in file:
                raise CensusFailure("files", "malformed")
            file[tag] = value
        else:
            raise CensusFailure("files", "malformed")
    finish_process()
    return processes, references


def process_scan(targets, strict=False):
    if sys.platform == "linux":
        return linux_scan(targets, strict)
    if sys.platform == "darwin":
        return darwin_scan(targets, strict)
    raise ValueError("unsupported-process-census")


def newest_mtime(path, initial):
    newest = initial.st_mtime
    pending = [path]
    while pending:
        with os.scandir(pending.pop()) as entries:
            for entry in entries:
                value = entry.stat(follow_symlinks=False)
                newest = max(newest, value.st_mtime)
                if stat.S_ISDIR(value.st_mode):
                    pending.append(entry.path)
    return newest


def verify_installation_volume(path, device, references=None):
    if os.scandir not in os.supports_fd or os.rmdir not in os.supports_dir_fd:
        raise ValueError("descriptor-relative-removal-unavailable")
    if sys.platform == "linux":
        # Linux bind mounts may have the same device number as their parent.
        with open("/proc/self/mountinfo", encoding="utf8") as mounts:
            for line in mounts:
                mount = re.sub(r"\\([0-7]{3})", lambda m: chr(int(m[1], 8)), line.split()[4])
                if reference(mount, path):
                    raise ValueError("installation-contains-mount")
    if references is not None and object_identity(os.lstat(path)) in references.objects:
        raise ValueError("process-references")
    pending = [path]
    while pending:
        with os.scandir(pending.pop()) as entries:
            for entry in entries:
                value = entry.stat(follow_symlinks=False)
                if value.st_dev != device:
                    raise ValueError("installation-crosses-volume")
                if references is not None and object_identity(value) in references.objects:
                    raise ValueError("process-references")
                if stat.S_ISDIR(value.st_mode):
                    if os.path.ismount(entry.path):
                        raise ValueError("installation-contains-mount")
                    pending.append(entry.path)


def descriptor_volume(fd):
    device = os.fstat(fd).st_dev
    if sys.platform != "linux":
        return (device, None)
    with open(f"/proc/self/fdinfo/{fd}", encoding="ascii") as info:
        for line in info:
            if line.startswith("mnt_id:"):
                return (device, int(line.split()[1]))
    raise ValueError("installation-mount-identity-unavailable")


def remove_installation_directory(parent, name, identity, volume):
    fd = os.open(name, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=parent)
    try:
        if not matches(os.fstat(fd), identity):
            raise ValueError("changed-directory")
        if descriptor_volume(fd) != volume:
            raise ValueError("installation-contains-mount")
        # Check the opened directory before visiting its children. A mount
        # made after the initial census must not hand us another tree.
        with os.scandir(fd) as entries:
            for entry in entries:
                if entry.is_dir(follow_symlinks=False):
                    value = entry.stat(follow_symlinks=False)
                    child = {key: getattr(value, "st_" + key) for key in ("dev", "ino", "uid", "mode")}
                    remove_installation_directory(fd, entry.name, child, volume)
                else:
                    os.unlink(entry.name, dir_fd=fd)
        if not matches(os.stat(name, dir_fd=parent, follow_symlinks=False), identity):
            raise ValueError("changed-directory")
        os.rmdir(name, dir_fd=parent)
    finally:
        os.close(fd)


def remove_settled_installation(path, identity):
    parent = os.open(os.path.dirname(path), os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    name = os.path.basename(path)
    try:
        remove_installation_directory(parent, name, identity, descriptor_volume(parent))
    finally:
        os.close(parent)


def retire(candidate, scan, now):
    path = candidate["path"]
    lease_fd = None
    try:
        pending = candidate.get("pending")
        if pending is not None:
            # Before SH registration no operation has started. An absent creator
            # incarnation plus an empty census closes the file-creation window;
            # a file that exists must additionally grant EX below.
            if scan is None:
                raise ValueError("process-census-unavailable")
            processes, references = scan
            if any(target in references for target in candidate["targets"]):
                raise ValueError("process-references")
            start = processes.get(int(pending["pid"]))
            if start is not None and math.floor(start / 1000) <= math.floor(pending["createdMs"] / 1000):
                raise ValueError("creator-live")
        lease = candidate.get("lease")
        if lease is not None:
            value = physical(lease["path"])
            lease_file(value)
            if not matches(value, lease):
                raise ValueError("changed-lease")
            lease_fd = os.open(lease["path"], os.O_RDWR | os.O_NOFOLLOW)
            held = os.fstat(lease_fd)
            lease_file(held)
            if not matches(held, lease):
                raise ValueError("changed-lease")
            fcntl.flock(lease_fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        try:
            value = physical(path)
        except FileNotFoundError:
            value = None
        if value is not None and (
                not stat.S_ISDIR(value.st_mode) or value.st_uid != os.getuid()
                or stat.S_IMODE(value.st_mode) != 0o700
                or not matches(value, candidate["identity"])):
            raise ValueError("changed-directory")
        if lease is None and pending is None:
            if scan is None:
                raise ValueError("process-census-unavailable")
            processes, references = scan
            if any(target in references for target in candidate["targets"]):
                raise ValueError("process-references")
            if candidate.get("settledInstallation"):
                # The caller owns the native mutex and seals the exact settled
                # installation. This mode never admits an unregistered orphan.
                if value is None:
                    raise ValueError("missing-settled-installation")
                if sys.platform == "linux" and not isinstance(references, LinuxReferences):
                    raise ValueError("process-census-unavailable")
                verify_installation_volume(path, value.st_dev,
                                           references if isinstance(references, LinuxReferences) else None)
                if not matches(physical(path), candidate["identity"]):
                    raise ValueError("changed-directory")
                if candidate.get("checkOnly"):
                    return {"id": candidate["id"], "state": "verified"}
                modified = None
            elif candidate.get("orphan"):
                modified = newest_mtime(path, value) if value is not None else now
            elif (legacy := candidate.get("legacy")) is not None:
                recorded = legacy.get("createdMs")
                recorded = recorded if isinstance(recorded, (int, float)) and math.isfinite(recorded) and recorded > 0 else None
                modified = value.st_mtime if value is not None else legacy.get("modifiedMs", 0) / 1000
                if value is None and (recorded is None or modified <= 0):
                    raise ValueError("missing-anchor-timestamp")
                created = getattr(value, "st_birthtime", None) if value is not None else None
                created_ms = created * 1000 if created else (recorded or modified * 1000)
                start = processes.get(int(legacy["pid"]))
                # A later incarnation cannot own this older anchor. Seconds that
                # overlap remain ambiguous, including Darwin's second precision.
                if start is not None and math.floor(start / 1000) <= math.floor(created_ms / 1000):
                    raise ValueError("creator-live")
            else:
                raise ValueError("missing-retirement-evidence")
            if modified is not None and (not math.isfinite(modified) or now - modified <= DAY_SECONDS):
                raise ValueError("recent-directory")
        if value is not None:
            if not matches(physical(path), candidate["identity"]):
                raise ValueError("changed-directory")
            # rmtree unlinks child symlinks; it never traverses their targets.
            if candidate.get("settledInstallation"):
                remove_settled_installation(path, candidate["identity"])
            else:
                shutil.rmtree(path)
        return {"id": candidate["id"], "state": "retired"}
    except BlockingIOError:
        return {"id": candidate["id"], "state": "blocked", "reason": "lease-held"}
    except (OSError, ValueError) as error:
        reason = str(error) if isinstance(error, ValueError) else errno.errorcode.get(error.errno, "filesystem-error")
        return {"id": candidate["id"], "state": "blocked", "reason": reason}
    finally:
        if lease_fd is not None:
            os.close(lease_fd)


def batch(request):
    candidates = request["candidates"]
    targets = {target for item in candidates if item.get("lease") is None or item.get("pending") is not None for target in item["targets"]}
    scan = None
    failure = None
    if targets:
        try:
            scan = process_scan(targets, strict=any(item.get("settledInstallation") for item in candidates))
        except CensusFailure as error:
            failure = {"phase": error.phase, "category": error.category}
        except (OSError, ValueError, StopIteration, IndexError, subprocess.SubprocessError):
            failure = {"phase": "census", "category": "unavailable"}
    results = []
    removed = 0
    for item in candidates:
        if removed >= request.get("limit", 4):
            results.append({"id": item["id"], "state": "blocked", "reason": "batch-budget"})
            continue
        result = retire(item, scan, time.time())
        if item.get("settledInstallation") and result.get("reason") == "process-census-unavailable":
            result["census"] = failure or {"phase": "census", "category": "unavailable"}
        removed += result["state"] == "retired"
        results.append(result)
    return {"results": results}


def main(args):
    if len(args) == 2 and args[0] == "shared":
        shared(int(args[1]))
    elif args == ["retire"]:
        print(json.dumps(batch(json.load(sys.stdin))))
    else:
        raise ValueError("expected shared FD or retire")


if __name__ == "__main__":
    main(sys.argv[1:])
