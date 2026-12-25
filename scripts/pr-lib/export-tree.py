"""Export exact revision blobs without archive's whole-tree index/hydration."""

import os
from pathlib import Path
import re
import subprocess
import sys
import tempfile


# Bootstrapped directly from the authenticated revision; no local imports.
binary, repository, revision, destination, *paths = sys.argv[1:]
git = [binary, "-C", repository]
listing = subprocess.check_output(
    [*git, "--literal-pathspecs", "ls-tree", "-r", "-z", "--full-tree", revision, "--", *paths]
)
rows = listing.split(b"\0")
if rows.pop() != b"":
    raise ValueError("Incomplete export listing")
entries = []
for row in rows:
    match = re.fullmatch(rb"(100644|100755|120000) blob ([a-f0-9]{40}|[a-f0-9]{64})\t(.+)", row, re.S)
    if not match:
        raise ValueError("Invalid export entry")
    mode, oid, name = match.groups()
    if any(part in (b"", b".", b"..") for part in name.split(b"/")):
        raise ValueError("Invalid export path")
    entries.append((mode, oid, name))

files = {name for _, _, name in entries} if paths else set()
for path in paths:
    encoded = os.fsencode(path)
    if encoded not in files and not any(name.startswith(encoded + b"/") for name in files):
        raise ValueError("Missing export component: " + path)


def prepare_batch(requests):
    requested = b"".join(oid + b"\n" for _, oid, _ in entries)
    requests.write(requested)
    requests.seek(0)
    probe = subprocess.run(
        [*git, "--no-lazy-fetch", "cat-file", "--batch-check=%(objectname)", "--buffer"],
        stdin=requests,
        stdout=subprocess.PIPE,
        stderr=subprocess.DEVNULL,
    )
    if probe.returncode == 0 and probe.stdout == requested:
        return
    with tempfile.TemporaryDirectory(prefix=".pr-export-index-", dir=destination) as scratch:
        env = dict(os.environ, GIT_INDEX_FILE=str(Path(scratch).resolve() / "index"))
        subprocess.run([*git, "update-index", "-z", "--index-info"], input=listing, env=env, check=True)
        subprocess.run([*git, "write-tree"], env=env, check=True, stdout=subprocess.DEVNULL)


def export_blobs(child):
    try:
        for mode, oid, name in entries:
            header = child.stdout.readline().split()
            if len(header) != 3 or header[:2] != [oid, b"blob"]:
                raise ValueError("Unavailable export blob: " + os.fsdecode(name))
            size = int(header[2])
            data = child.stdout.read(size)
            if len(data) != size or child.stdout.read(1) != b"\n":
                raise ValueError("Incomplete export blob")
            path = Path(destination) / os.fsdecode(name)
            path.parent.mkdir(parents=True, exist_ok=True)
            if mode == b"120000":
                os.symlink(data, os.fsencode(path))
            else:
                with path.open("xb") as output:
                    output.write(data)
                path.chmod(0o755 if mode == b"100755" else 0o644)
        if child.wait() != 0:
            raise RuntimeError("Git export failed")
    finally:
        if child.poll() is None:
            child.kill()


with tempfile.TemporaryFile(dir=destination) as requests:
    prepare_batch(requests)
    requests.seek(0)
    with subprocess.Popen(
        [*git, "cat-file", "--batch", "--buffer"], stdin=requests, stdout=subprocess.PIPE
    ) as child:
        export_blobs(child)
