"""Life only. Prepare a protected-base pin or run the unchanged reader-floor check."""
import hashlib
import json
import os
import re
import runpy
import subprocess
import sys
from pathlib import Path

PIN = "downstream/schema-import.json"
LIST = "scripts/lib/schema-reader-floor-files.mjs"
CHECK = ["node", "--import", "./scripts/tsx.mjs", "scripts/check-schema-reader-floor.mts"]
PENDING = "[state/agent-db] agent database schema migration pending"


def require(ok):
    if not ok:
        raise ValueError("unverified schema import")


def git(*args):
    return subprocess.check_output(["git", "--no-replace-objects", *args], timeout=60)


def guards(base):
    # Read only the trusted base's exported list. Never evaluate candidate JS here.
    source = git("show", f"{base}:{LIST}")
    result = subprocess.check_output(
        ["node", "--input-type=module", "-"], input=source +
        b"\nconsole.log(JSON.stringify(SCHEMA_READER_FLOOR_GUARD_FILES));\n",
        env={"PATH": os.environ["PATH"]}, timeout=10)
    paths = json.loads(result)
    require(LIST in paths and CHECK[-1] in paths and len(set(paths)) == len(paths))
    return sorted(paths)


def fingerprint(tree, paths):
    raw = git("ls-tree", "-r", "-z", tree, "--", *paths)
    rows = raw.removesuffix(b"\0").split(b"\0")
    require([row.split(b"\t", 1)[1].decode() for row in rows] == paths)
    require(all(row.startswith((b"100644 blob ", b"100755 blob ")) for row in rows))
    return hashlib.sha256(raw).hexdigest()


def version(tree):
    return json.loads(git("show", f"{tree}:package.json"))["version"]


def candidate_digest(tree):
    # Exclude only the pin itself to avoid a circular hash. Its bytes must
    # separately match protected main. Include all launchers and dependencies.
    return hashlib.sha256(b"\0".join(
        row for row in git("ls-tree", "-r", "-z", tree).split(b"\0")
        if row.partition(b"\t")[2] != PIN.encode()
    )).hexdigest()


def prepare(name, tag, candidate):
    require(re.fullmatch("[0-9a-f]{40}", candidate))
    review = runpy.run_path(str(Path(__file__).with_name("fork-review.py")))
    require(review["api"](review["UPSTREAM"], "")["id"] == review["UPSTREAM_ID"])
    signed = review["release"](name, tag)
    target = version(signed["tree"])
    identity = review["version_identity"](name, [target])
    if identity["baseTag"]:
        signed["baseObject"] = review["correction_base"](identity["baseTag"], signed["commit"])
    signed.update(version=target, fingerprint=fingerprint(signed["tree"], guards("HEAD")))
    require(target == version(candidate) != version("HEAD"))
    require(fingerprint(candidate, guards("HEAD")) == signed["fingerprint"])
    signed["candidate"] = candidate_digest(candidate)
    review["tag_ref"](name, tag)
    print(json.dumps(signed, indent=2, sort_keys=True))


def verify(base, head, pin, log):
    for key in ("tag", "commit", "tree"):
        require(re.fullmatch("[0-9a-f]{40}", pin[key]))
    require(version(base) != pin["version"] == version(head))
    paths = guards(base)
    require(fingerprint(head, paths) == pin["fingerprint"])
    changed = git("diff", "--no-renames", "--name-only", "-z", base, head, "--", *paths)
    names = changed.decode().split("\0")[:-1]
    require(names and set(names) <= set(paths))
    files = ", ".join(f"`{name}`" for name in names)
    expected = (
        "::error title=schema-reader-floor::schema-reader-floor: this PR edits the schema "
        f"classifier or this check ({files}). These files decide whether a schema change "
        "keeps the old floor of every store, and whether an edit only makes them stricter "
        "cannot be decided cheaply, so these edits count as a possible floor raise. "
        "If the raise is intended, a maintainer lands this PR by hand."
    )
    simulation, finding, summary = [line for line in log.splitlines() if line != PENDING]
    require(re.fullmatch(r"schema-reader-floor: agent SQLite simulation \(\d+\.\d{3}s\)\.", simulation))
    require(finding == expected)
    require(re.fullmatch(r"schema-reader-floor: 1 finding\(s\) \(\d+\.\ds\)\.", summary))


def check(base):
    require(re.fullmatch("[a-f0-9]{40}", base))
    head = git("rev-parse", "HEAD").decode().strip()
    git("diff", "--exit-code", "--quiet", head, "--")
    pin = None
    if git("ls-tree", base, "--", PIN):
        raw = git("show", f"{base}:{PIN}")
        pin = json.loads(raw)
        if version(base) == pin["version"] or version(head) != pin["version"]:
            pin = None
        else:
            require(raw == git("show", f"{head}:{PIN}"))
            require(candidate_digest(head) == pin["candidate"])
            require(fingerprint(head, guards(base)) == pin["fingerprint"])
    result = subprocess.run([*CHECK, base], stdout=subprocess.PIPE, stderr=subprocess.STDOUT)
    sys.stdout.buffer.write(result.stdout)
    sys.stdout.flush()
    if result.returncode != 1 or pin is None:
        return result.returncode
    verify(base, head, pin, result.stdout.decode())
    git("diff", "--exit-code", "--quiet", head, "--")
    print("Life: signed classifier identity verified; compatibility checks passed.", pin["commit"])
    return 0


if __name__ == "__main__":
    if sys.argv[1] == "--prepare":
        prepare(*sys.argv[2:])
    else:
        sys.exit(check(*sys.argv[1:]))
