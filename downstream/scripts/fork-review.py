"""Build the trusted review input for AshleyHollis/openclaw. Never publish a status or approve."""
import argparse
import hashlib
import json
import os
import re
import subprocess
import sys
from pathlib import Path

FORK_OWNER = "AshleyHollis"
FORK_OWNER_ID = 6480970
FORK = f"{FORK_OWNER}/openclaw"
UPSTREAM = "openclaw/openclaw"
FORK_ID = 1304656643
UPSTREAM_ID = 1103012935
OWNERS = ".github/CODEOWNERS"


def require(ok, reason):
    if not ok:
        raise ValueError(reason)


def oid(value):
    require(isinstance(value, str) and re.fullmatch("[0-9a-f]{40}", value), "invalid Git ID")
    return value


def git(*args, data=None):
    env = dict(os.environ, GIT_NO_LAZY_FETCH="1", GIT_NO_REPLACE_OBJECTS="1",
               GIT_OPTIONAL_LOCKS="0", GIT_ALLOW_PROTOCOL="", GIT_TERMINAL_PROMPT="0")
    return subprocess.check_output(["git", *args], input=data, env=env, timeout=60, stderr=subprocess.PIPE)


def api(repo, route):
    data = subprocess.check_output(
        ["gh", "api", "--hostname", "github.com", "--method", "GET", f"repos/{repo}/{route}".rstrip("/")],
        timeout=30, stderr=subprocess.PIPE,
    )
    return json.loads(data)


def pull(number, head):
    pr = api(FORK, f"pulls/{number}")
    base = pr["base"]
    require(pr["number"] == number and pr["state"] == "open", "not the requested open PR")
    require(base["repo"]["id"] == FORK_ID and base["repo"]["full_name"] == FORK
            and base["ref"] == "main", "unexpected target")
    require(base["repo"].get("fork") is True, "unexpected or missing fork status")
    owner = base["repo"].get("owner")
    require(isinstance(owner, dict) and owner.get("type") == "User"
            and owner.get("login") == FORK_OWNER and owner.get("id") == FORK_OWNER_ID,
            "unexpected or missing fork owner")
    require(oid(pr["head"]["sha"]) == head, "PR head changed")
    return dict(repository=FORK, repositoryId=FORK_ID, owner=owner["id"],
                pr=number, base=oid(base["sha"]), head=head,
                source=pr["head"]["repo"]["id"], author=pr["user"]["id"],
                githubFiles=pr["changed_files"])


def tag_ref(name, tag=None):
    ref = api(UPSTREAM, f"git/ref/tags/{name}")
    found = oid(ref["object"]["sha"])
    require(ref["ref"] == f"refs/tags/{name}" and ref["object"]["type"] == "tag"
            and (tag is None or found == tag), "upstream tag moved or is not annotated")
    return found


def verified(obj, expected):
    check = obj["verification"]
    require(obj["sha"] == expected and check["verified"] is True and check["reason"] == "valid",
            "missing or invalid GitHub signature verification")


def version_identity(name, versions):
    script = """
      import {parseReleaseVersion, resolveReleaseTagPackageIdentity, classifyReleaseTrain}
        from "./scripts/lib/release-version.mjs";
      const [tag, ...versions] = process.argv.slice(1);
      const parsed = parseReleaseVersion(tag.slice(1));
      if (parsed?.channel !== "stable") process.exit(1);
      const tags = versions.map(v => resolveReleaseTagPackageIdentity(tag, v).baseTag);
      console.log(JSON.stringify({train: classifyReleaseTrain(parsed), baseTag: tags.find(Boolean) ?? null}));
    """
    require(all(isinstance(v, str) and len(v) <= 64 for v in versions), "invalid release identity")
    result = subprocess.run(["node", "--input-type=module", "-e", script, "--", name, *versions],
                            env={"PATH": os.environ["PATH"]}, capture_output=True, timeout=15)
    require(result.returncode == 0, "invalid release identity")
    return json.loads(result.stdout)


def correction_base(name, commit):
    tag = tag_ref(name)
    base = api(UPSTREAM, f"git/tags/{tag}")
    verified(base, tag)
    require(base["tag"] == name and base["object"]["type"] == "commit"
            and base["object"]["sha"] == commit, "correction must use the same commit")
    return tag


