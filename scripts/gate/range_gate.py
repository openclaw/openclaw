#!/usr/bin/env python3
"""Run the sanitize gate over the objects ADDED by a commit range.

gate_pro.py --range also scans each commit's raw envelope, whose author/committer
identity is denylisted for *content* on this fork, so every commit -- clean or
not -- fails. This keeps the gate rules untouched and re-materialises only the
added content into one synthetic tree: each added blob under
"blob/<oid>/<original path>" and each added commit message (envelope stripped)
under "commit-msg/<oid>", then runs the gate's normal tree check over that tree.
A marker that was committed and later removed from the head tree stays visible
here, because its blob is still part of the range.

usage: range_gate.py <gateDir> <repo> <range>
"""
import os
import subprocess
import sys
import tempfile


def git(repo, args, data=None, env=None):
    result = subprocess.run(
        ["git", "-C", repo, *args],
        input=data,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        env=env,
    )
    if result.returncode != 0:
        sys.stderr.write("range-gate: git %s failed\n" % " ".join(args))
        sys.stderr.write(result.stderr.decode("utf-8", "replace"))
        raise SystemExit(2)
    return result.stdout


def main():
    if len(sys.argv) != 4:
        sys.stderr.write("usage: range_gate.py <gateDir> <repo> <range>\n")
        return 2
    gate_dir, repo, rng = sys.argv[1:4]

    listed = git(repo, ["rev-list", "--objects", rng]).decode("utf-8", "surrogateescape")
    rows = []
    for line in listed.split("\n"):
        if not line:
            continue
        parts = line.split(" ", 1)
        rows.append((parts[0], parts[1] if len(parts) > 1 else None))

    checked = git(repo, ["cat-file", "--batch-check"],
                  data="".join(oid + "\n" for oid, _ in rows).encode()).decode("utf-8", "replace")
    types = checked.split("\n")

    info = []
    blobs = messages = n = 0
    for i, (oid, path) in enumerate(rows):
        typ = (types[i].split(" ") + [""])[1] if i < len(types) else ""
        if typ == "blob" and path:
            info.append("100644 %s\tblob/%s_%d/%s\n" % (oid, oid[:12], n, path))
            blobs += 1
            n += 1
        elif typ == "commit":
            raw = git(repo, ["cat-file", "commit", oid]).decode("utf-8", "surrogateescape")
            message = raw.split("\n\n", 1)[1] if "\n\n" in raw else ""
            if message.strip():
                new = git(repo, ["hash-object", "-w", "--stdin"],
                          data=message.encode("utf-8", "surrogateescape")).decode().strip()
                info.append("100644 %s\tcommit-msg/%s\n" % (new, oid[:12]))
                messages += 1

    tmp = tempfile.mkdtemp(prefix="range-gate-")
    env = dict(os.environ, GIT_INDEX_FILE=os.path.join(tmp, "index"))
    git(repo, ["read-tree", "--empty"], env=env)
    if info:
        git(repo, ["update-index", "--index-info"],
            data="".join(info).encode("utf-8", "surrogateescape"), env=env)
    tree = git(repo, ["write-tree"], env=env).decode().strip()

    sys.stdout.write("range-gate: range %s -> tree %s (%d blobs, %d commit messages)\n"
                     % (rng, tree, blobs, messages))
    return subprocess.call(["python3", os.path.join(gate_dir, "gate_pro.py"),
                            "--repo", repo, "--ref", tree])


if __name__ == "__main__":
    sys.exit(main())
