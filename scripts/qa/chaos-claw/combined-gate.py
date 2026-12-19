#!/usr/bin/env python3
"""Private hosted validation input. Run with python3 -I -S from the reconstructed root."""
import hashlib
import json
import os
from pathlib import Path
import platform
import re
import signal
import stat
import subprocess
import sys
import tempfile
import time

MANIFEST_SHA = "7f2f3c5ef50817891244deac0777dc42c79554c62cf0107df4427ae58ac87a34"
HERE = Path(__file__).resolve()
ROOT = Path.cwd().resolve()
START = time.monotonic()
phases = []
summary = {"schema": 1, "result": "incomplete", "phases": phases}
clock = time.monotonic


class Gate(Exception):
    pass


class ProbeFailure(Gate):
    def __init__(self, label, category, rc=None):
        super().__init__("probe-timeout" if category == "timeout" else "probe-failed")
        self.detail = {"label": label, "category": category}
        if rc is not None:
            self.detail["signal" if rc < 0 else "exit"] = abs(rc)


def need(ok, reason):
    if not ok:
        raise Gate(reason)


def elapsed(t):
    return int((clock() - t) * 1000)


def digest(data):
    return hashlib.sha256(data).hexdigest()


def regular(path, limit, reason):
    info = path.lstat()
    need(stat.S_ISREG(info.st_mode) and info.st_size <= limit, reason)
    with path.open("rb") as f:
        data = f.read(limit + 1)
    need(len(data) == info.st_size and len(data) <= limit, reason)
    return data


def hashfile(path):
    with path.open("rb") as f:
        return hashlib.file_digest(f, "sha256").hexdigest()


def compact(data):
    return json.dumps(data, sort_keys=True, separators=(",", ":"), ensure_ascii=True).encode()


def save(name, obj):
    target = OUT / name
    fd, tmp = tempfile.mkstemp(dir=OUT, prefix=".receipt-")
    with os.fdopen(fd, "wb") as f:
        f.write(compact(obj) + b"\n")
    os.replace(tmp, target)


def cancel(*unused):
    raise Gate("interrupted")


def childenv(work):
    return {"CI": "true", "PATH": PATH, "HOME": HOME, "RUNNER_TEMP": str(work),
            "TMPDIR": str(work), "TMP": str(work), "TEMP": str(work), "LC_ALL": "C.UTF-8",
            "GIT_OPTIONAL_LOCKS": "0", "GIT_NO_LAZY_FETCH": "1", "GIT_TERMINAL_PROMPT": "0",
            "GIT_ALLOW_PROTOCOL": "", "COREPACK_ENABLE_NETWORK": "0", "COREPACK_HOME": COREPACK_HOME,
            "PNPM_CONFIG_FROZEN_LOCKFILE": "true", "npm_config_offline": "true"}


def subprocess_exit(argv, env, deadline, out=subprocess.DEVNULL, err=subprocess.DEVNULL, *, probe_label=None):
    need(deadline > clock(), "deadline-before-launch")
    try:
        p = subprocess.Popen(argv, cwd=ROOT, env=env, stdin=subprocess.DEVNULL,
                             stdout=out, stderr=err, start_new_session=True)
    except OSError:
        if probe_label is not None:
            raise ProbeFailure(probe_label, "launch-failure") from None
        raise
    if probe_label is None:
        return wait_owned(p, deadline)
    try:
        return wait_owned(p, deadline)
    except Gate as exc:
        category = {"command-timeout": "timeout", "interrupted": "interrupted"}.get(str(exc), "cleanup-unconfirmed")
        raise ProbeFailure(probe_label, category, p.returncode) from None
    except OSError:
        raise ProbeFailure(probe_label, "process-error", p.returncode) from None


def wait_owned(p, deadline):
    try:
        return p.wait(timeout=max(0, deadline - clock()))
    except subprocess.TimeoutExpired:
        raise Gate("command-timeout") from None
    finally:
        # Stop the owned process group on interruption, and refuse surviving group members.
        try:
            os.killpg(p.pid, 0)
        except ProcessLookupError:
            remaining = False
        else:
            remaining = True
        if remaining:
            try:
                os.killpg(p.pid, signal.SIGKILL)
            except ProcessLookupError:
                pass
            try:
                p.wait(timeout=3)
            except subprocess.TimeoutExpired:
                raise Gate("child-stop-unconfirmed") from None
            if sys.exc_info()[0] is None:
                raise Gate("child-group-not-joined")