def release(name, tag):
    require(len(name) <= 64 and re.fullmatch(r"v[0-9.]+(?:-[0-9]+)?", name), "invalid stable tag")
    oid(tag)
    published = api(UPSTREAM, f"releases/tags/{name}")
    require(published["tag_name"] == name and published["draft"] is False
            and published["prerelease"] is False, "not a published stable release")
    tag_ref(name, tag)
    annotated = api(UPSTREAM, f"git/tags/{tag}")
    verified(annotated, tag)
    require(annotated["tag"] == name and annotated["object"]["type"] == "commit",
            "unexpected signed tag target")
    commit = oid(annotated["object"]["sha"])
    data = api(UPSTREAM, f"git/commits/{commit}")
    verified(data, commit)
    tree = oid(data["tree"]["sha"])
    require(git("cat-file", "tag", tag).startswith(
        f"object {commit}\ntype commit\ntag {name}\n".encode()), "local tag differs")
    require(tree_id(commit) == tree, "local release tree differs")
    return dict(name=name, tag=tag, commit=commit, tree=tree, releaseId=published["id"])


def tree_id(commit):
    line = git("cat-file", "commit", commit).split(b"\n", 1)[0]
    require(line.startswith(b"tree "), "missing commit tree")
    return oid(line[5:].decode("ascii"))


def entries(tree):
    raw = git("ls-tree", "-r", "-z", "--full-tree", tree)
    require(raw.endswith(b"\0"), "empty or truncated tree listing")
    result = {}
    for item in raw[:-1].split(b"\0"):
        info, path = item.split(b"\t", 1)
        path = path.decode("utf-8")
        require(path and path not in result, "ambiguous tree path")
        mode, kind, blob = info.decode("ascii").split()
        require((kind == "blob" and mode in {"100644", "100755", "120000"})
                or (kind, mode) == ("commit", "160000"), "unsupported Git entry")
        result[path] = f"{mode}:{oid(blob)}"
    return result


def owner_rules(files):
    mode, blob = files[OWNERS].split(":")
    require(mode == "100644", "invalid CODEOWNERS object")
    rules = []
    for raw in git("cat-file", "blob", blob).decode("utf-8").splitlines():
        if not raw.strip() or raw.lstrip().startswith("#"):
            continue
        path, owner = raw.split()
        release_workflows = (path == "/.github/workflows/*release*.yml"
                             and owner == "@openclaw/release-managers-openclaw")
        require(re.fullmatch(r"/[A-Za-z0-9_./*-]+", path)
                and (path.count("*") <= 1 or release_workflows)
                and re.fullmatch(r"@openclaw/[A-Za-z0-9_-]+", owner), "unsupported owner rule")
        pattern = re.escape(path[1:].rstrip("/")).replace(r"\*", "[^/]*")
        suffix = "/.*" if path.endswith("/") else "(?:/.*)?"
        rules.append((re.compile(pattern + suffix, re.DOTALL), owner))
    require(rules, "empty CODEOWNERS")
    return list(reversed(rules))


def matches(rules, paths):
    result = {}
    for path in paths:
        for matcher, owner in rules:
            if matcher.fullmatch(path):
                result[path] = owner
                break
    return result


def inventory(identity, signed):
    before = entries(identity["baseTree"])
    after = entries(identity["headTree"])
    upstream = entries(signed["tree"]) if signed else {}
    paths = sorted(p for p in before.keys() | after.keys() if before.get(p) != after.get(p))
    added = sum(p not in before for p in paths)
    removed = sum(p not in after for p in paths)
    require(paths and len(paths) - min(added, removed) <= identity["githubFiles"] <= len(paths),
            "changed-file count inconsistent with complete trees")
    retained = sorted(p for p in before.keys() | upstream.keys()
                      if signed and before.get(p) == after.get(p) != upstream.get(p))
    objects = {entry.split(":")[1] for p in paths + retained
               for entry in (before.get(p), after.get(p), upstream.get(p))
               if entry and not entry.startswith("160000:")}
    if objects:
        data = ("\n".join(sorted(objects)) + "\n").encode()
        types = git("cat-file", "--batch-check=%(objecttype)", data=data)
        require(types == b"blob\n" * len(objects), "missing review blob")
    base_rules = owner_rules(before)
    result = {
        "identity": identity, "release": signed, "pathCount": len(paths),
        "localBlobsChecked": len(objects),
        "columns": ["path", "base", "head", "upstream"],
        "paths": [[p, before.get(p), after.get(p), upstream.get(p)] for p in paths],
        "baseOwners": matches(base_rules, paths),
    }
    if signed:
        versions = []
        for files in (after, upstream):
            mode, blob = files["package.json"].split(":")
            require(mode == "100644", "invalid package manifest")
            versions.append(json.loads(git("cat-file", "blob", blob))["version"])
        train = version_identity(signed["name"], versions)
        if train["baseTag"]:
            train["baseObject"] = correction_base(train["baseTag"], signed["commit"])
        result["releaseIdentity"] = train
        special = [p for p in paths if p not in after or after[p] != upstream.get(p)
                   or not after[p].startswith(("100644:", "100755:"))]
        result.update(
            retainedBaseOwners=matches(base_rules, retained),
            signedRegularMatches=len(paths) - len(special), inspectDirectly=special,
            retainedDelta=[[p, after.get(p), upstream.get(p)] for p in retained],
            releaseOwners=matches(owner_rules(upstream), paths + retained),
        )
    return result


