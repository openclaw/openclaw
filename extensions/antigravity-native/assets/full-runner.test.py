"""Offline protocol fixtures; does not qualify distinct UIDs, mounts, or systemd."""

import importlib.util
import json
import os
from pathlib import Path
import select
import socket
import stat
import struct
import subprocess
import sys
import tempfile
from types import SimpleNamespace
import unittest
from unittest import mock

ASSETS = Path(__file__).resolve().parent
CLIENT = ASSETS / "full-tool-runner.py"
WORKER = ASSETS / "full_runner.py"
PYTHON = [sys.executable, "-I", "-S", "-B"]
HOST_CWD = "/srv/openclaw-agy-full/projects/demo"


def load(path):
    spec = importlib.util.spec_from_file_location("fixture_asset", path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


@unittest.skipUnless(sys.platform == "linux" and os.getuid() != 0, "requires unprivileged Linux")
class FullRunnerTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.guest_source = subprocess.check_output(
            ["node", "--input-type=module", "-e", 'import {GUEST_FILESYSTEM_PYTHON} from "@openclaw/fs-safe/guest"; process.stdout.write(GUEST_FILESYSTEM_PYTHON)'],
            cwd=ASSETS.parents[2], timeout=5,
        )

    def setUp(self):
        self.root = Path(self.enterContext(tempfile.TemporaryDirectory()))
        self.export = self.root / "export"
        self.project = self.export / "demo"
        self.project.mkdir(parents=True)
        self.chat = self.root / "chat"
        self.chat.mkdir()
        self.private_tmp = self.root / "private-tmp"
        self.private_tmp.mkdir()
        (self.root / "guest.py").write_bytes(self.guest_source)

    def start_worker(self, peer, *, uid=None):
        import fcntl

        args = [WORKER] if uid is None else [__file__, "--fixture-worker", str(uid), self.export, self.private_tmp]
        with open(os.devnull, "rb") as null:
            canary = fcntl.fcntl(null.fileno(), fcntl.F_DUPFD_CLOEXEC, 40)
            try:
                self.assertEqual(canary, 40)
                return subprocess.Popen(
                    PYTHON + args, stdin=peer, cwd=self.chat, pass_fds=(canary,),
                    env={"SYNTHETIC_DECOY": "not-a-secret"},
                    stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                )
            finally:
                os.close(canary)

    def listener(self):
        # A short pathname works even when this checkout's TMPDIR exceeds sun_path.
        server = self.enterContext(socket.socket(socket.AF_UNIX, socket.SOCK_STREAM))
        original = os.getcwd()
        try:
            os.chdir(self.root)
            server.bind("gateway.sock")
        finally:
            os.chdir(original)
        server.listen(1)
        server.settimeout(3)
        return server

    def start_client(self, command, *, fixture_peer=False, stdin=subprocess.DEVNULL):
        return subprocess.Popen(
            PYTHON + [__file__, "--fixture-client", str(fixture_peer), "--", HOST_CWD, command],
            cwd=self.root, stdin=stdin, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
        )

    def file_request(self, kind, relative="demo/input", *options, data=None):
        server = self.listener()
        base = HOST_CWD.rsplit("/", 1)[0]
        argv = ["--filesystem", kind, base + ("/" + relative if relative else ""), *options]
        with subprocess.Popen(
            PYTHON + [__file__, "--fixture-client", "True", *argv], cwd=self.root,
            stdin=subprocess.PIPE if data is not None else subprocess.DEVNULL,
            stdout=subprocess.PIPE, stderr=subprocess.PIPE,
        ) as client:
            if data is not None:
                client.stdin.write(data)
                client.stdin.close()
                client.stdin = None
            try:
                connection, _ = server.accept()
            except TimeoutError:
                stdout, stderr = client.communicate(timeout=1)
                self.fail(f"fixed client never dispatched: {(client.returncode, stdout, stderr)!r}")
            with connection, self.start_worker(connection, uid=os.getuid()) as worker:
                connection.close()
                stdout, stderr = client.communicate(timeout=4)
                worker.wait(timeout=4)
        server.close()
        (self.root / "gateway.sock").unlink()
        return client.returncode, stdout, stderr

    def test_typed_file_round_trip_never_uses_chat_or_shell(self):
        original = b"first\nneedle\n\0"
        (self.chat / "input").write_bytes(b"chat decoy")
        self.assertEqual(self.file_request("canonical-parent", "demo/new"), (0, b"", b""))
        self.assertEqual(self.file_request("create", "demo/input", "0", data=original), (0, b"", b""))
        self.assertEqual(self.file_request("create", "demo/input", "0", data=b"replace"), (17, b"", b""))
        self.assertEqual(self.file_request("read", "demo/input", "32"), (0, original, b""))
        self.assertEqual(self.file_request("search", "demo/input", "32", "2", "needle"), (0, b"[2]", b""))
        code, stdout, stderr = self.file_request("stat")
        self.assertEqual((code, stderr, json.loads(stdout)[:2]), (0, b"", ["file", len(original)]))
        self.assertEqual(self.file_request("list", "demo", "4"), (0, b'[["input","file"]]', b""))
        self.assertEqual(self.file_request("write", "demo/input", "0", data=b"edited"), (0, b"", b""))
        self.assertEqual((self.project / "input").read_bytes(), b"edited")
        self.assertEqual(self.file_request("remove"), (0, b"", b""))
        self.assertEqual(self.file_request("read", "demo/input", "32"), (2, b"", b""))
        self.assertEqual((self.chat / "input").read_bytes(), b"chat decoy")

    def test_typed_aliases_never_read_or_mutate_the_decoy(self):
        (self.chat / "input").write_bytes(b"untouched")
        (self.project / "alias").symlink_to(self.chat, target_is_directory=True)
        (self.project / "input").symlink_to(self.chat / "input")
        (self.project / "internal").symlink_to(self.project, target_is_directory=True)
        os.link(self.chat / "input", self.project / "hardlink")
        for kind, relative, options, data in (
            ("canonical-parent", "demo/alias/missing", [], None),
            ("list", "demo/internal", ["4"], None),
            ("read", "demo/input", ["64"], None),
            ("read", "demo/hardlink", ["64"], None),
            ("stat", "demo/input", [], None),
            ("create", "demo/alias/added", ["1"], b"not authorized"),
            ("remove", "demo/alias/input", [], None),
        ):
            with self.subTest(kind=kind, path=relative):
                self.assertEqual(self.file_request(kind, relative, *options, data=data)[:2], (125, b""))
        self.assertFalse((self.chat / "added").exists())
        self.assertEqual(self.file_request("write", "demo/input", "0", data=b"local replacement")[:2], (0, b""))
        self.assertFalse((self.project / "input").is_symlink())
        self.assertEqual((self.chat / "input").read_bytes(), b"untouched")

    def test_typed_bounds_hold_on_both_sides(self):
        target = HOST_CWD + "/input"
        for args, data in (
            (["exec", target, "touch written"], b""),
            (["read", target, "01"], b""),
            (["read", HOST_CWD + "/../demo/input", "1"], b""),
            (["read", HOST_CWD + ("/" + "x" * 250) * 17, "1"], b""),
            (["create", target, "0"], b"x" * (256 * 1024 + 1)),
        ):
            with self.subTest(kind=args[0], arg_size=len(args[1])):
                result = subprocess.run(
                    PYTHON + [__file__, "--fixture-client", "False", "--filesystem", *args],
                    input=data, capture_output=True, timeout=4,
                )
                self.assertEqual((result.returncode, result.stdout), (125, b""))
                self.assertNotIn(b"isolated service unavailable", result.stderr)  # Before socket lookup.
        (self.project / "input").write_bytes(b"too many bytes")
        (self.project / "sibling").write_bytes(b"")
        self.assertEqual(self.file_request("read", "demo/input", "1"), (27, b"", b""))
        self.assertEqual(self.file_request("list", "demo", "1"), (27, b"", b""))
        self.assertEqual(self.file_request("read", "demo/input", "64", data=b"ignored stdin")[:2], (0, b"too many bytes"))

        # Bypass the client to prove the authenticated worker enforces the wire.
        for fields, trailer in (
            ([b"exec", b"/projects/demo/input"], b""),
            ([b"write", b"/projects/demo/../demo/input", b"0"], b"cannot change"),
            ([b"stat", b"/projects/demo/input"], b"unexpected stdin"),
            ([b"search", b"/projects/demo/input", b"32", b"1", b"x" * 1025], b""),
        ):
            with self.subTest(operation=fields[0]):
                header = b"\0".join(fields)
                body = b"FSv1" + struct.pack("!I", len(header)) + header + trailer
                client, accepted = socket.socketpair()
                with client, accepted:
                    client.sendall(struct.pack("!I", len(body)) + body)
                    with self.start_worker(accepted, uid=os.getuid()) as worker:
                        accepted.close()
                        self.assertEqual(worker.wait(timeout=4), 125)
                    client.settimeout(1)
                    self.assertEqual(client.recv(1), b"f")
        self.assertEqual((self.project / "input").read_bytes(), b"too many bytes")

    def test_typed_file_path_refuses_wrong_guest_bytes(self):
        (self.root / "guest.py").write_bytes(b"fail closed")
        self.assertEqual(self.file_request("create", "demo/input", "0", data=b"payload")[:2], (125, b""))
        self.assertFalse((self.project / "input").exists())

    def test_typed_mutation_does_not_reconnect_after_response_loss(self):
        server = self.listener()
        args = ["--filesystem", "write", HOST_CWD + "/input", "0"]
        with subprocess.Popen(
            PYTHON + [__file__, "--fixture-client", "True", *args], cwd=self.root,
            stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
        ) as client:
            client.stdin.close()  # An authorized empty file replacement.
            client.stdin = None
            accepted, _ = server.accept()
            with accepted:
                accepted.settimeout(3)
                with accepted.makefile("rb") as request:
                    size, = struct.unpack("!I", request.read(4))
                    self.assertTrue(request.read(size).startswith(b"FSv1"))
                # Lost resolution after receipt, not a definite preflight rejection.
            stdout, stderr = client.communicate(timeout=4)
            self.assertEqual((client.returncode, stdout), (125, b""))
            self.assertIn(b"isolated service unavailable", stderr)
            self.assertFalse(select.select([server], [], [], 0)[0])

    def test_fixture_client_and_worker_execute_once_in_export_not_chat(self):
        (self.project / "input").write_text("export fixture", encoding="ascii")
        (self.chat / "input").write_text("chat decoy", encoding="ascii")
        command = ('test "${SYNTHETIC_DECOY+x}" = "" && test ! -S /proc/self/fd/0 && ! read -r ignored '
                   '&& test ! -e /proc/self/fd/40 && test "$TMPDIR" = "$HOME" '
                   '&& test "$PATH" = /usr/bin:/bin && cat input >> written && cat written '
                   '&& printf diagnostic >&2 && exit 7')
        server = self.listener()
        with self.start_client(command, fixture_peer=True, stdin=subprocess.PIPE) as client:
            connection, _ = server.accept()
            with connection, self.start_worker(connection, uid=os.getuid()) as worker:
                connection.close()
                stdout, stderr = client.communicate(b"never forward this to shell\n", timeout=4)
                self.assertEqual((client.returncode, stdout, stderr), (7, b"export fixture", b"diagnostic"))
                self.assertEqual(worker.wait(timeout=4), 0)
        self.assertEqual((self.project / "written").read_bytes(), b"export fixture")
        self.assertFalse((self.chat / "written").exists())

    def test_client_sends_no_request_to_non_root_listener(self):
        server = self.listener()
        with self.start_client("true") as client:
            connection, _ = server.accept()
            with connection:
                connection.settimeout(3)
                self.assertEqual(connection.recv(1), b"")
            stdout, stderr = client.communicate(timeout=4)
            self.assertEqual((client.returncode, stdout), (125, b""))
            self.assertEqual(stderr, b"Antigravity Full tool runner: isolated service unavailable\n")

    def test_actual_client_rejects_paths_and_transport_options(self):
        for args in (["--socket", "elsewhere", "true"], ["--", "/projects/demo", "true"],
                     ["--", HOST_CWD + "/..", "true"], ["--", HOST_CWD + "/", "true"]):
            with self.subTest(args=args):
                result = subprocess.run(PYTHON + [__file__, "--fixture-client", "False", *args],
                                        capture_output=True, timeout=4)
                self.assertEqual(result.returncode, 125)
                self.assertIn(result.stderr.split(b": ")[-1], (b"invalid invocation\n", b"workspace unavailable\n"))

    def test_package_only_includes_the_offline_full_placement(self):
        manifest = json.loads((ASSETS.parent / "package.json").read_text(encoding="utf-8"))
        files = {asset["output"] for asset in manifest["openclaw"]["build"]["staticAssets"]}
        self.assertEqual({file for file in files if file.startswith("assets/openclaw-agy-")}, {
            "assets/openclaw-agy-full.socket", "assets/openclaw-agy-full@.service",
        })
        self.assertFalse(any("egress" in file for file in files))

    def test_client_does_not_import_an_untrusted_adjacent_module(self):
        entry = self.root / CLIENT.name
        entry.write_bytes(CLIENT.read_bytes())
        entry.chmod(0o700)
        sibling = self.root / "tool-runner.py"
        canary = self.root / "imported"
        sibling.write_text(f"open({str(canary)!r}, 'w').close()\n")
        result = subprocess.run(PYTHON + [entry, "--", HOST_CWD, "true"],
                                capture_output=True, timeout=4)
        self.assertEqual(result.returncode, 125)
        self.assertFalse(canary.exists())
        self.assertEqual(result.stderr, b"Antigravity Full tool runner: isolated service unavailable\n")

    def test_runtime_allows_only_the_dangling_systemd_release_stub(self):
        worker = load(WORKER)
        for contents, destination, readable, allowed in (
            (["os-release"], ".os-release-stage/os-release", False, True),
            (["os-release"], ".os-release-stage/os-release", True, False),
            (["os-release"], "/etc/os-release", False, False),
            (["os-release", "unexpected"], ".os-release-stage/os-release", False, False),
        ):
            with (
                self.subTest(contents=contents, destination=destination, readable=readable),
                mock.patch.object(worker.os, "listdir", side_effect=[["host"], contents]),
                mock.patch.object(worker.os, "lstat", side_effect=[
                    SimpleNamespace(st_uid=0, st_mode=stat.S_IFDIR | 0o755),
                    SimpleNamespace(st_uid=0, st_mode=stat.S_IFLNK | 0o777),
                ]),
                mock.patch.object(worker.os, "readlink", return_value=destination),
                mock.patch.object(worker.os.path, "exists", return_value=readable),
            ):
                if allowed:
                    worker.assert_no_host_runtime()
                else:
                    with self.assertRaises(worker.CORE.RunnerError):
                        worker.assert_no_host_runtime()

    def test_worker_denies_wrong_peer_or_missing_placement_before_spawn(self):
        for uid in (None, os.getuid() + 1):
            with self.subTest(expected_uid=uid):
                cwd, command = b"/projects/demo", b"printf x > written"
                request = struct.pack("!II", 4 + len(cwd) + len(command), len(cwd)) + cwd + command
                client, accepted = socket.socketpair()
                with client, accepted:
                    client.sendall(request)
                    with self.start_worker(accepted, uid=uid) as worker:
                        accepted.close()
                        self.assertEqual(worker.wait(timeout=4), 125)
                    try:
                        self.assertEqual(client.recv(1), b"")
                    except ConnectionResetError:
                        pass  # The unauthorized request need not be consumed.
        self.assertFalse((self.project / "written").exists())
        self.assertFalse((self.chat / "written").exists())


if __name__ == "__main__":
    if sys.argv[1:2] == ["--fixture-client"]:
        client = load(CLIENT)
        client.CORE = load(ASSETS / "tool-runner.py")
        # Only this test subprocess redirects the connection to a synthetic endpoint.
        client.SOCKET_PATH = "gateway.sock"
        client.assert_socket = lambda: None
        if sys.argv[2] == "True":
            def verify_fixture_peer(peer):
                if client.CORE.unix_peer_uid(peer) != os.getuid():
                    raise client.CORE.RunnerError(client.DENIAL)
            client.verify_server = verify_fixture_peer
        sys.exit(client.main(sys.argv[3:]))
    if sys.argv[1:2] == ["--fixture-worker"]:
        worker = load(WORKER)
        _, uid, export, private_tmp = sys.argv[1:]
        worker.prepare_stdio()
        with socket.socket(fileno=0) as peer:
            guest = (Path(export).parent / "guest.py").read_bytes()
            sys.exit(worker.serve(peer, int(uid), projects=os.fsencode(export), tmp_dir=private_tmp, guest=guest))
    unittest.main()
