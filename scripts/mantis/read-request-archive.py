#!/usr/bin/env python3
"""Validate bounded TAR entries before exporting regular UI bundle files."""
import os
from pathlib import Path, PurePosixPath
import sys
import tarfile

mode, source, destination = sys.argv[1:]
limit = 16 * 1024 * 1024
entry_limit = 8192
seen = set()
total = 0

def admit(name, size):
    global total
    if not name or len(name) > 240 or "\\" in name or "\x00" in name or ":" in name:
        raise ValueError("unsafe archive path")
    parts = name.rstrip("/").split("/")
    if any(part in ("", ".", "..") for part in parts) or PurePosixPath(name).is_absolute():
        raise ValueError("unsafe archive path")
    if name in seen or len(seen) >= entry_limit or size < 0 or size > limit:
        raise ValueError("duplicate or oversized archive entry")
    seen.add(name)
    total += size
    if total > 256 * 1024 * 1024:
        raise ValueError("oversized archive")

if mode == "bundle":
    root = Path(destination)
    root.mkdir(mode=0o700)
    with tarfile.open(source, "r:") as archive:
        for entry in archive:
            name = entry.name
            if name.startswith("./"):
                name = name[2:]
            if name in (".", "control-ui", "control-ui/") and entry.isdir():
                continue
            if name.startswith("control-ui/"):
                name = name[len("control-ui/"):]
            admit(name, entry.size)
            if entry.isdir():
                (root / name).mkdir(parents=True, exist_ok=True)
            elif entry.isfile():
                file = root / name
                file.parent.mkdir(parents=True, exist_ok=True)
                data = archive.extractfile(entry).read(limit + 1)
                if len(data) != entry.size:
                    raise ValueError("truncated bundle entry")
                with file.open("xb") as output:
                    output.write(data)
            else:
                raise ValueError("bundle links and special files are forbidden")
    if not (root / "index.html").is_file():
        raise ValueError("bundle has no index.html")
    for directory, _, names in os.walk(root):
        os.chmod(directory, 0o755)
        for name in names:
            os.chmod(Path(directory) / name, 0o444)
else:
    raise ValueError("unknown archive mode")