def probe(label, argv, deadline, matches=None, limit=1024):
    rc = None
    try:
        with tempfile.TemporaryFile(dir=SCRATCH) as tmp:
            rc = subprocess_exit(argv, childenv(SCRATCH), deadline, out=tmp, probe_label=label)
            if rc != 0:
                category = "signal" if rc < 0 else "command-error"
                if label == "git-worktree" and rc == 1:
                    category = "drift"
                raise ProbeFailure(label, category, rc)
            if matches is not None:
                tmp.seek(0)
                data = tmp.read(limit + 1)
                if len(data) > limit:
                    raise ProbeFailure(label, "output-limit", rc)
                if not matches(data):
                    raise ProbeFailure(label, "value-mismatch", rc)
    except ProbeFailure:
        raise
    except Gate as exc:
        category = {"deadline-before-launch": "timeout", "interrupted": "interrupted"}.get(str(exc), "value-mismatch")
        raise ProbeFailure(label, category, rc) from None
    except OSError:
        raise ProbeFailure(label, "io-error", rc) from None
    except (ValueError, TypeError, KeyError, IndexError, OverflowError, RuntimeError, AttributeError):
        raise ProbeFailure(label, "invalid-value", rc) from None


def tree_hash(entries):
    # Compute the staged SHA-1 tree without creating tree objects or trusting HEAD^{tree}.
    root = {}
    for entry in entries.rstrip(b"\0").split(b"\0"):
        meta, name = entry.split(b"\t", 1)
        mode, obj, stage = meta.split()
        need(stage == b"0" and mode in (b"100644", b"100755", b"120000", b"160000")
             and re.fullmatch(b"[0-9a-f]{40}", obj), "index-entry")
        cur = root
        parts = name.split(b"/")
        for part in parts[:-1]:
            cur = cur.setdefault(part, {})
        need(parts[-1] not in cur, "duplicate-index-entry")
        cur[parts[-1]] = (mode, bytes.fromhex(obj.decode("ascii")))

    def subtree(d):
        data = bytearray()
        for name in sorted(d, key=lambda n: n + (b"/" if isinstance(d[n], dict) else b"")):
            item = d[name]
            mode, val = (b"40000", subtree(item)) if isinstance(item, dict) else item
            data.extend(mode + b" " + name + b"\0" + val)
        return hashlib.sha1(b"tree " + str(len(data)).encode() + b"\0" + data).digest()

    return subtree(root).hex()


def check_source(deadline):
    git = ["git", "--no-optional-locks", "-c", "core.fsmonitor=false"]
    probe("git-root", [*git, "rev-parse", "--show-toplevel"], deadline,
          lambda raw: Path(os.fsdecode(raw.rstrip(b"\n"))).resolve() == ROOT)
    probe("git-head", [*git, "rev-parse", "--verify", "HEAD"], deadline,
          lambda raw: raw.decode().strip() == M["base"])
    probe("git-index", [*git, "ls-files", "--stage", "-z"], deadline,
          lambda raw: tree_hash(raw) == M["tree"], 32 << 20)
    probe("git-flags", [*git, "ls-files", "-v", "-z"], deadline,
          lambda raw: all(row.startswith(b"H ") for row in raw.split(b"\0") if row), 32 << 20)
    probe("git-worktree", [*git, "diff-files", "--quiet", "--no-ext-diff", "--ignore-submodules=none", "--"], deadline)
    probe("git-untracked", [*git, "ls-files", "--others", "--exclude-standard", "-z"], deadline,
          lambda raw: not raw, 32 << 20)
    for rel, wanted in M["inputs"].items():
        p = ROOT / rel
        need(p.resolve(strict=True) == p and p.is_file() and hashfile(p) == wanted, "input-digest:" + rel)
    need(clock() < deadline, "input-check-timeout")


def validate_bun(deadline):
    b = M["bun"]
    exe = RT / b["relativeToRunnerTemp"]
    try:
        valid = (exe.resolve(strict=True) == exe and exe.is_file() and os.access(exe, os.X_OK)
                 and hashfile(exe) == b["sha256"])
    except (OSError, RuntimeError):
        valid = False
    if not valid:
        raise ProbeFailure("bun-revision", "unverified-executable")
    probe("bun-revision", [str(exe), "--revision"], deadline, lambda raw: raw.strip() == b["revision"].encode())
    return str(exe)


