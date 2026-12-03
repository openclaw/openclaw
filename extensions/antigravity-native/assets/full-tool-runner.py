#!/usr/bin/python3 -ISB
"""Fixed host-side client for an already admitted Antigravity Full operation."""

import importlib.machinery
import importlib.util
import os
import stat
import sys

SOCKET_PATH = "/run/openclaw-agy-full/gateway.sock"
HOST_PROJECTS = b"/srv/openclaw-agy-full/projects"
DENIAL = "isolated service unavailable"
CORE = None


def load_verified_core():
    # The Gateway has already verified the directories and entrypoint. Pin and
    # validate the sibling inode too, before executing any of its Python code.
    sibling = os.path.join(os.path.dirname(__file__), "tool-runner.py")
    source = os.open(sibling, os.O_RDONLY | os.O_NOFOLLOW | os.O_CLOEXEC | os.O_NONBLOCK)
    try:
        info = os.fstat(source)
        if (not stat.S_ISREG(info.st_mode) or info.st_uid != 0 or info.st_mode & 0o6022
                or not 0 < info.st_size <= 65536):
            raise OSError(DENIAL)
        loader = importlib.machinery.SourceFileLoader("agy_exec_core", f"/proc/self/fd/{source}")
        spec = importlib.util.spec_from_loader(loader.name, loader)
        module = importlib.util.module_from_spec(spec)
        loader.exec_module(module)
        return module
    finally:
        os.close(source)


def assert_socket():
    # No writable parent or symlink may redirect an admitted command.
    for path in ("/", "/run", "/run/openclaw-agy-full"):
        info = os.stat(path, follow_symlinks=False)
        if not stat.S_ISDIR(info.st_mode) or info.st_uid != 0 or info.st_mode & 0o022:
            raise CORE.RunnerError(DENIAL)
    info = os.stat(SOCKET_PATH, follow_symlinks=False)
    if not stat.S_ISSOCK(info.st_mode) or info.st_uid != 0 or stat.S_IMODE(info.st_mode) != 0o660:
        raise CORE.RunnerError(DENIAL)


def verify_server(peer):
    # systemd opened the listening socket as root, not as the worker identity.
    if CORE.unix_peer_uid(peer) != 0:
        raise CORE.RunnerError(DENIAL)


def run_filesystem(args):
    kind, suffix, options = CORE.full_fs_args(args, HOST_PROJECTS)
    path = (CORE.FULL_PROJECTS + suffix).decode("utf-8")
    assert_socket()
    return CORE.run_fs_client([kind, path, *args[2:]], kind, options,
                              socket_path=SOCKET_PATH, verify_peer=verify_server)


def main(args):
    global CORE
    try:
        if (sys.platform != "linux" or not sys.flags.isolated or not sys.flags.no_site
                or not sys.flags.dont_write_bytecode or os.geteuid() == 0):
            raise OSError(DENIAL)
        if CORE is None:
            CORE = load_verified_core()
    except (OSError, ImportError, SyntaxError, ValueError):
        print(f"Antigravity Full tool runner: {DENIAL}", file=sys.stderr)
        return 125
    try:
        if args[:1] == ["--filesystem"]:
            return run_filesystem(args[1:])
        if len(args) != 3 or args[0] != "--" or not args[2]:
            raise CORE.RunnerError("invalid invocation")
        cwd = CORE.FULL_PROJECTS + CORE.canonical_suffix(os.fsencode(args[1]), HOST_PROJECTS)
        assert_socket()
        return CORE.run_client(cwd, args[2], socket_path=SOCKET_PATH, verify_peer=verify_server)
    except (CORE.RunnerError, OSError, EOFError, ValueError) as failure:
        detail = str(failure) if isinstance(failure, CORE.RunnerError) else DENIAL
        print(f"Antigravity Full tool runner: {detail}", file=sys.stderr)
        return 125


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
