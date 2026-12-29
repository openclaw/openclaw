"""PR cache kernel-lease and retirement safety contracts (stdlib only)."""

import ctypes
import errno
import importlib.util
import io
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import time
import unittest
from unittest import mock


HELPER = Path(__file__).resolve().parents[2] / "scripts/pr-lib/cache-lifetime-process.py"
SPEC = importlib.util.spec_from_file_location("cache_lifetime_process", HELPER)
OWNER = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(OWNER)


def identity(path):
    value = os.lstat(path)
    return {key: str(getattr(value, "st_" + key)) for key in ("dev", "ino", "uid", "mode")}


class DarwinCensusTests(unittest.TestCase):
    def record(self, pid=None, name="/fixture/file"):
        return (f"p{pid or os.getpid()}\0u{os.getuid()}\0\n"
                "fcwd\0tDIR\0n/fixture\0\n"
                f"ftxt\0tREG\0n{name}\0\n")

    def test_requires_complete_nul_framed_owned_file_and_mapping_records(self):
        valid = self.record()
        self.assertEqual(OWNER.darwin_files(valid, {"/fixture"}), ({os.getpid()}, {"/fixture"}))
        for output in ("", valid.rstrip("\0\n"), valid.replace("fcwd\0tDIR\0n/fixture\0\n", ""),
                       valid.replace("ftxt", "fNOFD"), valid.replace("tREG", "tunknown"),
                       valid.replace("n/fixture/file", "n/fixture/file (stat: Permission denied)"),
                       valid.replace("n/fixture/file", "nunknown"),
                       valid.replace("n/fixture/file", "n/volume -- tail"), valid.replace("tREG\0", ""),
                       valid.replace(f"u{os.getuid()}", f"u{os.getuid() + 1}"),
                       valid + valid, valid.replace("tREG\0", "tREG\0tREG\0")):
            with self.subTest(output=output), self.assertRaises(ValueError):
                OWNER.darwin_files(output, {"/fixture"})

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

    @unittest.skipUnless(sys.platform == "darwin", "Darwin native file census")
    def test_native_cwd_descriptor_and_closed_descriptor_mapping(self):
        with tempfile.TemporaryDirectory(prefix="pr-retirement-holder-") as root:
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
                                         "-p", str(child.pid), "-F0pufnt"], capture_output=True,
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

    def test_selected_operation_requires_strict_complete_census(self):
        self.candidate.pop("lease")
        self.candidate["settledInstallation"] = True
        with mock.patch.object(OWNER, "process_scan", side_effect=OWNER.CensusFailure("before", "identity-denied")) as scan:
            result = OWNER.batch({"candidates": [self.candidate], "limit": 1})
        scan.assert_called_once_with({str(self.anchor)}, strict=True)
        self.assertEqual(result["results"][0]["reason"], "process-census-unavailable")
        self.assertEqual(result["results"][0]["census"], {"phase": "before", "category": "identity-denied"})
        self.assertTrue(self.anchor.exists())

    def test_settled_check_only_then_descriptor_removal_preserves_neighbor(self):
        self.candidate.pop("lease")
        self.candidate.update(settledInstallation=True, checkOnly=True)
        outside = self.root / "outside"
        outside.mkdir()
        (outside / "keep").write_text("untouched")
        (self.anchor / "alias").symlink_to(outside, target_is_directory=True)
        self.assertEqual(self.retire(({}, set()))["state"], "verified")
        self.assertTrue(self.anchor.exists())
        self.candidate["checkOnly"] = False
        self.assertEqual(self.retire(({}, set()))["state"], "retired")
        self.assertFalse(self.anchor.exists())
        self.assertEqual((outside / "keep").read_text(), "untouched")

    def test_settled_installation_does_not_enter_mount_opened_after_preflight(self):
        self.candidate.pop("lease")
        self.candidate["settledInstallation"] = True
        nested = self.anchor / "nested"
        nested.mkdir()
        protected = nested / "protected"
        protected.write_text("untouched")
        nested_inode = nested.stat().st_ino
        real_volume = OWNER.descriptor_volume

        def volume(fd):
            if os.fstat(fd).st_ino == nested_inode:
                return (os.fstat(fd).st_dev, "other-mount")
            return real_volume(fd)

        with mock.patch.object(OWNER, "descriptor_volume", side_effect=volume):
            result = self.retire(({}, set()))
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