def inputs(work, deadline, row):
    global COREPACK_HOME
    cache = Path(os.environ["RUNNER_TEMP"]) / "cc-corepack"
    seed = Path("v1/pnpm/12.15.0")
    try:
        prepared = (cache.is_absolute() and os.environ.get("COREPACK_HOME") == str(cache)
                    and (cache / seed).is_dir()
                    and (cache / seed).resolve(strict=True) == RT / "cc-corepack" / seed)
    except (OSError, RuntimeError):
        prepared = False
    if not prepared:
        raise ProbeFailure("pnpm-version", "cache-binding")
    COREPACK_HOME = str(cache)
    check_source(deadline)
    probe("node-version", ["node", "--version"], deadline, lambda raw: raw.strip() == b"v24.24.0")
    probe("pnpm-version", ["pnpm", "--version"], deadline, lambda raw: raw.strip() == b"12.15.0")
    validate_bun(deadline)
    need((ROOT / ".oxlintrc.json").is_file() and (ROOT / "node_modules/.bin/oxfmt").is_file(), "dependencies-missing")
    raw = regular(JOURNAL, M["journal"]["bytes"], "journal-size")
    need(len(raw) == M["journal"]["bytes"] and len(raw.splitlines()) == M["journal"]["lines"]
         and digest(raw) == M["journal"]["sha256"], "journal-identity")
    row.update(tree=M["tree"], base=M["base"], node="24.24.0", pnpm="12.15.0",
               frozenLock=M["inputs"]["pnpm-lock.yaml"], bun=M["bun"]["sha256"], journal=digest(raw))


def runphase(name, seconds, shared, action, expected=None):
    t = clock()
    deadline = min(RUN_END, shared, t + seconds)
    row = {"phase": name, "status": "started", "exit": None, "verifierExit": None,
           "startMs": elapsed(START), "cutoffMs": int((deadline - START)*1000),
           "timedOut": False, "lastCompletedStaticCheck": summary.get("lastCompletedStaticCheck")}
    if expected is not None:
        row.update(expected=expected, verified=0)
    phases.append(row)
    save(name + "-start.json", row)
    work = SCRATCH / name
    try:
        need(t < deadline, "deadline-before-phase")
        work.mkdir(mode=0o700)
        action(work, deadline, row)
        need(clock() < deadline, "phase-deadline")
        row["status"] = "passed"
        if name in ("types","lint","format","nomination-types"):
            row["lastCompletedStaticCheck"] = summary["lastCompletedStaticCheck"] = name
    except Gate as exc:
        if isinstance(exc, ProbeFailure):
            row["probe"] = exc.detail
        row.update(status="timed-out" if "timeout" in str(exc) or "deadline" in str(exc) else "failed",
                   reason=str(exc))
        row["timedOut"] = row["status"] == "timed-out"
        raise
    except (OSError, ValueError, TypeError, KeyError, IndexError, OverflowError) as exc:
        # Exception text may contain paths, report strings or payloads.
        row.update(status="failed", reason="invalid-input-or-tool-output:" + type(exc).__name__)
        raise Gate(row["reason"]) from None
    finally:
        row["elapsedMs"] = elapsed(t)
        save(name + "-finish.json", row)
        save("summary.json", summary)