def check_base(base, preview, imported):
    require(git("rev-parse", "HEAD").strip() == base.encode()
            and Path(os.fsdecode(git("rev-parse", "--show-toplevel").strip())) == Path.cwd(),
            "run in the trusted current base checkout")
    checker = Path(__file__).read_bytes()
    if not preview:
        script = "downstream/scripts/fork-review.py"
        require(git("ls-tree", base, "--", script), "checker not installed on trusted base")
        expected = git("cat-file", "blob", base + ":" + script)
        require(checker == expected, "checker differs from trusted base")
    files = [] if preview else ["downstream/fork-review.md"]
    if imported:
        files.append("scripts/lib/release-version.mjs")
    for name in files:
        path = Path.cwd() / name
        require(path.resolve() == path and path.read_bytes() == git("cat-file", "blob", base + ":" + name),
                "policy or version parser differs from base")
    return hashlib.sha256(checker).hexdigest()


def prepare(number, head, name=None, tag=None, reviewed_scope=None, *, preview=False):
    require(number > 0 and ((name is None and tag is None) or (name and tag)),
            "use a positive PR and both release pins or neither")
    require(not preview or reviewed_scope is None, "a preview cannot recheck an independent review")
    oid(head)
    first = pull(number, head)
    base = first["base"]
    checker = check_base(base, preview, name is not None)
    require(git("merge-base", "--all", base, head).strip() == base.encode(),
            "base not current in head or merge base ambiguous")
    if name:
        require(api(UPSTREAM, "")["id"] == UPSTREAM_ID, "unexpected release repository")
    signed = release(name, tag) if name else None
    identity = dict(first, baseTree=tree_id(base), headTree=tree_id(head), checkerSHA256=checker,
                    mode="preview" if preview else "base")
    content = inventory(identity, signed)
    if signed:
        tag_ref(name, tag)
        train = content["releaseIdentity"]
        if train["baseTag"]:
            tag_ref(train["baseTag"], train["baseObject"])
    main = api(FORK, "git/ref/heads/main")
    require(main["ref"] == "refs/heads/main" and main["object"]["type"] == "commit"
            and main["object"]["sha"] == base, "main changed or stale PR base")
    require(first == pull(number, head), "PR identity changed during comparison")
    scope = hashlib.sha256(json.dumps(content, sort_keys=True, separators=(",", ":")).encode()).hexdigest()
    if reviewed_scope is not None:
        require(scope == reviewed_scope, "reviewed scope changed")
    return dict(scope=scope, comparison=content, approval=False)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("pr", type=int)
    parser.add_argument("head", help="expected 40-character current PR commit")
    parser.add_argument("--release", nargs=2, metavar=("STABLE_TAG", "TAG_OBJECT"))
    parser.add_argument("--reviewed-scope", help="compare to the independent review's scope, not a vote")
    parser.add_argument("--preview", action="store_true", help="unadopted comparison; no scope recheck")
    args = parser.parse_args()
    try:
        report = prepare(args.pr, args.head, *(args.release or (None, None)), args.reviewed_scope,
                         preview=args.preview)
    except (KeyError, ValueError, TypeError, OSError, subprocess.SubprocessError) as error:
        reason = str(error) if type(error) is ValueError else type(error).__name__
        sys.exit("No complete comparison: " + reason)
    json.dump(report, sys.stdout, sort_keys=True, separators=(",", ":"))
    print()


if __name__ == "__main__":
    main()
