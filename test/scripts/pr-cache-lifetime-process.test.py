"""PR cache kernel-lease and retirement safety contracts (stdlib only)."""

import ctypes
from contextlib import ExitStack, contextmanager
import errno
import importlib.util
import io
import os
import resource
import select
import shutil
import socket
from pathlib import Path
import subprocess
import sys
import tempfile
import time
from types import SimpleNamespace
import unittest
from unittest import mock


HELPER = Path(__file__).resolve().parents[2] / "scripts/pr-lib/cache-lifetime-process.py"
SPEC = importlib.util.spec_from_file_location("cache_lifetime_process", HELPER)
OWNER = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(OWNER)


def identity(path):
    value = os.lstat(path)
    return {key: str(getattr(value, "st_" + key)) for key in ("dev", "ino", "uid", "mode")}


def empty_references(path):
    references = OWNER.FileReferences()
    if sys.platform == "linux":
        proc_fd = os.open("/proc", os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
        fd = None
        try:
            try:
                references.view = OWNER.linux_mount_view(proc_fd, None, "fixture")
            except OWNER.CensusFailure as error:
                if error.category != "pid-namespace-mismatch" or os.readlink("/proc/self") != str(os.getpid()) or os.readlink("/proc/self/ns/pid") == "pid:[4026531836]":
                    raise
                candidate = {"id": "fixture", "path": str(path), "identity": identity(path),
                             "targets": [str(path)], "settledInstallation": True, "checkOnly": True}
                result = OWNER.batch({"candidates": [candidate], "limit": 1, "timeoutMs": 55_000})["results"][0]
                expected = {"id": "fixture", "state": "blocked", "reason": "process-census-unavailable",
                            "census": {"phase": "before", "category": "pid-namespace-mismatch"}}
                if result != expected or not os.path.isdir(path):
                    raise AssertionError(result)
                raise unittest.SkipTest("native selected installation fixture requires the initial PID namespace")
            fd = os.open(path, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
            _, mount = OWNER.descriptor_volume(fd, proc_fd, references.view)
            row = references.view["rows"][mount]
            if row["type"] != "ext4":
                candidate = {"id": "fixture", "path": str(path), "identity": identity(path),
                             "targets": [str(path)], "settledInstallation": True, "checkOnly": True}
                category = "mount-input" if row["device"] != OWNER.object_identity(os.fstat(fd))[:2] else "filesystem-unsupported"
                result = OWNER.retire(candidate, ({}, references), time.time())
                expected = {"id": "fixture", "state": "blocked", "reason": "process-census-unavailable",
                            "census": {"phase": "installation", "category": category}}
                if result != expected:
                    raise AssertionError(result)
                if not os.path.isdir(path):
                    raise AssertionError("unsupported fixture path was removed")
                raise unittest.SkipTest("native selected installation fixture requires ext4")
        finally:
            if fd is not None:
                os.close(fd)
            os.close(proc_fd)
    return references


class DarwinCensusTests(unittest.TestCase):
    def record(self, pid=None, name="/fixture/file"):
        return (f"p{pid or os.getpid()}\0u{os.getuid()}\0\n"
                "fcwd\0tDIR\0D0x1000001\0i1\0n/fixture\0\n"
                f"ftxt\0tREG\0D0x1000001\0i2\0n{name}\0\n")

    def test_requires_complete_nul_framed_owned_file_and_mapping_records(self):
        valid = self.record()
        self.assertEqual(OWNER.darwin_files(valid, {"/fixture"}), ({os.getpid()}, {"/fixture"}))
        for output in ("", valid.rstrip("\0\n"), valid.replace("fcwd\0tDIR\0D0x1000001\0i1\0n/fixture\0\n", ""),
                       valid.replace("ftxt", "fNOFD"), valid.replace("tREG", "tunknown"),
                       valid.replace("n/fixture/file", "n/fixture/file (stat: Permission denied)"),
                       valid.replace("n/fixture/file", "nunknown"),
                       valid.replace("n/fixture/file", "n/volume -- tail"), valid.replace("tREG\0", ""),
                       valid.replace(f"u{os.getuid()}", f"u{os.getuid() + 1}"),
                       valid + valid, valid.replace("tREG\0", "tREG\0tREG\0")):
            with self.subTest(output=output), self.assertRaises(ValueError):
                OWNER.darwin_files(output, {"/fixture"})

    def test_file_identity_fields_are_required_exact_and_full_width(self):
        valid = self.record().replace("i2\0", "i9223372036854775825\0")
        references = OWNER.darwin_files(valid, set())[1]
        self.assertIn((1, 1, 9223372036854775825), references.objects)
        self.assertIn((255, 16777215, 9223372036854775825),
                      OWNER.darwin_files(valid.replace("D0x1000001", "D0xffffffff"), set())[1].objects)
        for field, replacement in (("D0x1000001\0", ""), ("i1\0", ""),
                ("D0x1000001\0", "D0x1000001\0D0x1000001\0"), ("i1\0", "i1\0i1\0"),
                ("D0x1000001", "D123"), ("D0x1000001", "D0x100000000"),
                ("i1\0", "i-1\0"), ("i1\0", "i1.0\0"), ("i1\0", "i18446744073709551616\0")):
            with self.subTest(replacement=replacement), self.assertRaises(OWNER.CensusFailure):
                OWNER.darwin_files(valid.replace(field, replacement), set())
        output = valid + "f7\0tPIPE\0D0x123\0i99\0n->0x123\0\n"
        self.assertEqual(OWNER.darwin_files(output, set())[1].objects, references.objects)
        with self.assertRaises(OWNER.CensusFailure):
            OWNER.darwin_files(output.replace("i99", "iunknown"), set())

    def test_nonfile_descriptors_require_known_complete_shapes(self):
        for kind, name in (("unix", "->0x123"), ("unix", "/fixture/socket"),
                           ("PIPE", "->0x123"), ("KQUEUE", "count=0, state=0"),
                           ("IPv4", "127.0.0.1:1234"), ("IPv6", "[::1]:1234")):
            with self.subTest(kind=kind):
                output = self.record() + f"f7\0t{kind}\0n{name}\0\n"
                self.assertEqual(OWNER.darwin_files(output, {"/fixture"})[1], {"/fixture"})
                for unknown in ("unknown", "can't get socket info", "/volume -- tail"):
                    with self.assertRaises(OWNER.CensusFailure):
                        OWNER.darwin_files(self.record() + f"f7\0t{kind}\0n{unknown}\0\n", set())
        with self.assertRaises(OWNER.CensusFailure):
            OWNER.darwin_files(self.record() + "f7\0tPSXSHM\0nunknown\0\n", set())

    def scan(self, *, files=None, after=None, births=None, foreign=False):
        started = "Fri Jan 15 08:00:00 2027"
        line = f"{os.getpid()} {os.getuid()} {started}\n"
        if foreign:
            line += f"1 -2 {started}\n"
        replies = [(line, 2147483647), (self.record() if files is None else files, 2147483647),
                   (line if after is None else after, 2147483647)]
        with mock.patch.object(OWNER, "capture_census", side_effect=replies), \
                mock.patch.object(OWNER, "darwin_incarnation", side_effect=births or [(1800000000, 10)] * 2):
            return OWNER.darwin_scan({"/fixture"}, strict=True)

    def test_complete_selected_census_and_fixed_failure_categories(self):
        self.assertEqual(self.scan()[1], {"/fixture"})
        self.assertEqual(self.scan(foreign=True)[1], {"/fixture"})
        for kwargs, expected in (({"files": "p1\0\n"}, "files/incomplete"),
                                 ({"after": ""}, "after/incomplete"),
                                 ({"after": "malformed\n"}, "after/malformed"),
                                 ({"births": [(1800000000, 10), (1800000000, 11)]}, "after/incarnation-changed"),
                                 ({"births": [OWNER.CensusFailure("before", "identity-denied")]}, "before/identity-denied")):
            with self.subTest(expected=expected), self.assertRaisesRegex(OWNER.CensusFailure, expected):
                self.scan(**kwargs)

    def test_native_identity_failures_have_fixed_phase_and_category(self):
        for changes, size, error, expected in (({}, 0, errno.EPERM, "identity-denied"),
                ({}, 0, 0, "identity-short-read"), ({"pid": 0}, 136, 0, "identity-mismatch"),
                ({"uid": os.getuid() + 1}, 136, 0, "identity-mismatch"),
                ({"status": 0}, 136, 0, "identity-nonlive"),
                ({"start_usec": 1000000}, 136, 0, "identity-invalid-birth")):
            def query(pid, flavor, arg, pointer, length):
                info = ctypes.cast(pointer, ctypes.POINTER(OWNER.DarwinBsdInfo)).contents
                for key, value in {"pid": pid, "uid": os.getuid(), "status": 2,
                                   "start_sec": 1800000000, "start_usec": 10, **changes}.items():
                    setattr(info, key, value)
                ctypes.set_errno(error)
                return size
            lib = mock.Mock()
            lib.proc_pidinfo = mock.Mock(side_effect=query)
            with self.subTest(expected=expected), mock.patch.object(OWNER.ctypes, "CDLL", return_value=lib), \
                    self.assertRaisesRegex(OWNER.CensusFailure, "after/" + expected):
                OWNER.darwin_incarnation(os.getpid(), "after")

    def test_capture_bounds_ongoing_stdout_stderr_and_hung_children(self):
        launch = subprocess.Popen
        for code, expected in (("import os\nwhile True: os.write(1, b'x'*65536)", "capture-budget"),
                ("import os\nwhile True: os.write(2, b'x'*65536)", "capture-diagnostic"),
                ("import time; time.sleep(60)", "capture-timeout"),
                ("import os,time; os.close(1); os.close(2); time.sleep(60)", "capture-timeout")):
            children = []
            def start(*args, **kwargs):
                child = launch(*args, **kwargs)
                children.append(child)
                return child
            with self.subTest(expected=expected), \
                    mock.patch.object(OWNER, "CENSUS_CHILD_SECONDS", 0.8), \
                    mock.patch.object(OWNER, "CENSUS_OUTPUT_BYTES", 131072), \
                    mock.patch.object(OWNER.subprocess, "Popen", side_effect=start):
                started = time.monotonic()
                try:
                    with self.assertRaisesRegex(OWNER.CensusFailure, "files/" + expected):
                        OWNER.capture_census([sys.executable, "-IB", "-c", code], os.environ, (), "files")
                    self.assertLess(time.monotonic() - started, 2)
                    self.assertEqual(len(children), 1)
                    self.assertIsNotNone(children[0].returncode)
                    self.assertTrue(children[0].stdout.closed)
                    self.assertTrue(children[0].stderr.closed)
                finally:
                    for child in children:
                        if child.poll() is None:
                            child.kill()
                            child.wait(timeout=5)

    def test_capture_preserves_explicit_inherited_descriptors(self):
        read_fd, write_fd = os.pipe()
        try:
            os.write(write_fd, b"fixture")
            os.close(write_fd)
            write_fd = None
            code = f"import os; os.write(1, os.read({read_fd}, 7))"
            output, _ = OWNER.capture_census([sys.executable, "-IB", "-c", code], os.environ,
                                             (read_fd,), "files")
            self.assertEqual(output, "fixture")
        finally:
            os.close(read_fd)
            if write_fd is not None:
                os.close(write_fd)

    def test_selected_capture_budget_reaps_its_child_and_preserves_inherited_mutex(self):
        launch = subprocess.Popen
        children = []
        def start(*args, **kwargs):
            child = launch(*args, **kwargs)
            children.append(child)
            return child
        with tempfile.TemporaryDirectory(prefix="pr-budget-") as root:
            path = Path(root) / "lifetime"
            fd = os.open(path, os.O_CREAT | os.O_EXCL | os.O_RDWR, 0o600)
            try:
                OWNER.shared(fd)
                budget = OWNER.RetirementBudget(800)
                budget.fds = (fd,)
                code = "import os,sys,time; os.fstat(int(sys.argv[1])); time.sleep(60)"
                try:
                    with mock.patch.object(OWNER.subprocess, "Popen", side_effect=start), \
                            self.assertRaisesRegex(OWNER.CensusFailure, "files/capture-timeout"):
                        OWNER.capture_census([sys.executable, "-IB", "-c", code, str(fd)],
                                             os.environ, (), "files", budget)
                    self.assertEqual(len(children), 1)
                    self.assertIsNotNone(children[0].poll())
                finally:
                    for child in children:
                        if child.poll() is None:
                            child.kill()
                            child.wait(timeout=2)
            finally:
                os.close(fd)
            with path.open("r+") as probe:
                OWNER.fcntl.flock(probe.fileno(), OWNER.fcntl.LOCK_EX | OWNER.fcntl.LOCK_NB)

    def test_selected_budget_is_required_validated_and_not_reset_between_captures(self):
        candidate = {"settledInstallation": True}
        for value in (None, 0, -1, True, 1.5, 60001):
            with self.subTest(value=value), mock.patch.object(OWNER, "process_scan") as scan, \
                    self.assertRaisesRegex(ValueError, "invalid-selected-timeout"):
                OWNER.batch({"candidates": [candidate], "timeoutMs": value})
            scan.assert_not_called()
        clock = [0.0]
        with mock.patch.object(OWNER.time, "monotonic", side_effect=lambda: clock[0]):
            budget = OWNER.RetirementBudget(1000)
            self.assertEqual(budget.remaining(), 1)
            clock[0] = 0.75
            self.assertEqual(budget.remaining(), 0.25)
            clock[0] = 1.0
            with mock.patch.object(OWNER.subprocess, "Popen") as launch, \
                    self.assertRaisesRegex(ValueError, "operation-timeout"):
                OWNER.capture_census(["unlaunched"], {}, (), "files", budget)
            launch.assert_not_called()

    def test_selected_capture_can_exceed_legacy_fifteen_seconds_without_reset(self):
        for selected in (False, True):
            with self.subTest(selected=selected):
                clock = [0.0]
                child = mock.MagicMock()
                child.returncode = 0
                child.poll.return_value = 0
                child.stdout.fileno.return_value = 101
                child.stderr.fileno.return_value = 102
                pending = {}
                selector = mock.MagicMock()
                selector.__enter__.return_value = selector
                selector.register.side_effect = lambda stream, events: pending.setdefault(stream, events)
                selector.unregister.side_effect = lambda stream: pending.pop(stream)
                selector.get_map.side_effect = lambda: pending
                calls = [0]
                def ready(timeout):
                    self.assertGreater(timeout, 0)
                    calls[0] += 1
                    clock[0] = 20.0 if calls[0] == 1 else 25.0
                    streams = [child.stdout] if calls[0] == 1 else [child.stdout, child.stderr]
                    return [(SimpleNamespace(fileobj=stream, fd=stream.fileno()), 1) for stream in streams]
                selector.select.side_effect = ready
                with mock.patch.object(OWNER.time, "monotonic", side_effect=lambda: clock[0]), \
                        mock.patch.object(OWNER.subprocess, "Popen", return_value=child), \
                        mock.patch.object(OWNER.selectors, "DefaultSelector", return_value=selector), \
                        mock.patch.object(OWNER.os, "set_blocking"), \
                        mock.patch.object(OWNER.os, "read", side_effect=[b"fixture", b"", b""]):
                    budget = OWNER.RetirementBudget(60000) if selected else None
                    if selected:
                        self.assertEqual(OWNER.capture_census(["fixture"], {}, (), "files", budget)[0], "fixture")
                        self.assertEqual(budget.remaining(), 35.0)
                        self.assertEqual(child.wait.call_args.kwargs["timeout"], 35.0)
                    else:
                        with self.assertRaisesRegex(OWNER.CensusFailure, "files/capture-timeout"):
                            OWNER.capture_census(["fixture"], {}, (), "files")
                child.stdout.close.assert_called_once()
                child.stderr.close.assert_called_once()

    def test_reap_failure_survives_expired_selected_budget(self):
        clock = [0.0]
        candidate = {"id": "fixture", "path": "/fixture/unopened",
                     "targets": ["/fixture/unopened"], "settledInstallation": True}
        def unfinished(*args, **kwargs):
            clock[0] = 2.0
            raise OWNER.CensusFailure("files", "capture-reap-timeout")
        with mock.patch.object(OWNER.time, "monotonic", side_effect=lambda: clock[0]), \
                mock.patch.object(OWNER, "process_scan", side_effect=unfinished), \
                mock.patch.object(OWNER.os, "lstat") as inspect:
            result = OWNER.batch({"candidates": [candidate], "timeoutMs": 1000})
        inspect.assert_not_called()
        self.assertTrue(result["incompleteChild"])
        self.assertEqual(result["results"], [{
            "id": "fixture", "state": "blocked", "reason": "operation-timeout",
            "census": {"phase": "files", "category": "capture-reap-timeout"},
        }])

    def test_ordinary_timeout_does_not_drain_pipes_again_after_kill(self):
        child = mock.MagicMock()
        child.__enter__.return_value = child
        child.communicate.side_effect = subprocess.TimeoutExpired("fixture", 15)
        with mock.patch.object(OWNER.subprocess, "Popen", return_value=child), \
                self.assertRaises(subprocess.TimeoutExpired):
            OWNER.darwin_scan(set())
        child.communicate.assert_called_once_with(None, timeout=15)
        child.kill.assert_called_once_with()
        child.wait.assert_called_once_with()

    @unittest.skipUnless(sys.platform == "darwin", "Darwin native file census")
    def test_native_cwd_descriptor_and_closed_descriptor_mapping(self):
        with tempfile.TemporaryDirectory(prefix="pr-h-") as root:
            directory = Path(root).resolve()
            opened, mapped = directory / "opened", directory / "mapped"
            opened.write_bytes(b"x" * 4096)
            mapped.write_bytes(b"x" * 4096)
            code = """import os, sys, mmap, ctypes, socket, select
os.chdir(sys.argv[1])
held = open('opened', 'rb')
left, right = socket.socketpair()
queue = select.kqueue()
network4 = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
network4.bind(('127.0.0.1', 0))
network4.listen(1)
network6 = socket.socket(socket.AF_INET6, socket.SOCK_STREAM)
network6.bind(('::1', 0))
network6.listen(1)
endpoint = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
endpoint.bind(os.path.join(sys.argv[1], 'socket'))
fd = os.open('mapped', os.O_RDONLY)
lib = ctypes.CDLL('/usr/lib/libSystem.B.dylib', use_errno=True)
lib.mmap.argtypes = [ctypes.c_void_p, ctypes.c_size_t, ctypes.c_int, ctypes.c_int, ctypes.c_int, ctypes.c_int64]
lib.mmap.restype = ctypes.c_void_p
lib.munmap.argtypes = [ctypes.c_void_p, ctypes.c_size_t]
lib.munmap.restype = ctypes.c_int
region = lib.mmap(None, 4096, mmap.PROT_READ, mmap.MAP_PRIVATE, fd, 0)
assert region != ctypes.c_void_p(-1).value
os.close(fd)
print(os.getpid(), flush=True)
sys.stdin.buffer.read(1)
assert lib.munmap(region, 4096) == 0
held.close()
queue.close()
network4.close()
network6.close()
left.close()
right.close()
endpoint.close()
"""
            child = subprocess.Popen([sys.executable, "-I", "-B", "-c", code, str(directory)],
                                     stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                                     text=True)
            try:
                self.assertEqual(int(child.stdout.readline()), child.pid)
                first = OWNER.darwin_incarnation(child.pid)
                result = subprocess.run(["/usr/sbin/lsof", "-nP", "+w", "-a", "-u", str(os.getuid()),
                                         "-p", str(child.pid), "-F0pufntDi"], capture_output=True,
                                        text=True, timeout=15, check=True)
                self.assertEqual(result.stderr, "")
                self.assertEqual(first, OWNER.darwin_incarnation(child.pid))
                targets = {str(directory), str(opened), str(mapped), str(directory / "socket")}
                pids, references = OWNER.darwin_files(result.stdout, targets)
                self.assertEqual(pids, {child.pid})
                self.assertEqual(references, targets)
                records = result.stdout.split("\nf")
                self.assertTrue(any("tKQUEUE\0" in record for record in records))
                self.assertGreaterEqual(sum("tunix\0" in record for record in records), 3)
                for kind in ("IPv4", "IPv6", "PIPE"):
                    self.assertTrue(any(f"t{kind}\0" in record for record in records))
                self.assertTrue(any(record.startswith("txt\0") and f"n{mapped}\0" in record for record in records))
                self.assertFalse(any(record[:1].isdigit() and f"n{mapped}\0" in record for record in records))
                candidate = {"id": "fixture", "path": str(directory), "identity": identity(directory),
                             "targets": [str(directory)], "settledInstallation": True}
                self.assertEqual(OWNER.retire(candidate, ({child.pid: first[0] * 1000}, references),
                                             time.time())["reason"], "process-references")
                self.assertTrue(opened.exists())
                self.assertTrue(mapped.exists())
            finally:
                child.stdin.close()
                try:
                    child.wait(timeout=5)
                except subprocess.TimeoutExpired:
                    child.kill()
                    child.wait(timeout=5)
                child.stdout.close()
                child.stderr.close()


    @unittest.skipUnless(sys.platform == "darwin", "Darwin aliased descriptor and mapping fixture")
    def test_native_external_hardlinks_match_descriptor_and_closed_fd_mapping_identities(self):
        with tempfile.TemporaryDirectory(prefix="pr-darwin-alias-") as raw:
            root = Path(raw).resolve()
            selected, outside = root / "selected", root / "outside"
            selected.mkdir(mode=0o700)
            outside.mkdir(mode=0o700)
            for name in ("held", "mapped"):
                (selected / name).write_bytes(b"x" * 4096)
                os.link(selected / name, outside / name)
            code = """import ctypes, os, sys
os.chdir(sys.argv[1])
held = os.open('held', os.O_RDONLY)
fd = os.open('mapped', os.O_RDONLY)
lib = ctypes.CDLL(None, use_errno=True)
lib.mmap.argtypes = [ctypes.c_void_p, ctypes.c_size_t, ctypes.c_int, ctypes.c_int, ctypes.c_int, ctypes.c_int64]
lib.mmap.restype = ctypes.c_void_p
lib.munmap.argtypes = [ctypes.c_void_p, ctypes.c_size_t]
region = lib.mmap(None, 4096, 1, 2, fd, 0)
assert region != ctypes.c_void_p(-1).value
os.close(fd)
print('ready', flush=True)
sys.stdin.buffer.read(1)
assert lib.munmap(region, 4096) == 0
os.close(held)
"""
            child = subprocess.Popen([sys.executable, "-IB", "-c", code, str(outside)],
                                     stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True)
            try:
                self.assertTrue(select.select([child.stdout], [], [], 6)[0])
                self.assertEqual(child.stdout.readline().strip(), "ready")
                first = OWNER.darwin_incarnation(child.pid)
                captured = subprocess.run(["/usr/sbin/lsof", "-nP", "+w", "-a", "-u", str(os.getuid()),
                                           "-p", str(child.pid), "-F0pufntDi"], capture_output=True,
                                          text=True, check=True, timeout=15)
                self.assertEqual(captured.stderr, "")
                self.assertEqual(first, OWNER.darwin_incarnation(child.pid))
                pids, references = OWNER.darwin_files(captured.stdout, {str(selected)})
                self.assertEqual(pids, {child.pid})
                self.assertEqual(references, set())
                for name in ("held", "mapped"):
                    self.assertIn(OWNER.object_identity((selected / name).stat()), references.objects)
                records = captured.stdout.split("\nf")
                self.assertTrue(any(row.startswith("txt\0") and f"n{outside / 'mapped'}\0" in row for row in records))
                self.assertFalse(any(row[:1].isdigit() and f"n{outside / 'mapped'}\0" in row for row in records))
                candidate = {"id": "fixture", "path": str(selected), "identity": identity(selected),
                             "targets": [str(selected)], "settledInstallation": True, "checkOnly": True}
                self.assertEqual(OWNER.retire(candidate, ({child.pid: first[0] * 1000}, references),
                                              time.time())["reason"], "process-references")
                self.assertTrue((selected / "held").exists())
            finally:
                child.stdin.close()
                try:
                    child.wait(timeout=5)
                except subprocess.TimeoutExpired:
                    child.kill()
                    child.wait(timeout=5)
                child.stdout.close()
                child.stderr.close()


class LinuxTaskCensusTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(prefix="pr-task-census-")
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name).resolve()
        self.proc = self.root / "proc"
        self.proc.mkdir()
        (self.proc / "stat").write_text("btime 1000\n")
        self.target = self.root / "target"
        self.target.mkdir(mode=0o700)
        (self.target / "held").write_bytes(b"fixture")
        self.elsewhere = self.root / "elsewhere"
        self.elsewhere.mkdir()
        self.pipe = self.root / "pipe"
        os.mkfifo(self.pipe, 0o600)
        self.pid = os.getpid()
        self.tid = self.pid + 1
        self.process = self.proc / str(self.pid)
        self.process.mkdir()
        self.tasks = self.process / "task"
        self.tasks.mkdir()
        (self.proc / "self").symlink_to(str(self.pid))
        (self.process / "ns").mkdir()
        (self.process / "ns/pid").symlink_to("pid:[4026531836]")
        (self.process / "fdinfo").mkdir()
        device = self.proc.stat().st_dev
        dev = f"{os.major(device)}:{os.minor(device)}"
        (self.process / "mountinfo").write_text(
            f"1 0 {dev} / / rw - ext4 /fixture rw\n"
            f"2 1 {dev} / /proc rw,nosuid,nodev,noexec - proc proc rw\n"
            f"3 2 {dev} / /proc/sys ro - proc proc ro\n")
        for path, tid in ((self.process, self.pid), (self.tasks / str(self.pid), self.pid),
                          (self.tasks / str(self.tid), self.tid)):
            path.mkdir(exist_ok=True)
            self.write_identity(path, tid)
            (path / "cwd").symlink_to(self.elsewhere)
            (path / "fd").mkdir()
            (path / "fd/0").symlink_to("pipe:[42]")
            (path / "maps").write_text("1000-2000 r--p 00000000 00:01 1 /elsewhere/file\n")

    def write_identity(self, path, tid, *, count=2, birth=100, state="S", uid=None, group=None):
        fields = [state] + ["0"] * 49
        fields[17], fields[19] = str(count), str(birth)
        (path / "stat").write_text(f"{tid} (fixture) " + " ".join(fields) + "\n")
        uid = os.getuid() if uid is None else uid
        group = self.pid if group is None else group
        (path / "status").write_text(f"Pid:\t{tid}\nTgid:\t{group}\nUid:\t{uid}\t{uid}\t{uid}\t{uid}\n")

    def other_group(self, leader_uid, member_uid):
        pid = self.pid + 10
        root = self.proc / str(pid)
        for path, tid, uid in ((root, pid, leader_uid), (root / "task" / str(pid), pid, leader_uid),
                               (root / "task" / str(pid + 1), pid + 1, member_uid)):
            path.mkdir(parents=True, exist_ok=True)
            self.write_identity(path, tid, uid=uid, group=pid)
        return root

    def scan(self, strict=True, hook=None, directory_uid=None, descriptor_guard=False, objects=None, fdinfo=None, operation=None):
        native = {name: getattr(os, name) for name in ("stat", "fstat", "open", "close", "scandir", "listdir", "readlink")}
        actual_open = open
        active_descriptors = set()
        descriptors = {}
        def canonical(path, kwargs):
            if isinstance(path, int):
                return descriptors.get(path, path)
            if "dir_fd" in kwargs:
                path = os.path.normpath(str(descriptors[kwargs["dir_fd"]]) + "/" + os.fspath(path))
            return os.fspath(path)
        def mapped(path):
            return str(self.proc) + path[5:] if isinstance(path, str) and (path == "/proc" or path.startswith("/proc/")) else path
        def call(name, path, *args, **kwargs):
            if name == "close":
                descriptors.pop(path, None)
                return native[name](path)
            if name == "fstat":
                return native[name](path)
            logical = canonical(path, kwargs)
            if hook:
                hook(name, logical)
            if descriptor_guard and name == "readlink" and "/fd/" in str(logical) and str(Path(logical).parent) not in active_descriptors:
                raise FileNotFoundError(errno.ENOENT, "closed census descriptor")
            if name == "open" and str(logical).startswith("/proc/self/fdinfo/"):
                target = int(str(logical).rsplit("/", 1)[1])
                value = native["fstat"](target)
                text = f"pos:\t0\nflags:\t0100000\nmnt_id:\t2\nino:\t{value.st_ino}\n"
                if fdinfo is not None:
                    text = fdinfo(descriptors.get(target), text)
                writer = native["open"](path, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600, **kwargs)
                with os.fdopen(writer, "w") as info:
                    info.write(text)
            if name == "stat" and objects is not None and str(logical) in objects:
                value = objects[str(logical)]
            elif name == "stat" and str(logical).endswith("/fd/0"):
                value = native["stat"](self.pipe)
            else:
                value = native[name](path if isinstance(path, int) or "dir_fd" in kwargs else mapped(logical), *args, **kwargs)
            if name == "open":
                descriptors[value] = logical
            if descriptor_guard and name == "scandir" and str(logical).endswith("/fd"):
                @contextmanager
                def opened():
                    with value as stream:
                        active_descriptors.add(str(logical))
                        try:
                            yield stream
                        finally:
                            active_descriptors.remove(str(logical))
                return opened()
            if name == "stat" and directory_uid is not None:
                fields = list(value)
                fields[4] = directory_uid
                return os.stat_result(fields)
            return value
        def source(path, *args, **kwargs):
            if hook:
                hook("open", path)
            return actual_open(mapped(path), *args, **kwargs)
        with ExitStack() as stack:
            for name in native:
                stack.enter_context(mock.patch.object(OWNER.os, name,
                    side_effect=lambda path, *a, _name=name, **kw: call(_name, path, *a, **kw)))
            stack.enter_context(mock.patch("builtins.open", side_effect=source))
            stack.enter_context(mock.patch.object(OWNER.os, "sysconf", return_value=100))
            return OWNER.linux_scan({str(self.target)}, strict=strict, operation=operation)

    def test_nonleader_cwd_fd_and_maps_are_required_beyond_leader_negative_control(self):
        thread = self.tasks / str(self.tid)
        for kind in ("cwd", "fd", "maps"):
            with self.subTest(kind=kind):
                path = thread / ("fd/3" if kind == "fd" else kind)
                if kind == "maps":
                    original = path.read_text()
                    path.write_text(f"1000-2000 r--p 00000000 00:01 1 {self.target}/mapped\n")
                else:
                    original = os.readlink(path) if path.is_symlink() else None
                    if original is not None:
                        path.unlink()
                    path.symlink_to(self.target if kind == "cwd" else self.target / "held")
                try:
                    self.assertNotIn(str(self.target), self.scan(strict=False)[1])
                    scan = self.scan()
                    self.assertIn(str(self.target), scan[1])
                    candidate = {"id": "fixture", "path": str(self.target), "identity": identity(self.target),
                                 "targets": [str(self.target)], "settledInstallation": True, "checkOnly": True}
                    self.assertEqual(OWNER.retire(candidate, scan, time.time())["reason"], "process-references")
                finally:
                    if kind == "maps":
                        path.write_text(original)
                    else:
                        path.unlink()
                        if original is not None:
                            path.symlink_to(original)

    def test_selected_scan_can_exceed_legacy_forty_five_seconds(self):
        for selected in (False, True):
            with self.subTest(selected=selected):
                clock = [0.0]
                def advance(name, path):
                    if str(path).endswith("/cwd"):
                        clock[0] = 46.0
                with mock.patch.object(OWNER.time, "monotonic", side_effect=lambda: clock[0]):
                    budget = OWNER.RetirementBudget(60000) if selected else None
                    if selected:
                        self.assertEqual(self.scan(hook=advance, operation=budget)[1], set())
                        self.assertEqual(budget.remaining(), 14.0)
                    else:
                        with self.assertRaisesRegex(OWNER.CensusFailure, "files/budget"):
                            self.scan(hook=advance)

    def test_descriptor_iterator_remains_open_until_its_own_reference_is_observed(self):
        self.assertEqual(self.scan(descriptor_guard=True)[1], set())

    @contextmanager
    def fixture_installation_view(self):
        with mock.patch.object(OWNER, "linux_verification_proc",
                               side_effect=lambda view: os.open(self.proc, os.O_RDONLY | os.O_DIRECTORY)), \
                mock.patch.object(OWNER, "descriptor_volume", side_effect=lambda fd, *args: (os.fstat(fd).st_dev, 1)):
            yield

    def test_mount_policy_and_hidden_census_inputs_refuse_before_process_reads(self):
        path = self.process / "mountinfo"
        original = path.read_text()
        cases = [(original.replace("- proc proc rw", "- proc proc rw," + option), "mount-policy")
                 for option in ("hidepid=1", "hidepid=2", "hidepid=ptraceable", "subset=pid", "unknown=1")]
        cases += [(original + f"4 2 0:1 / {point} rw - tmpfs tmpfs rw\n", "mount-hidden")
                  for point in ("/proc", "/proc/stat", f"/proc/{self.pid}", "/proc/self",
                                "/proc/thread-self", f"/proc/{self.pid}/task/{self.tid}/fd")]
        for text, category in cases:
            paths = []
            try:
                path.write_text(text)
                with self.subTest(category=category), self.assertRaisesRegex(OWNER.CensusFailure, "before/" + category):
                    self.scan(hook=lambda operation, name: paths.append(str(name)) if operation == "open" else None)
                self.assertFalse(any(name.endswith("/status") for name in paths))
            finally:
                path.write_text(original)
        for option in ("hidepid=0", "hidepid=off"):
            try:
                path.write_text(original.replace("- proc proc rw", "- proc proc rw," + option))
                self.assertEqual(self.scan()[1], set())
            finally:
                path.write_text(original)

    def test_proc_view_requires_matching_initial_pid_namespace_without_opening_it(self):
        namespace = self.process / "ns/pid"
        for name in ("pid:[4026531837]", "malformed", None):
            namespace.unlink()
            if name is not None:
                namespace.symlink_to(name)
            try:
                category = "unavailable" if name is None else "mismatch"
                with self.subTest(namespace=name), self.assertRaisesRegex(OWNER.CensusFailure, "before/pid-namespace-" + category):
                    self.scan()
            finally:
                if name is not None:
                    namespace.unlink()
                namespace.symlink_to("pid:[4026531836]")
        link = self.proc / "self"
        other = self.proc / str(self.pid + 1) / "ns"
        other.mkdir(parents=True)
        (other / "pid").symlink_to("pid:[4026531836]")
        link.unlink()
        link.symlink_to(str(self.pid + 1))
        try:
            with self.assertRaisesRegex(OWNER.CensusFailure, "before/pid-namespace-mismatch"):
                self.scan()
        finally:
            link.unlink()
            link.symlink_to(str(self.pid))
            (other / "pid").unlink()
            other.rmdir()
            other.parent.rmdir()
        opened = []
        references = self.scan(hook=lambda operation, name: opened.append(str(name)) if operation == "open" else None)[1]
        self.assertEqual(references.view["namespace"], (str(self.pid), "pid:[4026531836]"))
        self.assertFalse(any("/ns/" in name for name in opened))

    def test_namespace_change_within_view_or_after_file_scan_refuses(self):
        namespace = self.process / "ns/pid"
        for when in ("bracket", "after"):
            count = 0
            changed = False
            def change(operation, path):
                nonlocal count, changed
                if operation == "readlink" and str(path) == "/proc/self/ns/pid":
                    count += 1
                if not changed and ((when == "bracket" and count == 2)
                                    or (when == "after" and operation == "open" and str(path).endswith("/maps"))):
                    namespace.unlink()
                    namespace.symlink_to("pid:[4026531837]")
                    changed = True
            try:
                reason = "before/pid-namespace-changed" if when == "bracket" else "after/pid-namespace-mismatch"
                with self.subTest(when=when), self.assertRaisesRegex(OWNER.CensusFailure, reason):
                    self.scan(hook=change)
            finally:
                namespace.unlink()
                namespace.symlink_to("pid:[4026531836]")
    def test_mountinfo_and_fdinfo_are_bound_and_reject_duplicate_malformed_or_unbounded_inputs(self):
        path = self.process / "mountinfo"
        original = path.read_text()
        for text in (original + original.splitlines()[0] + "\n", "bad\n",
                     original.replace("rw,nosuid", "rw,rw,nosuid"), original.replace("rw,nosuid", "rw,ro,nosuid"),
                     original.replace(" /proc ", " relative "), original.replace("2 1 ", "18446744073709551616 1 ")):
            try:
                path.write_text(text)
                with self.assertRaisesRegex(OWNER.CensusFailure, "before/mount-malformed"):
                    self.scan()
            finally:
                path.write_text(original)
        for modify in (lambda name, text: text + "mnt_id:\t2\n",
                       lambda name, text: text.replace("mnt_id:\t2\n", ""),
                       lambda name, text: text.replace("mnt_id:\t2", "mnt_id:\t-1"),
                       lambda name, text: text.replace("mnt_id:\t2", "mnt_id:\t18446744073709551616"),
                       lambda name, text: text.replace("mnt_id:\t2", "mnt_id:\t99") if name.endswith("mountinfo") else text):
            with self.assertRaises(OWNER.CensusFailure):
                self.scan(fdinfo=modify)
        with mock.patch.object(OWNER, "CENSUS_OUTPUT_BYTES", 16), self.assertRaisesRegex(OWNER.CensusFailure, "budget"):
            OWNER.linux_mountinfo(original, "before")
        with mock.patch.object(OWNER, "CENSUS_ENTRY_LIMIT", 1), self.assertRaisesRegex(OWNER.CensusFailure, "budget"):
            OWNER.linux_mountinfo(original, "before")

    def test_mount_view_changes_and_proc_replacement_refuse_after_census(self):
        for change in ("mount", "policy", "replacement"):
            path = self.process / "mountinfo"
            original = path.read_text()
            changed = False
            old = self.root / "old-proc"
            def mutate(operation, name):
                nonlocal changed
                if operation == "open" and str(name).endswith("/maps") and not changed:
                    changed = True
                    if change == "replacement":
                        self.proc.rename(old)
                        self.proc.mkdir()
                    elif change == "policy":
                        path.write_text(original.replace("- proc proc rw", "- proc proc rw,hidepid=2"))
                    else:
                        path.write_text(original + "4 1 8:1 / /unrelated rw - ext4 /fixture rw\n")
            try:
                with self.subTest(change=change), self.assertRaisesRegex(OWNER.CensusFailure, "after/mount-(changed|policy)"):
                    self.scan(hook=mutate)
            finally:
                if old.exists():
                    self.proc.rmdir()
                    old.rename(self.proc)
                path.write_text(original)

    def test_alias_object_identities_find_root_and_descendants_without_path_matches(self):
        nested = self.target / "nested"
        nested.mkdir()
        file = nested / "mapped"
        file.write_bytes(b"fixture")
        thread = self.tasks / str(self.tid)
        for kind, target in (("cwd", self.target), ("cwd", nested), ("fd", file), ("maps", file)):
            with self.subTest(kind=kind, target=target.name):
                value = target.stat()
                if kind == "maps":
                    (thread / "maps").write_text(
                        f"1000-2000 r--p 00000000 {os.major(value.st_dev):x}:{os.minor(value.st_dev):x} {value.st_ino} /alias/mapped\n")
                    objects = None
                else:
                    leaf = "cwd" if kind == "cwd" else "fd/0"
                    objects = {f"/proc/{self.pid}/task/{self.tid}/{leaf}": value}
                    if kind == "fd":
                        (thread / leaf).unlink()
                        (thread / leaf).symlink_to("/alias/held")
                scan = self.scan(objects=objects)
                self.assertNotIn(str(self.target), scan[1])
                self.assertIn(OWNER.object_identity(value), scan[1].objects)
                candidate = {"id": "fixture", "path": str(self.target), "identity": identity(self.target),
                             "targets": [str(self.target)], "settledInstallation": True, "checkOnly": True}
                with self.fixture_installation_view():
                    self.assertEqual(OWNER.retire(candidate, scan, time.time())["reason"], "process-references")
                (thread / "maps").write_text("1000-2000 r--p 00000000 00:01 1 /elsewhere/file\n")
                if kind == "fd":
                    (thread / "fd/0").unlink()
                    (thread / "fd/0").symlink_to("pipe:[42]")

    def test_object_checks_keep_device_inode_bounds_and_do_not_follow_installation_links(self):
        outside = self.elsewhere / "file"
        outside.write_bytes(b"fixture")
        (self.target / "alias").symlink_to(self.elsewhere)
        references = OWNER.FileReferences()
        references.view = self.scan()[1].view
        major, minor, inode = OWNER.object_identity(self.target.stat())
        references.objects.update({(major + 1, minor, inode), (major, minor + 1, inode),
                                   (major, minor, inode + (1 << 48)), OWNER.object_identity(outside.stat())})
        with mock.patch.object(OWNER, "CENSUS_ENTRY_LIMIT", 1), self.fixture_installation_view():
            OWNER.verify_installation_volume(str(self.target), self.target.stat().st_dev, references)
        (self.tasks / str(self.tid) / "maps").write_text(
            "1000-2000 r--p 00000000 abc:def01 4294967297 /alias/large-device\n")
        self.assertIn((0xABC, 0xDEF01, 4294967297), self.scan()[1].objects)

    def test_selected_volume_requires_ext4_actual_mount_and_unstacked_view(self):
        references = self.scan()[1]
        for filesystem in ("ext4", "btrfs", "overlay", "tmpfs", "xfs"):
            references.view["rows"][1]["type"] = filesystem
            with self.subTest(filesystem=filesystem), mock.patch.object(OWNER.sys, "platform", "linux"), self.fixture_installation_view():
                if filesystem == "ext4":
                    OWNER.verify_installation_volume(str(self.target), self.target.stat().st_dev, references)
                else:
                    with self.assertRaisesRegex(OWNER.CensusFailure, "installation/filesystem-unsupported"):
                        OWNER.verify_installation_volume(str(self.target), self.target.stat().st_dev, references)
        references.view["rows"][1]["type"] = "ext4"
        with mock.patch.object(OWNER.sys, "platform", "linux"), self.fixture_installation_view():
            for volume in ((self.target.stat().st_dev + 1, 1), (self.target.stat().st_dev, 99)):
                with mock.patch.object(OWNER, "descriptor_volume", return_value=volume), self.assertRaisesRegex(OWNER.CensusFailure, "installation/mount-input"):
                    OWNER.verify_installation_volume(str(self.target), self.target.stat().st_dev, references)
            references.view["rows"][4] = dict(references.view["rows"][1])
            with self.assertRaisesRegex(OWNER.CensusFailure, "installation/mount-stacked"):
                OWNER.verify_installation_volume(str(self.target), self.target.stat().st_dev, references)
            references.view["rows"][4]["point"] = str(self.target / "nested")
            with self.assertRaisesRegex(ValueError, "installation-contains-mount"):
                OWNER.verify_installation_volume(str(self.target), self.target.stat().st_dev, references)

    def test_magic_link_identity_denial_and_drift_refuse_without_resolving_target_names(self):
        needle = f"/task/{self.tid}/cwd"
        def denied(operation, path):
            if operation == "stat" and str(path).endswith(needle):
                raise PermissionError(errno.EACCES, "private")
        with self.assertRaisesRegex(OWNER.CensusFailure, "files/denied"):
            self.scan(hook=denied)
        changed = False
        def drift(operation, path):
            nonlocal changed
            if operation == "readlink" and str(path).endswith(needle) and not changed:
                changed = True
                link = self.tasks / str(self.tid) / "cwd"
                link.unlink()
                link.symlink_to(self.target)
        with self.assertRaisesRegex(OWNER.CensusFailure, "files/object-changed"):
            self.scan(hook=drift)

    def test_missing_denied_and_malformed_thread_observations_refuse(self):
        needle = f"/task/{self.tid}/cwd"
        for error, category in ((PermissionError(errno.EACCES, "private"), "denied"),
                                (FileNotFoundError(errno.ENOENT, "private"), "missing")):
            def hook(operation, path):
                if operation == "readlink" and str(path).endswith(needle):
                    raise error
            with self.subTest(category=category), self.assertRaisesRegex(OWNER.CensusFailure, "files/" + category):
                self.scan(hook=hook)
        for leaf, value in (("maps", "malformed\n"), ("stat", "short\n"),
                            ("status", "Uid: denied\n")):
            path = self.tasks / str(self.tid) / leaf
            original = path.read_text()
            try:
                path.write_text(value)
                with self.subTest(leaf=leaf), self.assertRaisesRegex(OWNER.CensusFailure, "malformed"):
                    self.scan()
            finally:
                path.write_text(original)

    def test_status_uid_prevents_nondumpable_process_from_being_ignored(self):
        def denied(operation, path):
            if operation == "readlink" and str(path).endswith("/cwd"):
                raise PermissionError(errno.EACCES, "private")
        with self.assertRaisesRegex(OWNER.CensusFailure, "files/denied"):
            self.scan(hook=denied, directory_uid=os.getuid() + 1)
        path = self.tasks / str(self.tid)
        self.write_identity(path, self.tid, uid=os.getuid() + 1)
        with self.assertRaisesRegex(OWNER.CensusFailure, "before/identity-mismatch"):
            self.scan()

    def test_opaque_task_names_preserve_owner_and_foreign_identity(self):
        foreign = self.other_group(os.getuid() + 1, os.getuid() + 2)
        comm = b"12) (789) abc \xc3"
        self.assertEqual(len(comm), 15)
        def no_foreign_files(operation, path):
            name = str(path)
            if name.startswith("/proc/" + foreign.name + "/") and (
                    operation == "readlink" or name.endswith(("/cwd", "/fd", "/maps"))):
                self.fail("foreign task names must not admit file observation")
        for root in (self.process, foreign):
            paths = [root, root / "task" / root.name, root / "task" / str(int(root.name) + 1)]
            original = {path / leaf: (path / leaf).read_bytes() for path in paths for leaf in ("stat", "status")}
            for sources in (("stat",), ("status",), ("stat", "status")):
                try:
                    for path in paths:
                        if "stat" in sources:
                            suffix = original[path / "stat"].rsplit(b") ", 1)[1]
                            (path / "stat").write_bytes(path.name.encode("ascii") + b" (" + comm + b") " + suffix)
                        if "status" in sources:
                            (path / "status").write_bytes(b"Name:\t" + comm + b"\n" + original[path / "status"])
                    with self.subTest(owner=root == self.process, sources=sources):
                        processes, references = self.scan(hook=no_foreign_files)
                        self.assertEqual(set(processes), {self.pid})
                        self.assertEqual(references, set())
                finally:
                    for path, contents in original.items():
                        path.write_bytes(contents)

    def test_opaque_names_do_not_relax_identity_fields_or_other_inputs(self):
        root = self.tasks / str(self.tid)
        stat_path, status_path = root / "stat", root / "status"
        original_stat, original_status = stat_path.read_bytes(), status_path.read_bytes()
        prefix, suffix = original_stat.rsplit(b") ", 1)
        def changed_field(index, value):
            fields = suffix.split()
            fields[index] = value
            return prefix + b") " + b" ".join(fields) + b"\n"
        cases = [(stat_path, original_stat.replace(str(self.tid).encode(), b"wrong", 1), "malformed"),
                 (stat_path, original_stat.replace(b") ", b")", 1), "malformed"),
                 (stat_path, prefix + b") S 0\n", "malformed"),
                 (stat_path, changed_field(0, b"?"), "malformed"),
                 (stat_path, changed_field(17, b"+2"), "malformed"),
                 (stat_path, changed_field(17, "٢".encode()), "malformed"),
                 (stat_path, changed_field(19, b"+100"), "malformed"),
                 (stat_path, changed_field(-1, b"\xc3"), "malformed"),
                 (stat_path, changed_field(17, b"0"), "identity-invalid-birth"),
                 (status_path, b"Other:\t\xc3\n" + original_status, "malformed"),
                 (status_path, b"Name :\t\xc3\n" + original_status, "malformed"),
                 (status_path, original_status.replace(b"Pid:", b"Pid:\xc3"), "malformed"),
                 (status_path, original_status.replace(b"Uid:", b"Missing:"), "malformed"),
                 (status_path, original_status + original_status.splitlines()[-1] + b"\n", "malformed"),
                 (status_path, original_status.replace(b"Uid:", b"Name:\tfixture\x0bUid:"), "malformed")]
        for path, contents, category in cases:
            try:
                path.write_bytes(contents)
                with self.subTest(file=path.name, contents=contents), self.assertRaisesRegex(OWNER.CensusFailure, "before/" + category):
                    self.scan()
            finally:
                stat_path.write_bytes(original_stat)
                status_path.write_bytes(original_status)
        for path, phase in ((root / "maps", "files"), (self.process / "mountinfo", "before")):
            original = path.read_bytes()
            try:
                path.write_bytes(original + b"\xc3")
                with self.subTest(file=path.name), self.assertRaisesRegex(OWNER.CensusFailure, phase + "/malformed"):
                    self.scan()
            finally:
                path.write_bytes(original)

    def test_mixed_thread_scopes_refuse_in_both_leader_directions(self):
        owner, foreign = os.getuid(), os.getuid() + 1
        for leader, member in ((owner, foreign), (foreign, owner)):
            root = self.other_group(leader, member)
            statuses = []
            def observe(operation, path):
                if str(path).startswith("/proc/" + root.name + "/"):
                    if operation == "open" and str(path).endswith("/status"):
                        statuses.append(str(path))
                    if operation == "readlink":
                        self.fail("mixed groups must refuse before file observation")
            with self.subTest(leader=leader, member=member), self.assertRaisesRegex(OWNER.CensusFailure, "before/identity-mismatch"):
                self.scan(hook=observe)
            self.assertIn(f"/proc/{root.name}/task/{int(root.name) + 1}/status", statuses)

    def test_wholly_foreign_group_is_qualified_twice_without_file_reads(self):
        root = self.other_group(os.getuid() + 1, os.getuid() + 2)
        statuses = []
        def observe(operation, path):
            name = str(path)
            if name.startswith("/proc/" + root.name + "/"):
                if operation == "open" and name.endswith("/status"):
                    statuses.append(name)
                if operation == "readlink" or name.endswith(("/cwd", "/fd", "/maps")):
                    self.fail("excluded groups must not read file references")
        processes, references = self.scan(hook=observe)
        self.assertEqual(set(processes), {self.pid})
        self.assertEqual(references, set())
        expected = [f"/proc/{root.name}/status", f"/proc/{root.name}/task/{root.name}/status",
                    f"/proc/{root.name}/task/{int(root.name) + 1}/status"]
        self.assertEqual(sorted(statuses), sorted(expected * 2))
        with mock.patch.object(OWNER, "CENSUS_TASK_LIMIT", 3), self.assertRaisesRegex(OWNER.CensusFailure, "before/budget"):
            self.scan()
        with mock.patch.object(OWNER, "CENSUS_TASK_LIMIT", 4):
            self.assertEqual(set(self.scan()[0]), {self.pid})

    def test_excluded_group_scope_identity_and_membership_changes_refuse(self):
        for change in ("scope", "excluded-uid", "membership"):
            root = self.other_group(os.getuid() + 1, os.getuid() + 2)
            member = root / "task" / str(int(root.name) + 1)
            extra = root / "task" / str(int(root.name) + 2)
            changed = False
            def mutate(operation, path):
                nonlocal changed
                if operation == "open" and str(path).endswith("/maps") and not changed:
                    changed = True
                    if change == "scope":
                        self.other_group(os.getuid(), os.getuid())
                    elif change == "excluded-uid":
                        self.write_identity(member, int(member.name), uid=os.getuid() + 3, group=int(root.name))
                    else:
                        extra.mkdir()
            try:
                category = "membership-changed" if change == "membership" else "incarnation-changed"
                with self.subTest(change=change), self.assertRaisesRegex(OWNER.CensusFailure, "after/" + category):
                    self.scan(hook=mutate)
            finally:
                if extra.exists():
                    extra.rmdir()

    def test_unobservable_foreign_member_refuses_before_exclusion(self):
        root = self.other_group(os.getuid() + 1, os.getuid() + 2)
        member = root / "task" / str(int(root.name) + 1) / "status"
        logical = "/proc/" + member.relative_to(self.proc).as_posix()
        for error, category in ((PermissionError(errno.EACCES, "fixture"), "denied"),
                                (FileNotFoundError(errno.ENOENT, "fixture"), "missing")):
            def denied(operation, path):
                if operation == "open" and str(path) == logical:
                    raise error
            with self.subTest(category=category), self.assertRaisesRegex(OWNER.CensusFailure, "before/" + category):
                self.scan(hook=denied)
        member.write_text("malformed\n")
        with self.assertRaisesRegex(OWNER.CensusFailure, "before/malformed"):
            self.scan()

    def test_changed_task_membership_and_incarnation_refuse(self):
        for change in ("membership", "birth"):
            changed = False
            extra = self.tasks / str(self.tid + 1)
            def hook(operation, path):
                nonlocal changed
                if operation == "open" and str(path).endswith("/maps") and not changed:
                    changed = True
                    if change == "membership":
                        extra.mkdir()
                    else:
                        self.write_identity(self.tasks / str(self.tid), self.tid, birth=101)
            try:
                with self.subTest(change=change), self.assertRaisesRegex(OWNER.CensusFailure, "after/(membership|incarnation)-changed"):
                    self.scan(hook=hook)
            finally:
                if extra.exists():
                    extra.rmdir()
                self.write_identity(self.tasks / str(self.tid), self.tid)

    def test_strict_census_skips_only_the_single_exited_zombie_group(self):
        self.write_identity(self.process, self.pid, state="Z")
        self.write_identity(self.tasks / str(self.pid), self.pid, state="Z")
        with self.assertRaisesRegex(OWNER.CensusFailure, "before/identity-nonlive"):
            self.scan()
        shutil.rmtree(self.tasks / str(self.tid))
        self.write_identity(self.process, self.pid, state="Z", count=1)
        self.write_identity(self.tasks / str(self.pid), self.pid, state="Z", count=1)
        def no_files(operation, path):
            if operation == "readlink" and str(path) not in ("/proc/self", "/proc/self/ns/pid"):
                self.fail("an exited single-thread zombie has no file references")
        self.assertEqual(self.scan(hook=no_files), ({self.pid: None}, set()))

    def test_strict_census_has_shared_time_byte_entry_and_task_limits(self):
        for name, value in (("CENSUS_SCAN_SECONDS", 0), ("CENSUS_OUTPUT_BYTES", 8),
                            ("CENSUS_ENTRY_LIMIT", 1), ("CENSUS_TASK_LIMIT", 1)):
            with self.subTest(limit=name), mock.patch.object(OWNER, name, value), \
                    self.assertRaisesRegex(OWNER.CensusFailure, "before/budget"):
                self.scan()

    def native_scan(self, pid):
        native_scandir = os.scandir
        root = os.stat("/proc")
        @contextmanager
        def scoped(path):
            value = os.fstat(path) if isinstance(path, int) else os.stat(path)
            selected = (value.st_dev, value.st_ino) == (root.st_dev, root.st_ino)
            with native_scandir(path) as stream:
                yield (entry for entry in stream if not selected or entry.name in {str(pid), str(os.getpid())})
        with mock.patch.object(OWNER.os, "scandir", side_effect=scoped):
            return OWNER.linux_scan({str(self.target)}, strict=True)

    @unittest.skipUnless(sys.platform == "linux", "Linux native PID namespace")
    def test_native_pid_namespace_is_initial_or_selected_retirement_refuses(self):
        namespace = os.readlink("/proc/self/ns/pid")
        self.assertRegex(namespace, r"^pid:\[[0-9]+\]$")
        self.assertEqual(os.readlink("/proc/self"), str(os.getpid()))
        fd = os.open("/proc", os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
        try:
            if namespace == "pid:[4026531836]":
                self.assertEqual(OWNER.linux_mount_view(fd, None, "fixture")["namespace"],
                                 (str(os.getpid()), namespace))
            else:
                with self.assertRaisesRegex(OWNER.CensusFailure, "fixture/pid-namespace-mismatch"):
                    OWNER.linux_mount_view(fd, None, "fixture")
                with self.assertRaisesRegex(unittest.SkipTest, "initial PID namespace"):
                    empty_references(self.target)
                self.assertTrue((self.target / "held").exists())
        finally:
            os.close(fd)

    @unittest.skipUnless(sys.platform == "linux", "Linux aliased descriptor and mapping fixture")
    def test_native_hardlink_descriptor_and_closed_fd_mapping_have_no_target_path(self):
        empty_references(self.target)
        held = self.target / "held"
        held.write_bytes(b"x" * 4096)
        alias = self.elsewhere / "aliased"
        os.link(held, alias)
        code = """import ctypes, os, sys
fd = os.open(sys.argv[1], os.O_RDONLY)
if sys.argv[2] == 'maps':
    lib = ctypes.CDLL(None, use_errno=True)
    lib.mmap.argtypes = [ctypes.c_void_p, ctypes.c_size_t, ctypes.c_int, ctypes.c_int, ctypes.c_int, ctypes.c_int64]
    lib.mmap.restype = ctypes.c_void_p
    lib.munmap.argtypes = [ctypes.c_void_p, ctypes.c_size_t]
    region = lib.mmap(None, 4096, 1, 2, fd, 0)
    assert region != ctypes.c_void_p(-1).value
    os.close(fd)
print('ready', flush=True)
sys.stdin.buffer.read(1)
if sys.argv[2] == 'maps': assert lib.munmap(region, 4096) == 0
else: os.close(fd)
"""
        for kind in ("fd", "maps"):
            with self.subTest(kind=kind):
                child = subprocess.Popen([sys.executable, "-IB", "-c", code, str(alias), kind],
                                         cwd=self.elsewhere, stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                                         stderr=subprocess.PIPE, text=True)
                try:
                    self.assertTrue(select.select([child.stdout], [], [], 6)[0])
                    self.assertEqual(child.stdout.readline().strip(), "ready")
                    scan = self.native_scan(child.pid)
                    self.assertNotIn(str(self.target), scan[1])
                    self.assertIn(OWNER.object_identity(held.stat()), scan[1].objects)
                    if kind == "maps":
                        with os.scandir(f"/proc/{child.pid}/fd") as stream:
                            self.assertFalse(any(os.stat(entry.path).st_ino == held.stat().st_ino for entry in stream))
                    candidate = {"id": "fixture", "path": str(self.target), "identity": identity(self.target),
                                 "targets": [str(self.target)], "settledInstallation": True, "checkOnly": True}
                    self.assertEqual(OWNER.retire(candidate, scan, time.time())["reason"], "process-references")
                    self.assertTrue(held.exists())
                finally:
                    child.stdin.close()
                    try:
                        child.wait(timeout=5)
                    except subprocess.TimeoutExpired:
                        child.kill()
                        child.wait(timeout=5)
                    child.stdout.close()
                    child.stderr.close()


    @unittest.skipUnless(sys.platform == "linux", "Linux unshared thread fixture")
    def test_native_private_thread_cwd_and_fd_are_selected_references(self):
        empty_references(self.target)
        (self.target / "held").write_bytes(b"fixture")
        code = """import ctypes, os, sys, threading
ready = threading.Event()
finish = threading.Event()
result = []
def worker():
    lib = ctypes.CDLL(None, use_errno=True)
    lib.unshare.argtypes = [ctypes.c_int]
    lib.unshare.restype = ctypes.c_int
    if lib.unshare(0x200 if sys.argv[2] == 'cwd' else 0x400) != 0:
        result.append('unsupported')
        ready.set()
        return
    held = None
    try:
        if sys.argv[2] == 'cwd': os.chdir(sys.argv[1])
        else: held = os.open(os.path.join(sys.argv[1], 'held'), os.O_RDONLY)
        result.append('ready')
        ready.set()
        finish.wait(10)
    finally:
        if held is not None: os.close(held)
thread = threading.Thread(target=worker)
thread.start()
assert ready.wait(5)
print(result[0], flush=True)
sys.stdin.buffer.read(1)
finish.set()
thread.join(5)
assert not thread.is_alive()
"""
        native_scandir = os.scandir
        for kind in ("cwd", "fd"):
            with self.subTest(kind=kind):
                child = subprocess.Popen([sys.executable, "-IB", "-c", code, str(self.target), kind],
                                         cwd=self.root, stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                                         stderr=subprocess.PIPE, text=True)
                try:
                    self.assertTrue(select.select([child.stdout], [], [], 6)[0])
                    ready = child.stdout.readline().strip()
                    if ready == "unsupported":
                        self.skipTest("unshare unavailable; private-thread native proof not established")
                    self.assertEqual(ready, "ready")
                    process = f"/proc/{child.pid}"
                    self.assertFalse(OWNER.reference(os.readlink(process + "/cwd"), str(self.target)))
                    with native_scandir(process + "/fd") as stream:
                        self.assertFalse(any(OWNER.reference(os.readlink(entry.path), str(self.target)) for entry in stream))
                    scan = self.native_scan(child.pid)
                    self.assertIn(str(self.target), scan[1])
                    candidate = {"id": "fixture", "path": str(self.target), "identity": identity(self.target),
                                 "targets": [str(self.target)], "settledInstallation": True, "checkOnly": True}
                    self.assertEqual(OWNER.retire(candidate, scan, time.time())["reason"], "process-references")
                    self.assertTrue((self.target / "held").exists())
                finally:
                    child.stdin.close()
                    try:
                        child.wait(timeout=5)
                    except subprocess.TimeoutExpired:
                        child.kill()
                        child.wait(timeout=5)
                    child.stdout.close()
                    child.stderr.close()


class RetirementTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(prefix="pr-lifetime-process-")
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name).resolve()
        self.anchor = self.root / "anchor"
        self.anchor.mkdir(mode=0o700)
        self.lease = self.root / "lifetime-lease"
        self.lease.touch(mode=0o600)
        self.candidate = {
            "id": "anchor", "path": str(self.anchor), "identity": identity(self.anchor),
            "lease": {"path": str(self.lease), **identity(self.lease)},
            "targets": [str(self.anchor)],
        }

    def retire(self, scan=None):
        return OWNER.retire(self.candidate, scan, time.time())

    def legacy(self):
        self.candidate.pop("lease")
        old = time.time() - 2 * OWNER.DAY_SECONDS
        os.utime(self.anchor, (old, old))
        self.candidate["legacy"] = {"pid": 1234, "createdMs": old * 1000}
        return old * 1000

    def test_shared_lock_survives_helper_exit_until_inherited_descriptor_closes(self):
        fd = os.open(self.lease, os.O_RDWR)
        try:
            subprocess.run([sys.executable, "-I", "-S", "-B", str(HELPER), "shared", str(fd)],
                           pass_fds=(fd,), check=True)
            self.assertEqual(self.retire()["reason"], "lease-held")
            self.assertTrue(self.anchor.exists())
        finally:
            os.close(fd)
        self.assertEqual(self.retire()["state"], "retired")
        self.assertFalse(self.anchor.exists())
        self.assertTrue(self.lease.exists())

    def test_retirement_preserves_symlink_targets_and_accepts_already_missing_anchor(self):
        outside = self.root / "outside"
        outside.mkdir()
        (outside / "keep").write_text("untouched")
        (self.anchor / "alias").symlink_to(outside, target_is_directory=True)
        self.assertEqual(self.retire()["state"], "retired")
        self.assertEqual((outside / "keep").read_text(), "untouched")
        self.assertEqual(self.retire()["state"], "retired")

    def test_selected_stage_rechecks_key_and_exact_name_after_native_census(self):
        for fault in ("none", "ordinary-key", "late-key", "case-alias", "cache-identity", "unsafe-key"):
            with self.subTest(fault=fault):
                cache = self.root / fault
                cache.mkdir(mode=0o700)
                original = cache / "source"
                original.mkdir(mode=0o700)
                (original / "keep").write_text("retained on refusal")
                plan = {"version": 1, "kind": "dependency-cache-retirement", "cache": str(cache),
                        "cacheIdentity": identity(cache), "ledgerIdentity": identity(self.lease),
                        "key": "a" * 64, "installation": identity(original), "lastUsed": 1}
                canonical = dict(plan)
                for field in ("cacheIdentity", "ledgerIdentity", "installation"):
                    canonical[field] = {**plan[field], "dev": "0"}
                digest = OWNER.hashlib.sha256(OWNER.json.dumps(
                    canonical, ensure_ascii=False, separators=(",", ":")).encode("utf8")).digest()
                name = "operator-retired-" + OWNER.base64.urlsafe_b64encode(digest).decode("ascii").rstrip("=")
                stage = cache / name
                original.rename(stage)
                if fault == "ordinary-key":
                    (cache / plan["key"]).mkdir(mode=0o700)
                    self.assertNotEqual(identity(cache / plan["key"])["ino"], plan["installation"]["ino"])
                references = empty_references(stage)
                candidate = {"id": plan["key"], "path": str(stage), "identity": plan["installation"],
                             "targets": [str(cache / plan["key"]), str(stage)],
                             "settledInstallation": True, "retirement": plan}
                verify = OWNER.verify_installation_volume
                alias = cache / name.swapcase()
                def after_census(*args, **kwargs):
                    depth = verify(*args, **kwargs)
                    if fault == "late-key":
                        (cache / plan["key"]).mkdir(mode=0o700)
                    if fault == "case-alias":
                        stage.rename(alias)
                        self.assertEqual(identity(alias), plan["installation"])
                    if fault == "cache-identity":
                        plan["cacheIdentity"] = {**plan["cacheIdentity"], "ino": "0"}
                    if fault == "unsafe-key":
                        plan["key"] = "../unopened"
                    return depth
                unlink = os.unlink
                with mock.patch.object(OWNER, "verify_installation_volume", side_effect=after_census), \
                        mock.patch.object(OWNER.os, "unlink", wraps=unlink) as removals:
                    result = OWNER.retire(candidate, ({}, references), time.time(), OWNER.RetirementBudget(55000))
                if fault == "none":
                    self.assertEqual(result["state"], "retired")
                    self.assertFalse(stage.exists())
                    self.assertEqual(removals.call_count, 1)
                else:
                    self.assertEqual(result["state"], "blocked")
                    if fault != "case-alias":
                        self.assertEqual(result["reason"], "preimage-changed")
                    removals.assert_not_called()
                    retained = alias if fault == "case-alias" else stage
                    self.assertEqual((retained / "keep").read_text(), "retained on refusal")
                    if fault in ("ordinary-key", "late-key"):
                        self.assertTrue((cache / plan["key"]).is_dir())

    def test_selected_walk_and_removal_consume_the_same_budget(self):
        self.candidate.pop("lease")
        self.candidate.update(settledInstallation=True, checkOnly=True)
        for name in ("first", "second"):
            (self.anchor / name).write_text("preserved until removal")
        references = empty_references(self.anchor)
        clock = [0.0]
        scandir = os.scandir
        @contextmanager
        def expired_entries(path):
            with scandir(path) as entries:
                def iterate():
                    for entry in entries:
                        clock[0] = 2.0
                        yield entry
                yield iterate()
        with mock.patch.object(OWNER.time, "monotonic", side_effect=lambda: clock[0]):
            budget = OWNER.RetirementBudget(1000)
            with mock.patch.object(OWNER.os, "scandir", side_effect=expired_entries) as entries, \
                    mock.patch.object(OWNER.os, "supports_fd", os.supports_fd | {entries}), \
                    mock.patch.object(OWNER.os, "unlink") as unlink:
                result = OWNER.retire(self.candidate, ({}, references), time.time(), budget)
            self.assertEqual(result["reason"], "operation-timeout")
            unlink.assert_not_called()
            self.assertEqual(len(list(self.anchor.iterdir())), 2)
            clock[0] = 0.0
            budget = OWNER.RetirementBudget(1000)
            unlink_file = os.unlink
            def remove_one(*args, **kwargs):
                unlink_file(*args, **kwargs)
                clock[0] = 2.0
            with mock.patch.object(OWNER.os, "unlink", side_effect=remove_one) as unlink, \
                    self.assertRaisesRegex(ValueError, "operation-timeout"):
                OWNER.remove_settled_installation(str(self.anchor), self.candidate["identity"],
                                                  references, 1, budget)
            self.assertEqual(unlink.call_count, 1)
            self.assertTrue(self.anchor.is_dir())
            self.assertEqual(len(list(self.anchor.iterdir())), 1)

    def test_selected_operation_requires_strict_complete_census(self):
        self.candidate.pop("lease")
        self.candidate["settledInstallation"] = True
        with mock.patch.object(OWNER, "process_scan", side_effect=OWNER.CensusFailure("before", "identity-denied")) as scan:
            result = OWNER.batch({"candidates": [self.candidate], "limit": 1, "timeoutMs": 55_000})
        scan.assert_called_once_with({str(self.anchor)}, strict=True, operation=mock.ANY)
        self.assertEqual(result["results"][0]["reason"], "process-census-unavailable")
        self.assertEqual(result["results"][0]["census"], {"phase": "before", "category": "identity-denied"})
        self.assertTrue(self.anchor.exists())

    def test_batch_preserves_installation_census_failure(self):
        self.candidate.pop("lease")
        self.candidate.update(settledInstallation=True, checkOnly=True)
        for category in ("filesystem-unsupported", "mount-input"):
            with self.subTest(category=category), \
                    mock.patch.object(OWNER, "process_scan", return_value=({}, OWNER.FileReferences())), \
                    mock.patch.object(OWNER, "verify_installation_volume",
                                      side_effect=OWNER.CensusFailure("installation", category)):
                result = OWNER.batch({"candidates": [self.candidate], "limit": 1, "timeoutMs": 55_000})
            self.assertEqual(result["results"][0], {
                "id": "anchor", "state": "blocked", "reason": "process-census-unavailable",
                "census": {"phase": "installation", "category": category},
            })
            self.assertTrue(self.anchor.is_dir())

    def test_settled_check_only_then_descriptor_removal_preserves_neighbor(self):
        self.candidate.pop("lease")
        self.candidate.update(settledInstallation=True, checkOnly=True)
        outside = self.root / "outside"
        outside.mkdir()
        (outside / "keep").write_text("untouched")
        (self.anchor / "alias").symlink_to(outside, target_is_directory=True)
        empty = self.anchor / "empty"
        empty.mkdir(mode=0o555)
        readonly = self.anchor / "readonly"
        readonly.write_text("retained hardlink")
        readonly.chmod(0o444)
        os.link(readonly, outside / "hardlink")
        references = empty_references(self.anchor)
        self.assertEqual(self.retire(({}, references))["state"], "verified")
        self.assertTrue(self.anchor.exists())
        self.candidate["checkOnly"] = False
        self.assertEqual(self.retire(({}, references))["state"], "retired")
        self.assertFalse(self.anchor.exists())
        self.assertEqual((outside / "keep").read_text(), "untouched")
        self.assertEqual((outside / "hardlink").read_text(), "retained hardlink")
        self.assertEqual((outside / "hardlink").stat().st_mode & 0o777, 0o444)

    def test_settled_installation_refuses_socket_bound_through_external_alias(self):
        with tempfile.TemporaryDirectory(prefix="pr-s-") as raw:
            root = Path(raw).resolve()
            selected, alias = root / "selected", root / "alias"
            selected.mkdir(mode=0o700)
            alias.symlink_to(selected, target_is_directory=True)
            references = empty_references(selected)
            candidate = {"id": "fixture", "path": str(selected), "identity": identity(selected),
                         "targets": [str(selected)], "settledInstallation": True, "checkOnly": True}
            with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as held:
                held.bind(str(alias / "socket"))
                self.assertEqual(held.getsockname(), str(alias / "socket"))
                result = OWNER.retire(candidate, ({}, references), time.time())
                self.assertEqual(result["reason"], "installation-special-file")
                self.assertTrue((selected / "socket").is_socket())
                self.assertTrue(alias.is_symlink())

    def test_settled_installation_refuses_fifo_before_removal(self):
        self.candidate.pop("lease")
        self.candidate["settledInstallation"] = True
        references = empty_references(self.anchor)
        fifo = self.anchor / "fifo"
        os.mkfifo(fifo, 0o600)
        for check in (True, False):
            with self.subTest(checkOnly=check):
                self.candidate["checkOnly"] = check
                self.assertEqual(self.retire(({}, references))["reason"], "installation-special-file")
                self.assertTrue(fifo.is_fifo())

    def test_settled_removal_access_requires_effective_nofollow_checks(self):
        self.candidate.pop("lease")
        self.candidate.update(settledInstallation=True, checkOnly=True)
        nested = self.anchor / "nested"
        nested.mkdir()
        leaf = nested / "keep"
        leaf.write_text("untouched")
        references = empty_references(self.anchor)
        native_access = os.access
        for denied in (self.root, self.anchor, nested):
            def access(path, mode, *, effective_ids=False, follow_symlinks=True):
                self.assertEqual(mode, os.W_OK | os.X_OK)
                self.assertTrue(effective_ids)
                self.assertFalse(follow_symlinks)
                return False if Path(path) == denied else native_access(
                    path, mode, effective_ids=effective_ids, follow_symlinks=follow_symlinks)
            with self.subTest(denied=denied.name), mock.patch.object(OWNER.os, "access", side_effect=access):
                self.assertEqual(self.retire(({}, references))["reason"], "installation-removal-denied")
            self.assertEqual(leaf.read_text(), "untouched")
        for error in (NotImplementedError, TypeError):
            with self.subTest(unsupported=error.__name__), mock.patch.object(OWNER.os, "access", side_effect=error):
                self.assertEqual(self.retire(({}, references))["reason"], "installation-access-unavailable")
            self.assertEqual(leaf.read_text(), "untouched")

    @unittest.skipIf(os.geteuid() == 0, "native readonly directory requires a non-root process")
    def test_settled_installation_refuses_native_populated_readonly_directory(self):
        self.candidate.pop("lease")
        self.candidate.update(settledInstallation=True, checkOnly=True)
        nested = self.anchor / "nested"
        nested.mkdir()
        leaf = nested / "keep"
        leaf.write_text("untouched")
        references = empty_references(self.anchor)
        for directory in (nested, self.root):
            original = directory.stat().st_mode & 0o777
            directory.chmod(0o555)
            try:
                self.assertFalse(os.access(directory, os.W_OK | os.X_OK, effective_ids=True, follow_symlinks=False))
                self.assertEqual(self.retire(({}, references))["reason"], "installation-removal-denied")
                self.assertEqual(leaf.read_text(), "untouched")
                self.assertEqual(directory.stat().st_mode & 0o777, 0o555)
            finally:
                directory.chmod(original)

    def test_settled_depth_boundary_and_recursion_headroom_refuse_before_unlink(self):
        self.candidate.pop("lease")
        self.candidate.update(settledInstallation=True, checkOnly=True)
        references = empty_references(self.anchor)
        deepest = self.anchor
        for _ in range(OWNER.INSTALLATION_DEPTH_LIMIT - 1):
            deepest = deepest / "d"
            deepest.mkdir()
        leaf = deepest / "keep"
        leaf.write_text("untouched")
        self.assertEqual(self.retire(({}, references))["state"], "verified")
        extra = deepest / "extra"
        extra.mkdir()
        for check in (True, False):
            self.candidate["checkOnly"] = check
            with mock.patch.object(OWNER.os, "unlink") as unlink:
                self.assertEqual(self.retire(({}, references))["reason"], "installation-depth-limit")
                unlink.assert_not_called()
        extra.rmdir()
        with mock.patch.object(OWNER.sys, "getrecursionlimit", return_value=80), \
                mock.patch.object(OWNER.os, "unlink") as unlink, mock.patch.object(OWNER.os, "dup") as duplicate:
            self.assertEqual(self.retire(({}, references))["reason"], "installation-recursion-capacity")
            unlink.assert_not_called()
            duplicate.assert_not_called()
        self.assertEqual(leaf.read_text(), "untouched")
        self.assertEqual(self.retire(({}, references))["state"], "retired")
        self.assertFalse(self.anchor.exists())

    def test_recursive_removal_rejects_depth_added_after_preflight(self):
        self.candidate.pop("lease")
        self.candidate["settledInstallation"] = True
        references = empty_references(self.anchor)
        native_remove = OWNER.remove_settled_installation
        def changed(path, identity, refs, maximum_depth, operation=None, retirement=None):
            self.assertEqual(maximum_depth, 1)
            nested = self.anchor / "nested"
            nested.mkdir()
            (nested / "keep").write_text("untouched")
            return native_remove(path, identity, refs, maximum_depth, operation, retirement)
        with mock.patch.object(OWNER, "remove_settled_installation", side_effect=changed), \
                mock.patch.object(OWNER.os, "unlink") as unlink:
            self.assertEqual(self.retire(({}, references))["reason"], "installation-depth-limit")
            unlink.assert_not_called()
        self.assertEqual((self.anchor / "nested/keep").read_text(), "untouched")

    def test_native_descriptor_capacity_probe_refuses_low_and_occupied_limits_without_leaks(self):
        empty_references(self.anchor)
        if resource.getrlimit(resource.RLIMIT_NOFILE)[0] < 64:
            self.skipTest("native descriptor fixture requires an existing soft limit of at least 64")
        code = """import errno, os, pathlib, resource, runpy, sys, time
from unittest import mock
tests = runpy.run_path(sys.argv[1])
owner = tests['OWNER']
path = pathlib.Path(sys.argv[2])
refs = tests['empty_references'](path)
limit, occupied = map(int, sys.argv[3:])
soft, hard = resource.getrlimit(resource.RLIMIT_NOFILE)
assert limit <= soft
resource.setrlimit(resource.RLIMIT_NOFILE, (limit, hard))
held = [os.open(path, os.O_RDONLY | os.O_DIRECTORY) for _ in range(occupied)]
native_dup = os.dup
native_open = os.open
probes = []
sources = []
def duplicate(fd):
    result = native_dup(fd)
    probes.append(result)
    return result
def opened(name, *args, **kwargs):
    result = native_open(name, *args, **kwargs)
    if os.fspath(name) == str(path): sources.append(result)
    return result
candidate = {'id': 'fixture', 'path': str(path), 'identity': tests['identity'](path),
             'targets': [str(path)], 'settledInstallation': True}
try:
    for check in (True, False):
        probes.clear()
        sources.clear()
        candidate['checkOnly'] = check
        with mock.patch.object(owner.os, 'dup', side_effect=duplicate), mock.patch.object(owner.os, 'open', side_effect=opened), mock.patch.object(owner.os, 'unlink') as unlink:
            result = owner.retire(candidate, ({}, refs), time.time())
            assert result == {'id': 'fixture', 'state': 'blocked', 'reason': 'installation-descriptor-capacity'}, result
            unlink.assert_not_called()
        assert probes and sources
        for fd in probes + sources:
            try: os.fstat(fd)
            except OSError as error: assert error.errno == errno.EBADF
            else: raise AssertionError('probe descriptor leaked')
finally:
    for fd in held: os.close(fd)
print('capacity refused; probes closed')
"""
        for limit, occupied, depth in ((32, 0, 25), (64, 32, 12)):
            with self.subTest(limit=limit, occupied=occupied):
                root = self.anchor / str(limit)
                root.mkdir(mode=0o700)
                nested = root
                for _ in range(depth):
                    nested = nested / "d"
                    nested.mkdir()
                leaf = nested / "keep"
                leaf.write_text("untouched")
                result = subprocess.run([sys.executable, "-IB", "-c", code, str(Path(__file__).resolve()),
                                         str(root), str(limit), str(occupied)], capture_output=True, text=True, timeout=15)
                self.assertEqual(result.returncode, 0, result.stderr)
                self.assertEqual(result.stdout.strip(), "capacity refused; probes closed")
                self.assertEqual(leaf.read_text(), "untouched")

    def test_settled_installation_does_not_enter_mount_opened_after_preflight(self):
        self.candidate.pop("lease")
        self.candidate["settledInstallation"] = True
        nested = self.anchor / "nested"
        nested.mkdir()
        protected = nested / "protected"
        protected.write_text("untouched")
        nested_inode = nested.stat().st_ino
        real_volume = OWNER.descriptor_volume

        def volume(fd, *args):
            if os.fstat(fd).st_ino == nested_inode:
                return (os.fstat(fd).st_dev, "other-mount")
            return real_volume(fd, *args)

        with mock.patch.object(OWNER, "descriptor_volume", side_effect=volume):
            result = self.retire(({}, empty_references(self.anchor)))
        self.assertEqual(result["reason"], "installation-contains-mount")
        self.assertEqual(protected.read_text(), "untouched")

    def test_missing_replaced_or_hardlinked_lease_never_falls_back(self):
        self.lease.rename(self.root / "old-lease")
        self.assertEqual(self.retire()["state"], "blocked")
        self.lease.touch(mode=0o600)
        self.assertEqual(self.retire()["reason"], "changed-lease")
        self.candidate["lease"] = {"path": str(self.lease), **identity(self.lease)}
        os.link(self.lease, self.root / "hardlink")
        self.assertEqual(self.retire()["reason"], "unsafe-lease")
        self.assertTrue(self.anchor.exists())

    def test_alias_ancestor_and_replaced_anchor_are_retained(self):
        alias = self.root / "alias-root"
        alias.symlink_to(self.root, target_is_directory=True)
        self.candidate["path"] = str(alias / "anchor")
        self.assertEqual(self.retire()["reason"], "aliased-path")
        self.candidate["path"] = str(self.anchor)
        self.anchor.rename(self.root / "original")
        self.anchor.mkdir(mode=0o700)
        self.assertEqual(self.retire()["reason"], "changed-directory")

    def test_legacy_pid_incarnation_and_same_second_remain_safe(self):
        self.legacy()
        birth = getattr(os.stat(self.anchor), "st_birthtime", self.candidate["legacy"]["createdMs"] / 1000) * 1000
        last_ms_of_birth_second = int(birth / 1000) * 1000 + 999
        for start in (birth - 1000, birth, last_ms_of_birth_second):
            with self.subTest(start=start):
                self.assertEqual(self.retire(({1234: start}, set()))["reason"], "creator-live")
        self.assertEqual(self.retire(({1234: birth + 2000}, set()))["state"], "retired")

    def test_legacy_requires_age_and_successful_reference_scan(self):
        self.candidate.pop("lease")
        self.candidate["legacy"] = {"pid": 1234}
        self.assertEqual(self.retire(({}, set()))["reason"], "recent-directory")
        self.assertEqual(self.retire()["reason"], "process-census-unavailable")
        self.assertEqual(self.retire(({}, {str(self.anchor)}))["reason"], "process-references")

    def test_pending_bootstrap_requires_dead_incarnation_empty_census_and_ex(self):
        import fcntl
        created = time.time() * 1000
        self.candidate["pending"] = {"pid": 1234, "createdMs": created}
        self.assertEqual(self.retire()["reason"], "process-census-unavailable")
        self.assertEqual(self.retire(({}, {str(self.anchor)}))["reason"], "process-references")
        for start in (created - 1000, created):
            self.assertEqual(self.retire(({1234: start}, set()))["reason"], "creator-live")
        with self.lease.open("r+") as held:
            fcntl.flock(held, fcntl.LOCK_SH)
            self.assertEqual(self.retire(({}, set()))["reason"], "lease-held")

        self.assertEqual(self.retire(({1234: created + 2000}, set()))["state"], "retired")
        self.candidate.pop("lease")
        self.lease.unlink()
        self.assertEqual(self.retire(({}, set()))["state"], "retired")

    def test_missing_legacy_anchor_uses_modified_time_for_age_and_birth_for_pid(self):

        now = 1_795_525_000
        self.anchor.rmdir()
        self.candidate.pop("lease")
        self.candidate["legacy"] = {"pid": 1234, "createdMs": (now - 100) * 1000,
                                    "modifiedMs": (now - OWNER.DAY_SECONDS) * 1000}
        self.assertEqual(OWNER.retire(self.candidate, ({}, set()), now)["reason"], "recent-directory")
        self.candidate["legacy"]["modifiedMs"] -= 1000
        self.assertEqual(OWNER.retire(self.candidate, ({1234: (now - 101) * 1000}, set()), now)["reason"], "creator-live")
        self.assertEqual(OWNER.retire(self.candidate, ({}, set()), now)["state"], "retired")
        self.candidate["legacy"].pop("createdMs")
        self.assertEqual(OWNER.retire(self.candidate, ({}, set()), now)["reason"], "missing-anchor-timestamp")

    def test_successful_retirement_budget_does_not_count_live_candidates(self):
        blocked = {**self.candidate, "id": "blocked", "lease": {**self.candidate["lease"], "ino": "0"}}
        later = self.root / "later"
        later.mkdir(mode=0o700)
        next_candidate = {**self.candidate, "id": "next", "path": str(later), "identity": identity(later)}
        result = OWNER.batch({"candidates": [blocked, self.candidate, next_candidate], "limit": 1})
        self.assertEqual([row["state"] for row in result["results"]], ["blocked", "retired", "blocked"])
        self.assertEqual(result["results"][2]["reason"], "batch-budget")
        self.assertTrue(later.exists())

    def test_orphan_recency_includes_nested_files(self):
        self.candidate.pop("lease")
        self.candidate["orphan"] = True
        nested = self.anchor / "nested"
        nested.mkdir()
        file = nested / "recent"
        file.write_text("active install")
        old = time.time() - 2 * OWNER.DAY_SECONDS
        os.utime(self.anchor, (old, old))
        os.utime(nested, (old, old))
        self.assertEqual(self.retire(({}, set()))["reason"], "recent-directory")
        os.utime(file, (old, old))
        self.assertEqual(self.retire(({}, set()))["state"], "retired")

    def test_proc_scan_skips_only_fully_exited_zombie_groups(self):
        for state, threads in (("Z", 1), ("Z", 2), ("S", 1)):
            with self.subTest(state=state, threads=threads):
                fields = [state] + ["0"] * 19
                fields[17] = str(threads)
                fields[19] = "100"
                def source(path, **_kwargs):
                    return io.StringIO("btime 1000\n" if path == "/proc/stat"
                                       else "1234 (fixture) " + " ".join(fields))
                with mock.patch("builtins.open", side_effect=source), \
                     mock.patch.object(OWNER.os, "listdir", return_value=["1234"]), \
                     mock.patch.object(OWNER.os, "stat", return_value=os.stat(self.anchor)), \
                     mock.patch.object(OWNER.os, "readlink", side_effect=PermissionError("unreadable process")):
                    if state == "Z" and threads == 1:
                        self.assertEqual(OWNER.linux_scan({str(self.anchor)}), ({1234: None}, set()))
                    elif state == "Z":
                        with self.assertRaisesRegex(ValueError, "zombie-group-has-threads"):
                            OWNER.linux_scan({str(self.anchor)})
                    else:
                        with self.assertRaises(PermissionError):
                            OWNER.linux_scan({str(self.anchor)})

    @unittest.skipUnless(sys.platform == "linux", "Linux procfs reference contract")
    def test_proc_scan_finds_cwd_descriptor_and_mapping(self):
        file = self.anchor / "mapped"
        file.write_bytes(b"fixture")
        code = "import mmap,os,sys; f=open(sys.argv[1],'r+b'); m=mmap.mmap(f.fileno(),0); print('ready',flush=True); sys.stdin.read()"
        worker = subprocess.Popen([sys.executable, "-I", "-S", "-B", "-c", code, str(file)],
                                  cwd=self.anchor, stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True)
        try:
            self.assertEqual(worker.stdout.readline().strip(), "ready")
            try:
                processes, references = OWNER.process_scan({str(self.anchor)})
            except (PermissionError, ValueError) as error:
                if not isinstance(error, PermissionError) and str(error) != "zombie-group-has-threads":
                    raise
                self.legacy()
                result = OWNER.batch({"candidates": [self.candidate]})["results"][0]
                self.assertEqual(result["reason"], "process-census-unavailable")
                self.assertTrue(file.exists())
                print("Restricted procfs; confirmed retained live reader:", error, flush=True)
            else:
                self.assertIn(worker.pid, processes)
                self.assertIn(str(self.anchor), references)
                print("Complete procfs census found live cwd/fd/maps references", flush=True)
        finally:
            worker.communicate("q", timeout=5)


if __name__ == "__main__":
    unittest.main()