def verify_vitest(group, selected, report, row):
    doc = json.loads(regular(report, 16 << 20, "vitest-report-file"))
    testrows = doc["testResults"]
    need(isinstance(testrows, list) and len(testrows) == len(selected), "vitest-file-count")
    seen, excluded = set(), 0
    for record in testrows:
        name = Path(record["name"])
        need(name.is_absolute() and str(name) == str(name.resolve())
             and name.is_relative_to(ROOT), "vitest-report-path")
        file = name.relative_to(ROOT).as_posix()
        need(file in selected and file not in seen, "vitest-file-set")
        seen.add(file)
        want = M["suites"][file]
        known = set(want["titles"])
        required = M["requiredSingletons"].get(file)
        if required:
            known.add(required)
        tests = record["assertionResults"]
        need(isinstance(tests, list), "vitest-no-assertion-rows")
        picked = []
        for case in tests:
            title, status = case["title"], case["status"]
            need(isinstance(title, str) and title, "vitest-empty-title")
            if group == "discovery" and title == M["locked"] and status in ("pending", "skipped"):
                excluded += 1
            else:
                picked.append((title, status))
        names = [n for n, _ in picked]
        bad = [{"index": i+1, "name": n if n in known else None, "nameSha256": digest(n.encode()),
                "status": s if s in ("failed","skipped","pending","todo","disabled") else "not-passed"}
               for i,(n,s) in enumerate(picked) if s != "passed"]
        item = {"file": file, "expected": want["count"], "reported": len(picked), "failures": bad[:32],
                "reportedPassed": sum(s == "passed" for _, s in picked),
                "titlesHash": digest(json.dumps(sorted(names), ensure_ascii=False, separators=(",",":")).encode())}
        row["files"].append(item)
        need(len(picked) == want["count"], "vitest-count:" + file)
        item["wrongMultiplicity"] = sorted(n for n in known if names.count(n) != 1)
        need(not item["wrongMultiplicity"], "vitest-named-assertions:" + file)
        need(not bad and record["status"] == "passed", "vitest-assertion-status:" + file)
        need(hashfile(ROOT / file) == want["sha256"], "suite-source-drift:" + file)
    total = row["expected"]
    need(seen == set(selected) and excluded <= (1 if group == "discovery" else 0), "vitest-exclusion-or-file-set")
    need(doc.get("success") is True and doc.get("numTotalTests") == total + excluded
         and doc.get("numPassedTests") == total, "vitest-summary")
    row.update(verified=total, excluded=excluded)


def vitest(group):
    def action(work, deadline, row):
        selected = M["groups"][group]
        env = childenv(work)
        env.update(OPENCLAW_VITEST_RUNTIME="node", OPENCLAW_VITEST_FS_MODULE_CACHE_PATH=str(work/"fs-cache"),
                   BUN_RUNTIME_TRANSPILER_CACHE_PATH=str(work/"bun-cache"))
        opts = []
        if group in ("tooling", "discovery"):
            paths = work / "selection.json"
            paths.write_bytes(compact(selected))
            paths.chmod(0o400)
            env["OPENCLAW_VITEST_INCLUDE_FILE"] = str(paths)
            opts += ["--config", "test/vitest/vitest.tooling-isolated.config.ts", "--pool=forks"]
        else:
            need(group == "owners", "invalid-suite-group")
            env["OPENCLAW_TEST_PROJECTS_SERIAL"] = "1"
        opts.append("--isolate")
        if group == "discovery":
            names = M["suites"][selected[0]]["titles"]
            # These four signed literals contain no regex metacharacters.
            need(len(names) == 4 and not any(re.search(r"[.*+?^\x24{}()|\[\]\\]", n) for n in names), "discovery-literal")
            opts += ["--testNamePattern", "^(?:" + "|".join(names) + ")$"]
        workers = ["--maxWorkers=1","--no-file-parallelism"] if group == "discovery" else ["--maxWorkers=2","--fileParallelism"]
        report = work / "vitest.json"
        args = ["node","scripts/run-vitest.mjs","run",*opts,*selected,"--configLoader=runner",*workers,
                "--reporter=json","--outputFile.json=" + str(report)]
        row.update(files=[], selection=selected)
        for p in selected:
            need(hashfile(ROOT/p) == M["suites"][p]["sha256"], "suite-source-drift:" + p)
        row["exit"] = subprocess_exit(args, env, deadline)
        row["verifierExit"] = 1
        need(report.exists(), "vitest-report-missing")
        verify_vitest(group, selected, report, row)
        row["verifierExit"] = 0
        need(row["exit"] == 0, "vitest-runner-exit")
    return action


def journal(work, deadline, row):
    j = M["journal"]
    raw = regular(JOURNAL, j["bytes"], "journal-size")
    need(len(raw) == j["bytes"] and len(raw.splitlines()) == j["lines"] and digest(raw) == j["sha256"], "journal-drift")
    pinned = work / "input.jsonl"
    pinned.write_bytes(raw)
    pinned.chmod(0o400)
    env = childenv(work)
    env["CC_DISCOVERY_JOURNAL"] = str(pinned)
    report = work / "report.tap"
    with report.open("xb") as f:
        row["exit"] = subprocess_exit(["node","--test","--test-reporter=tap",j["file"]], env, deadline, out=f)
    row["verifierExit"] = 1
    lines = regular(report, 16 << 20, "TAP-report-file").decode("utf-8").splitlines()
    expected = j["titles"]
    found = [re.fullmatch(r"(ok|not ok) (\d+) - (.+)", line) for line in lines]
    cases = [dict(index=int(m[2]), name=m[3] if m[3] in expected else "unexpected", passed=m[1]=="ok")
             for m in found if m]
    row["cases"] = cases[:len(expected)+1]
    need(cases == [dict(index=i+1,name=n,passed=True) for i,n in enumerate(expected)], "journal-title-order-or-status")
    for name,n in (("tests",19),("pass",19),("fail",0),("cancelled",0),("skipped",0),("todo",0)):
        need(lines.count(f"# {name} {n}") == 1, "journal-summary:" + name)
    need(len(expected) == 19 and hashfile(pinned) == j["sha256"], "journal-drift")
    row.update(verified=19, verifierExit=0)
    need(row["exit"] == 0, "journal-runner-exit")


def static_details(name, out, err, files):
    # Retain only constant labels, selected paths, line/column and machine codes.
    cap = 1 << 20
    partial = False
    chunks = []
    for f in (out, err):
        f.seek(0)
        raw = f.read(cap + 1)
        partial |= len(raw) > cap
        chunks.append(raw[:cap].decode("utf-8", errors="replace"))
    if partial:
        return {"kind": "diagnostic-limit"}
    stdout, stderr = chunks
    if name == "lint":
        if "[lint] parity failed" in stderr:
            return {"kind": "parity-mismatch"}
        known = {k:p for p in files for k in (p, str(ROOT / p), (ROOT / p).as_uri())}
        positions = []
        try:
            for item in json.loads(stdout)["diagnostics"]:
                file = known.get(item["filename"])
                span = item["labels"][0]["span"]
                line, col = span["line"], span["column"]
                if file and type(line) is int and type(col) is int and 0 < line <= 1000000 and 0 < col <= 1000000:
                    positions.append({"file":file, "line":line, "column":col})
                if len(positions) == 16:
                    break
        except (ValueError, KeyError, IndexError, TypeError):
            pass
        return {"kind":"lint-diagnostics" if positions else "lint-wrapper-exit","locations":positions}
    text = stdout + "\n" + stderr
    if name == "format":
        return {"kind":"format-exit", "mentionedFiles":[p for p in files if p in text]}
    positions = []
    for p in files:
        for match in re.finditer(re.escape(p) + r"\(([0-9]{1,7}),([0-9]{1,7})\):\s*error (TS[0-9]{3,6})\b", text):
            positions.append({"file":p, "line":int(match[1]), "column":int(match[2]), "code":match[3]})
            if len(positions) >= 16:
                return {"kind":"type-diagnostics","locations":positions}
    return {"kind":"type-diagnostics" if positions else "type-wrapper-exit", "locations":positions}


def static(name):
    def action(work, deadline, row):
        files = M["staticFiles"]
        env = childenv(work)
        if name in ("types","nomination-types"):
            args = ["node","scripts/run-tsgo.mjs","--ignoreConfig","--noEmit","--strict","--skipLibCheck",
                    "--target","es2023","--module","nodenext"]
            if name == "nomination-types":
                args += ["--allowImportingTsExtensions","--types","node",M["nomination"]]
            else:
                args += ["--types","node",*files]
        elif name == "lint":
            exe = validate_bun(deadline)
            env["OPENCLAW_BUN_PATH"] = exe
            args = ["node","scripts/run-oxlint.mjs","--tsconfig","config/tsconfig/oxlint.scripts.json",*files,"--format=json"]
        else:
            need(name == "format", "unknown-static-gate")
            args = ["node_modules/.bin/oxfmt","--check",*files]
        row["selection"] = [M["nomination"]] if name == "nomination-types" else files
        # Raw diagnostics never enter retained results or the job log.
        with tempfile.TemporaryFile(dir=work) as stdout, tempfile.TemporaryFile(dir=work) as stderr:
            row["exit"] = subprocess_exit(args, env, deadline, out=stdout, err=stderr)
            if row["exit"] != 0:
                row["detail"] = static_details(name, stdout, stderr, row["selection"])
                raise Gate("static-nonzero:" + name)
        if name == "lint":
            row.update(tool="repository-oxlint-with-ci-parity", linuxBunSha256=M["bun"]["sha256"])
        row["staticGate"] = name
    return action


def main():
    global OUT, SCRATCH, PATH, HOME, RT, JOURNAL, M, RUN_END
    need(sys.flags.isolated and sys.flags.no_site and os.environ.get("CI") == "true", "invocation-requires-CI-and-I-S")
    PATH, HOME = os.environ["PATH"], os.environ["HOME"]
    RT = Path(os.environ["RUNNER_TEMP"]).resolve(strict=True)
    OUT = Path(os.environ["CC_RESULTS"]).resolve(strict=True)
    need(OUT.is_dir() and OUT.is_relative_to(RT) and OUT != RT and not OUT.is_relative_to(ROOT)
         and not any(OUT.iterdir()), "results-must-be-empty-private-directory")
    summary.update(runnerSha256=hashfile(HERE), selectorManifestSha256=MANIFEST_SHA)
    outcome = 1
    try:
        osinfo = platform.freedesktop_os_release()
        need(platform.system()=="Linux" and platform.machine()=="x86_64" and os.geteuid()!=0
             and osinfo.get("ID")=="ubuntu" and osinfo.get("VERSION_ID")=="24.04", "runner-platform")
        need(not HERE.is_relative_to(ROOT) and not HERE.is_relative_to(OUT), "runner-must-be-external")
        JOURNAL = Path(os.environ["CC_DISCOVERY_JOURNAL"]).resolve(strict=True)
        need(not JOURNAL.is_relative_to(OUT) and not JOURNAL.is_relative_to(ROOT), "journal-must-be-external")
        mb = regular(HERE.with_name("selectors.json"), 1<<20, "selector-manifest-size")
        need(digest(mb) == MANIFEST_SHA, "selector-manifest-pin")
        M = json.loads(mb)
        cap = M["boundsSeconds"]
        RUN_END = START + cap["runner"]
        summary.update(candidateTree=M["tree"], base=M["base"], journal=M["journal"]["sha256"],
                       planned=["preflight","tooling","discovery","owners","journal","types","lint","format","nomination-types","postflight"])
        for sig in (signal.SIGTERM, signal.SIGINT):
            signal.signal(sig, cancel)
        with tempfile.TemporaryDirectory(dir=os.environ["TMPDIR"], prefix="cc-validation-") as scratch:
            SCRATCH = Path(scratch).resolve()
            need(not SCRATCH.is_relative_to(ROOT) and not SCRATCH.is_relative_to(OUT), "scratch-location")
            runphase("preflight", cap["preflight"], RUN_END, inputs)
            suite_end=min(RUN_END, clock()+cap["allVitest"])
            for group in ("tooling","discovery","owners"):
                n=sum(M["suites"][p]["count"] for p in M["groups"][group])
                runphase(group, cap[group], suite_end, vitest(group), n)
            runphase("journal", cap["journal"], RUN_END, journal, 19)
            static_end=min(RUN_END,clock()+cap["allStatic"])
            for group in ("types","lint","format","nomination-types"):
                runphase(group,cap[group],static_end,static(group))
            def final_check(work, deadline, row):
                check_source(deadline)
                counts=[r["verified"] for r in phases if r["phase"] in ("tooling","discovery","owners","journal")]
                need(counts == [392,4,85,19], "aggregate-incomplete")
            runphase("postflight",cap["postflight"],RUN_END,final_check)
        need(clock()<RUN_END, "overall-deadline")
        summary.update(result="passed", vitestPassed=481, journalPassed=19, staticPassed=4)
        outcome = 0
    except Gate as exc:
        summary.update(result="failed", reason=str(exc))
        if isinstance(exc, ProbeFailure):
            summary["probe"] = exc.detail
    except (OSError, ValueError, TypeError, KeyError, IndexError, OverflowError) as exc:
        summary.update(result="failed", reason="input-or-environment:" + type(exc).__name__)
    finally:
        summary["elapsedMs"] = elapsed(START)
        done = {r["phase"] for r in phases}
        summary["notRun"] = [n for n in summary.get("planned",[]) if n not in done]
        save("summary.json", summary)
    return outcome


if __name__ == "__main__":
    os.umask(0o077)
    try:
        sys.exit(main())
    except (Gate, OSError, ValueError, KeyError):
        # No result directory is safe to write until initial path validation succeeds.
        sys.exit("invalid validation runner invocation or receipt directory")
