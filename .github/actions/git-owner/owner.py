import base64
import builtins
import json
import os
import re
import runpy
import shutil
import signal
import subprocess
import sys
import tempfile
import time
from contextlib import nullcontext
from types import TracebackType

linux = os.environ.get("RUNNER_OS", sys.platform) in ("Linux", "linux")
fetch_timeout_seconds = 120 if linux else 90
cleanup_seconds = 10
cancelled = 0
closed = False
git = shutil.which("git")
checkout_environment = {}


def lifetime_fds(environment):
    # Native children and their hooks/helpers share the enclosing PR lifetime.
    if os.name == "nt":
        return ()
    return ((7,) if environment.get("OPENCLAW_PR_LIFETIME_FILE") else ()) + tuple(
        item["fd"] for item in json.loads(environment.get("OPENCLAW_PR_LIFETIME_ANCESTORS", "[]")))


def cancel(signum, _frame):
    global cancelled
    cancelled = signum


for signame in ("SIGINT", "SIGTERM", "SIGHUP", "SIGBREAK"):
    if hasattr(signal, signame):
        signal.signal(getattr(signal, signame), cancel)


def check_cancelled():
    if cancelled:
        raise SystemExit(128 + cancelled)


# The bootstrap inherits only this Job handle and stdio, joins before spawning Git,
# then closes its copy. Even owner death before assignment kills it on that close.
windows_api = '''
import ctypes as c
from ctypes import wintypes as w
import os, subprocess, sys
kernel = c.WinDLL("kernel32", use_last_error=True)
def checked(value, function, arguments):
    if not value:
        raise c.WinError(c.get_last_error())
    return value
def bind(name, result, *arguments):
    function = getattr(kernel, name)
    function.restype, function.argtypes = result, arguments
    function.errcheck = checked
    return function
close_handle = bind("CloseHandle", w.BOOL, w.HANDLE)
'''
if os.name == "nt":
    exec(windows_api)

    class BasicLimits(c.Structure):
        _fields_ = [
            ("PerProcessUserTimeLimit", c.c_int64), ("PerJobUserTimeLimit", c.c_int64),
            ("LimitFlags", w.DWORD), ("MinimumWorkingSetSize", c.c_size_t),
            ("MaximumWorkingSetSize", c.c_size_t), ("ActiveProcessLimit", w.DWORD),
            ("Affinity", c.c_size_t), ("PriorityClass", w.DWORD), ("SchedulingClass", w.DWORD),
        ]

    class IoCounters(c.Structure):
        _fields_ = [(name, c.c_uint64) for name in (
            "ReadOperationCount", "WriteOperationCount", "OtherOperationCount",
            "ReadTransferCount", "WriteTransferCount", "OtherTransferCount",
        )]

    class ExtendedLimits(c.Structure):
        _fields_ = [("BasicLimitInformation", BasicLimits), ("IoInfo", IoCounters)] + [
            (name, c.c_size_t) for name in (
                "ProcessMemoryLimit", "JobMemoryLimit", "PeakProcessMemoryUsed", "PeakJobMemoryUsed",
            )
        ]

    class Accounting(c.Structure):
        _fields_ = [(name, c.c_int64) for name in (
            "TotalUserTime", "TotalKernelTime", "ThisPeriodTotalUserTime", "ThisPeriodTotalKernelTime",
        )] + [(name, w.DWORD) for name in (
            "TotalPageFaultCount", "TotalProcesses", "ActiveProcesses", "TotalTerminatedProcesses",
        )]

    if (c.sizeof(BasicLimits), c.sizeof(ExtendedLimits), c.sizeof(Accounting), Accounting.ActiveProcesses.offset) != (64, 144, 48, 40):
        raise RuntimeError("Unsupported Windows Job structure layout")

    create_job = bind("CreateJobObjectW", w.HANDLE, c.c_void_p, w.LPCWSTR)
    set_job = bind("SetInformationJobObject", w.BOOL, w.HANDLE, c.c_int, c.c_void_p, w.DWORD)
    query_job = bind("QueryInformationJobObject", w.BOOL, w.HANDLE, c.c_int, c.c_void_p, w.DWORD, c.c_void_p)
    terminate_job = bind("TerminateJobObject", w.BOOL, w.HANDLE, w.UINT)
    open_process = bind("OpenProcess", w.HANDLE, w.DWORD, w.BOOL, w.DWORD)
    in_job = bind("IsProcessInJob", w.BOOL, w.HANDLE, w.HANDLE, c.POINTER(w.BOOL))
    wait_process = kernel.WaitForSingleObject
    wait_process.argtypes, wait_process.restype = [w.HANDLE, w.DWORD], w.DWORD

    def job_members(job, deadline):
        # PIDs are discovery hints only. Hold query/synchronize handles and verify
        # job membership before using them; never signal a process found by PID.
        before = Accounting()
        query_job(job, 1, c.byref(before), c.sizeof(before), None)
        capacity = max(16, before.ActiveProcesses + 1)
        while True:
            if time.monotonic() >= deadline or capacity > 65536:
                raise RuntimeError("Job member census did not complete")
            class Members(c.Structure):
                _fields_ = [("assigned", w.DWORD), ("count", w.DWORD),
                            ("pids", c.c_size_t * capacity)]
            members = Members()
            try:
                query_job(job, 3, c.byref(members), c.sizeof(members), None)
                break
            except OSError as error:
                if error.winerror != 234:  # ERROR_MORE_DATA: retry the census, not cleanup.
                    raise
                capacity *= 2
        handles = []
        try:
            for pid in members.pids[:members.count]:
                handle = open_process(0x00100000 | 0x1000, False, pid)
                handles.append(handle)
                member = w.BOOL()
                in_job(handle, job, c.byref(member))
                if not member.value:
                    raise RuntimeError("Job member identity changed during census")
            after = Accounting()
            query_job(job, 1, c.byref(after), c.sizeof(after), None)
            if after.TotalProcesses != before.TotalProcesses:
                raise RuntimeError("Job membership grew during census")
            return handles, after.TotalProcesses
        except BaseException:
            for handle in handles:
                close_handle(handle)
            raise
    bootstrap = windows_api + '''
job = int(sys.argv[1])
assign = bind("AssignProcessToJobObject", w.BOOL, w.HANDLE, w.HANDLE)
current = bind("GetCurrentProcess", w.HANDLE)
assign(job, current())
close_handle(job)
sys.exit(subprocess.call(sys.argv[2:], stdin=subprocess.DEVNULL))
'''


def group_signal(pgid, signum, deadline):
    try:
        os.killpg(pgid, signum)
    except ProcessLookupError:
        return False
    except PermissionError:
        # Darwin can refuse signals while members are exiting but not yet zombies.
        # Keep those members pending until drain proves termination; never accept a live denial.
        states = group_states(pgid, deadline)
        if any(not state.startswith("Z") and not (sys.platform == "darwin" and "E" in state)
               for state in states):
            raise
        return any(not state.startswith("Z") for state in states)
    return True


def group_alive(pgid, deadline):
    return any(not state.startswith("Z") for state in group_states(pgid, deadline))


def group_states(pgid, deadline):
    try:
        os.killpg(pgid, 0)
    except ProcessLookupError:
        return []
    except PermissionError:
        pass  # EPERM can mean zombie-only; the census must still prove extinction.
    # Darwin -g selects a group; procps selects its session (a superset because
    # run_git starts a new session). Pin Darwin's standard, not legacy, -g syntax.
    try:
        result = subprocess.run(
            ["ps", "-o", "pgid=,stat=", "-g", str(pgid)], stdin=subprocess.DEVNULL,
            stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True,
            env={**os.environ, "COMMAND_MODE": "unix2003"},
            pass_fds=lifetime_fds(os.environ),
            timeout=max(0.001, deadline - time.monotonic()),
        )
    except subprocess.TimeoutExpired as error:
        print((error.stderr or b"").decode(errors="replace"), end="", file=sys.stderr)
        raise
    if result.stderr:
        print(result.stderr, end="", file=sys.stderr)
    states = []
    if result.returncode != 1 or result.stdout or result.stderr:
        result.check_returncode()
        # Validate the complete census before ignoring zombies; Darwin ps can
        # report sysctl errors on stderr with exit 0. Neither permits reuse.
        if result.stderr or not re.fullmatch(
            r"(?:[ \t]*[1-9][0-9]*[ \t]+[RSDTtXZxKWPIU?][<+NLlsEVWX]*[ \t]*\n)+", result.stdout
        ):
            raise RuntimeError("Invalid process group census")
        states = [state for group, state in (line.split() for line in result.stdout.splitlines())
                  if int(group) == pgid]
    if states:
        return states
    # Empty selection (exit 1), or a session with only other groups, can race
    # extinction. Require native ESRCH; a bare status 1 or EPERM proves nothing.
    try:
        os.killpg(pgid, 0)
    except ProcessLookupError:
        return []
    raise RuntimeError("Process group census missed a present group")


def drain(child, job):
    deadline = time.monotonic() + cleanup_seconds
    if os.name == "nt":
        # Stop/join even a pre-assignment bootstrap before terminating the Job:
        # an empty Job alone cannot prove that no Git will start afterwards.
        child.kill()
        child.wait(timeout=max(0.001, deadline - time.monotonic()))
        handles = []
        terminated = False
        try:
            handles, total = job_members(job, deadline)
            terminate_job(job, 1)
            terminated = True
            accounting = Accounting()
            while True:
                settled = True
                for handle in handles:
                    status = wait_process(handle, 0)
                    if status == 258:  # WAIT_TIMEOUT: accounting can reach zero first.
                        settled = False
                    elif status != 0:
                        raise c.WinError(c.get_last_error())
                query_job(job, 1, c.byref(accounting), c.sizeof(accounting), None)
                if accounting.TotalProcesses != total:
                    raise RuntimeError("Job membership grew during cleanup")
                if accounting.ActiveProcesses == 0 and settled:
                    return
                if time.monotonic() >= deadline:
                    raise RuntimeError("Job cleanup did not complete")
                time.sleep(0.05)
        finally:
            try:
                if not terminated:
                    terminate_job(job, 1)
            finally:
                for handle in handles:
                    close_handle(handle)
    else:
        # The group remains ours after leader exit. Reserve half the existing
        # cleanup allowance for KILL and extinction verification after TERM.
        try:
            group_signal(child.pid, signal.SIGTERM, deadline)
            kill_at = deadline - cleanup_seconds / 2
            while True:
                child.poll()
                if not group_alive(child.pid, deadline):
                    child.wait(timeout=max(0.001, deadline - time.monotonic()))
                    return
                if time.monotonic() >= kill_at:
                    group_signal(child.pid, signal.SIGKILL, deadline)
                if time.monotonic() >= deadline:
                    raise RuntimeError("Process group cleanup did not complete")
                time.sleep(0.05)
        except Exception:
            group_signal(child.pid, signal.SIGKILL, deadline)
            # KILL queues termination; a leader wait cannot join descendants.
            # Count zombies conservatively here, but never reset the allowance or retry.
            while time.monotonic() < deadline:
                child.poll()
                if not group_signal(child.pid, 0, deadline):
                    break
                time.sleep(0.05)
            child.wait(timeout=max(0.001, deadline - time.monotonic()))
            raise


class FetchTimeout(Exception):
    pass


class GitFailure(Exception):
    def __init__(self, code):
        self.code = code


def git_lock_files(directory):
    git_dir = os.path.join(os.path.realpath(directory), ".git")
    if not os.path.lexists(git_dir):
        return set()
    if not os.path.isdir(git_dir) or os.path.realpath(git_dir) != git_dir:
        raise RuntimeError("Checkout Git directory is not physical")
    def scan_error(error):
        raise error
    locks = set()
    for root, directories, files in os.walk(git_dir, onerror=scan_error):
        directories[:] = [name for name in directories
                          if os.path.realpath(os.path.join(root, name)) == os.path.join(root, name)]
        locks.update(os.path.join(root, name) for name in files if name.endswith(".lock"))
    return locks


def git_auth_environment(remote, token):
    # Git's promisor fetch inherits this process-only config from checkout.
    # Reject redirects: http.<url> matching does not re-scope redirected requests.
    count = int(os.environ.get("GIT_CONFIG_COUNT", "0"))
    if count < 0:
        raise ValueError("Invalid Git environment configuration count")
    header = f"http.{remote}.extraheader"
    authorization = base64.b64encode(f"x-access-token:{token}".encode()).decode()
    settings = [(header, ""), (header, f"AUTHORIZATION: basic {authorization}"),
                (f"http.{remote}.followRedirects", "false")]
    environment = {"GIT_CONFIG_COUNT": str(count + len(settings)), "GIT_TERMINAL_PROMPT": "0"}
    for index, (key, value) in enumerate(settings, count):
        environment[f"GIT_CONFIG_KEY_{index}"] = key
        environment[f"GIT_CONFIG_VALUE_{index}"] = value
    return environment


def run_git(directory, *arguments, timeout=None, stdout=None, stderr=None, env=None,
            reclaim_locks=False):
    global closed
    if closed:
        raise RuntimeError("Git owner is closed")
    check_cancelled()
    if git is None:
        raise RuntimeError("Git unavailable")
    # Process ownership alone does not grant metadata ownership: generic callers
    # may use linked worktrees. Only exclusive checkout fetches reclaim locks.
    previous_locks = git_lock_files(directory) if reclaim_locks else None
    command = [git, "-C", directory, *arguments]
    job = None
    child = None
    timed_out = False
    deadline = time.monotonic() + timeout if timeout is not None else None
    try:
        environment = ({**os.environ, **checkout_environment, **(env or {})}
                       if checkout_environment or env is not None else None)
        options = {"stdin": subprocess.DEVNULL, "stdout": stdout, "stderr": stderr,
                   "env": environment}
        if os.name == "nt":
            job = create_job(None, None)
            limits = ExtendedLimits()
            limits.BasicLimitInformation.LimitFlags = 0x2000  # KILL_ON_JOB_CLOSE; no breakaway.
            set_job(job, 9, c.byref(limits), c.sizeof(limits))
            os.set_handle_inheritable(job, True)
            startup = subprocess.STARTUPINFO()
            startup.lpAttributeList = {"handle_list": [job]}
            options.update(startupinfo=startup, close_fds=True)
            # The selected checkout must not inject Python startup code into its owner.
            command = [sys.executable, "-I", "-S", "-c", bootstrap, str(job), *command]
        else:
            options["start_new_session"] = True
            options["pass_fds"] = lifetime_fds(environment if environment is not None else os.environ)
        # Signal handlers only latch cancellation, so Popen cannot lose ownership
        # between process creation and saving its handle/group for cleanup.
        child = subprocess.Popen(command, **options)
        if job is not None:
            os.set_handle_inheritable(job, False)
        while child.poll() is None and not cancelled:
            if deadline is not None and time.monotonic() >= deadline:
                timed_out = True
                raise FetchTimeout()
            # Wake on Git exit without delaying cancellation/deadline checks beyond 50ms.
            try:
                child.wait(timeout=0.05)
            except subprocess.TimeoutExpired:
                pass
    finally:
        # Failed inspection/cleanup permanently fences this policy process. Only
        # verified extinction permits another command, even after a caught error.
        closed = True
        try:
            if child is not None:
                drain(child, job)
                if previous_locks is not None and (timed_out or cancelled or child.returncode):
                    # Forced termination skips Git's lockfile cleanup. This checkout is exclusive;
                    # reclaim only newly created locks after tree extinction, never existing locks.
                    for lock in sorted(git_lock_files(directory) - previous_locks):
                        os.unlink(lock)
        finally:
            if job is not None:
                close_handle(job)
        closed = False
        # Run even while a timeout is unwinding: cancellation received during
        # draining outranks it, but failed cleanup above still outranks both.
        check_cancelled()
    if child.returncode:
        raise GitFailure(child.returncode if child.returncode > 0 else 128 - child.returncode)


def backoff(seconds):
    retry_at = time.monotonic() + seconds
    while time.monotonic() < retry_at:
        check_cancelled()
        time.sleep(0.05)


def fetch(directory, *refs, prune=False, max_attempts=3, depth=1,
          blobless=False, retry_failures=False, retry_codes=(), retry_receive_error=False):
    for attempt in range(1, max_attempts + 1):
        # A regular file cannot fill a pipe while run_git waits for its child.
        with tempfile.TemporaryFile() if retry_receive_error else nullcontext() as stderr:
            try:
                run_git(directory, "-c", "protocol.version=2", "fetch", "--no-tags",
                        *(["--prune"] if prune else []), "--no-recurse-submodules", f"--depth={depth}",
                        *(["--filter=blob:none"] if blobless else []), "origin", *refs,
                        timeout=fetch_timeout_seconds, reclaim_locks=True, stderr=stderr,
                        env={"LC_ALL": "C"} if stderr is not None else None)
                return
            except (FetchTimeout, GitFailure) as error:
                check_cancelled()
                if attempt == max_attempts:
                    raise
                retryable = isinstance(error, FetchTimeout) or retry_failures or error.code in retry_codes
                if not retryable and stderr is not None and isinstance(error, GitFailure) and error.code == 128:
                    # Status 128 alone also covers permanent errors like missing refs or locks.
                    start = max(0, stderr.seek(0, os.SEEK_END) - 16384)
                    stderr.seek(start)
                    tail = stderr.read(16384)
                    tail = tail if start else b"\n" + tail
                    # Exclude a potentially clipped first line from the paired diagnostic.
                    lines = tail.splitlines()[1:]
                    retryable = b"\nerror: RPC failed; curl 56 " in tail or (
                        b"fatal: early EOF" in lines
                        and b"fatal: fetch-pack: invalid index-pack output" in lines
                    )
                if not retryable:
                    raise
            finally:
                if stderr is not None and not closed:
                    stderr.seek(0)
                    shutil.copyfileobj(stderr, sys.stderr.buffer)
                    sys.stderr.flush()
        print(f"::warning::checkout fetch failed on attempt {attempt}; retrying", flush=True)
        backoff(5)


def git_output(directory, *arguments, timeout=None, env=None):
    with tempfile.TemporaryFile() as output:
        run_git(directory, *arguments, timeout=timeout, env=env, stdout=output)
        output.seek(0)
        return output.read().decode("utf-8", errors="surrogateescape")


def resolve_ref(ref):
    return git_output(workspace, "rev-parse", ref).strip()


def checkout_selected_ref():
    ref = os.environ["CHECKOUT_REF"]
    fallback = os.environ["CHECKOUT_FALLBACK_REF"]
    manual = os.environ["GITHUB_EVENT_NAME"] == "workflow_dispatch"
    requested = ref if kind == "preflight" and re.fullmatch("[0-9a-f]{40}", ref) else None
    # Prefer the event ref for an exact manual SHA, but detect a ref that moved in the queue.
    if requested and manual and ref == fallback and os.environ.get("CHECKOUT_EVENT_REF"):
        ref = os.environ["CHECKOUT_EVENT_REF"]

    def fetch_ref(value):
        fetch(workspace, f"+{value}:refs/remotes/origin/checkout", prune=True,
              depth=1 if kind == "preflight" else 2, retry_codes=(124, 137))

    try:
        fetch_ref(ref)
    except GitFailure as error:
        if error.code in (124, 137) or not manual or os.environ["CHECKOUT_REF"] == fallback:
            raise
        print("::warning::workflow_dispatch target_ref is unavailable; falling back to head SHA", flush=True)
        fetch_ref(fallback)
    if requested:
        resolved = resolve_ref("refs/remotes/origin/checkout")
        if resolved != requested and ref != requested:
            print("::notice::checkout ref moved; fetching requested SHA", flush=True)
            fetch_ref(requested)
            resolved = resolve_ref("refs/remotes/origin/checkout")
        if resolved != requested:
            print("::error::checkout ref did not resolve to the requested SHA", file=sys.stderr)
            raise GitFailure(1)
    if kind == "preflight":
        # Diff-base callers need parent commits/trees, not their blobs.
        try:
            fetch(workspace, resolve_ref("refs/remotes/origin/checkout"), prune=True,
                  depth=2, blobless=True, retry_failures=True)
        except (FetchTimeout, GitFailure):
            raise GitFailure(1)
    # Materialize the full planner input tree with bounded checkout parallelism.
    checkout_options = ("-c", "checkout.workers=2") if kind == "preflight" else ()
    run_git(workspace, *checkout_options, "checkout", "--detach", "refs/remotes/origin/checkout")


def checkout_harness(sha):
    action = ".github/actions/setup-node-env/action.yml"
    node_setup_scripts = ("scripts/lib/pnpm-lockfile-documents.mjs",)
    security_scripts = (".github/zizmor.yml", "scripts/detect-private-keys.mts", "scripts/ci-production-audit.mjs", "scripts/ci-collect-checks.sh", "scripts/stage-openclaw-bun.sh", "scripts/lib/openclaw-bun.json")
    evidence_scripts = ("scripts/ios-screenshot-evidence.mjs", "scripts/lib/ios-test-results.mjs", "scripts/lib/direct-run.mjs", "scripts/ci-static-step.sh", "scripts/ci-collect-checks.sh", "scripts/macos-native-runtime-artifact.mjs", "scripts/lib/process-memory.mts", "packages/normalization-core/src/mountinfo-path.ts")
    platform_scripts = ("scripts/lib/swift-toolchain.sh", "scripts/lib/ci-ios-smoke-plan.mjs", "scripts/ci-xcodebuild.mjs", "scripts/ios-access-restart-proof.mjs", "scripts/swift-build-cache-metadata.mjs", "scripts/lib/swift-build-cache-posix.c")
    upgrade_scripts = ("scripts/lib/release-upgrade-baseline.mjs", "scripts/lib/release-version.mjs", "scripts/lib/canonical-json.mjs", "scripts/lib/upgrade-survivor-policy.mjs", "scripts/lib/upgrade-survivor-scenarios.json")
    # Preflight imports these siblings by file-relative paths.
    preflight_scripts = (
        "scripts/ci-build-manifest.mjs",
        "scripts/ci-resolve-runner-profile.sh",
        "scripts/lib/ci-blacksmith-capacity.mjs",
        "scripts/ci-adaptive-priors.mjs",
        "scripts/lib/actions-artifact-archive.mjs",
        "scripts/lib/plain-gh.mjs",
        "scripts/lib/changed-path-facts.mjs",
        "scripts/lib/ci-test-observation-paths.mts",
        "scripts/lib/ci-test-observations.mjs",
        "scripts/lib/ci-ios-smoke-plan.mjs",
        "scripts/lib/ci-node-test-capacity.mts",
        "scripts/lib/vitest-shard-metadata.mts",
        "scripts/lib/ci-skills-python-plan.mjs",
        "scripts/lib/release-context.mjs",
        "scripts/lib/release-version.mjs",
        "scripts/lib/schema-reader-floor-files.mjs",
    )
    npm_lock_scripts = (
        "scripts/ci-npm-lock-admission.mjs",
        "scripts/generate-npm-package-lock.mjs",
        "scripts/generate-npm-package-lock.mts",
        "scripts/changed-lanes.mts",
        "scripts/lib/merge-head-diff-base.mjs",
        "scripts/lib/npm-lock-package-selection.mjs",
        "scripts/lib/npm-lock-package-selection.d.mts",
        "scripts/lib/record-shared.mjs",
        "scripts/lib/record-shared.d.mts",
    )
    linux_node_scripts = (
        *upgrade_scripts, *npm_lock_scripts, "scripts/ci-additional-checks.sh", "scripts/ci-check-shard.sh",
        "scripts/ci-install-ui-media.sh",
        "scripts/stage-openclaw-bun.sh", "scripts/lib/openclaw-bun.json",
    )
    if kind == "linux-node" and not os.path.isfile(os.path.join(workspace, action)):
        raise GitFailure(1)
    harness = os.path.join(workspace, ".ci-harness")
    # This owner creates the harness, not candidate source. Keep strict source-status
    # checks useful without hiding tracked edits or similarly named nested paths.
    exclude = os.path.join(workspace, git_output(workspace, "rev-parse", "--git-path", "info/exclude").strip())
    os.makedirs(os.path.dirname(exclude), exist_ok=True)
    with open(exclude, "a+b") as output:
        output.seek(0)
        if output.read().splitlines()[-1:] != [b"/.ci-harness/"]:
            output.write(b"\n/.ci-harness/\n")
    os.makedirs(harness, exist_ok=True)
    if sha == os.environ["WORKFLOW_SHA"]:
        # Export the workflow revision from the freshly populated index, replacing
        # retained harness files without updating the index or trusting later edits.
        pathspecs = [".github/actions", *(security_scripts if kind == "security-harness" else node_setup_scripts)]
        if kind in ("platform", "linux-node"):
            pathspecs += evidence_scripts
        elif kind == "preflight":
            pathspecs += preflight_scripts
        if kind == "platform":
            pathspecs += platform_scripts
        if kind == "linux-node":
            pathspecs += linux_node_scripts
        paths = git_output(workspace, "ls-files", "-z", "--", *pathspecs).split("\0")[:-1]
        run_git(workspace, "checkout-index", "--force", f"--prefix={harness}/", "--", *paths)
    else:
        run_git(harness, "init", harness)
        run_git(harness, "remote", "add", "origin", remote)
        sparse_paths = ["/.github/actions/", *(f"/{path}" for path in node_setup_scripts)]
        if kind in ("platform", "linux-node"):
            sparse_paths += [f"/{path}" for path in evidence_scripts]
        if kind == "platform":
            sparse_paths += [f"/{path}" for path in platform_scripts]
        if kind == "linux-node":
            sparse_paths += [f"/{path}" for path in linux_node_scripts]
        # Rooted non-cone patterns keep the kind-owned workflow files exact.
        # Sparse first, then blob-less avoids downloading a second repository snapshot.
        run_git(harness, "sparse-checkout", "set", "--no-cone", *sparse_paths)
        fetch(harness, f"+{os.environ['WORKFLOW_SHA']}:refs/remotes/origin/ci-harness",
              max_attempts=1, blobless=True)
        # Checkout now materializes the sparse blobs over the network, so it carries the
        # fetch deadline instead of running unbounded like a local checkout.
        run_git(harness, "checkout", "--force", "--detach", os.environ["WORKFLOW_SHA"],
                timeout=fetch_timeout_seconds)
    if not os.path.isfile(os.path.join(harness, action)):
        raise GitFailure(1)
    check_cancelled()


def checkout():
    check_cancelled()
    prerequisites = json.loads(os.environ.get("CHECKOUT_GIT_COMMITS_JSON", "null")) if kind == "linux-node" else None
    if prerequisites is None:
        prerequisites = []
    if not isinstance(prerequisites, list) or any(
        not isinstance(commit, str) or not re.fullmatch("[0-9a-f]{40}", commit)
        for commit in prerequisites
    ):
        raise ValueError("Invalid immutable test prerequisite commits")
    if reset:
        os.makedirs(workspace, exist_ok=True)
        # Every earlier Git group has been drained before deleting its workspace.
        subprocess.run(["find", workspace, "-mindepth", "1", "-maxdepth", "1",
                        "-exec", "rm", "-rf", "{}", "+"], check=True, pass_fds=lifetime_fds(os.environ))
    run_git(workspace, "init", workspace)
    if kind in ("linux-node", "android"):
        run_git(workspace, "config", "--global", "--add", "safe.directory", workspace)
    run_git(workspace, "config", "gc.auto", "0")
    run_git(workspace, "remote", "add", "origin", remote)
    if kind in ("preflight", "manual"):
        checkout_selected_ref()
        if kind == "preflight" and resolve_ref("HEAD") == os.environ["WORKFLOW_SHA"]:
            checkout_harness(os.environ["WORKFLOW_SHA"])
        return
    target = "refs/remotes/origin/ci-target" if kind in ("linux-node", "android") else "refs/remotes/origin/checkout"
    sha = "refs/heads/main" if kind == "clawhub" else os.environ["CHECKOUT_SHA"]
    refs = [f"+{sha}:{target}"]
    base = os.environ.get("CHECKOUT_BASE_SHA") if kind == "linux-node" else None
    if base:
        refs.append(f"+{base}:refs/remotes/origin/ci-ratchet-base")
    # Fetch full reader objects with the authenticated checkout, before its
    # credential scope ends and test workers create historical worktrees.
    refs.extend(prerequisites)
    fetch(workspace, *refs, prune=True, max_attempts=1 if reset else 3,
          retry_codes=(124, 137) if kind == "skills" else (), retry_receive_error=kind == "platform")
    run_git(workspace, "checkout", *(["--force"] if reset else []), "--detach",
            sha if kind in ("linux-node", "android") else target)
    if kind == "android":
        if not os.access(os.path.join(workspace, "apps/android/gradlew"), os.X_OK):
            raise GitFailure(1)
        return
    if kind in ("clawhub", "skills"):
        return
    checkout_harness(sha)


def main():
    global kind, workspace, remote, reset
    if len(sys.argv) > 1:
        if sys.argv[1] == "--policy":
            # The caller supplies trusted policy bytes; imports share this exact
            # owner and its terminal lifecycle state, never a second supervisor.
            sys.modules["ci_git_owner"] = sys.modules[__name__]
            try:
                if sys.argv[2] == "-":
                    exec(compile(sys.stdin.read(), "<git-policy>", "exec"), {"__name__": "__main__"})
                else:
                    runpy.run_path(sys.argv[2], run_name="__main__")
            finally:
                if closed:
                    raise RuntimeError("Git owner is closed")
                check_cancelled()
            return
        if sys.argv[1] not in ("--git", "--checkout-git"):
            raise ValueError("Unknown Git owner command")
        run_git(os.getcwd(), *sys.argv[3:], timeout=float(sys.argv[2]) or None,
                reclaim_locks=sys.argv[1] == "--checkout-git")
        return
    if git is None:
        raise RuntimeError("Git unavailable")
    kind = os.environ.get("CHECKOUT_KIND", "linux-node" if linux else "platform")
    if kind == "prepare":
        raise SystemExit(0)
    workspace = os.environ["GITHUB_WORKSPACE"]
    if kind == "security-harness":
        # No candidate code has run: the index still belongs to its trusted checkout.
        if resolve_ref("HEAD") == os.environ["WORKFLOW_SHA"]:
            checkout_harness(os.environ["WORKFLOW_SHA"])
            with open(os.environ["GITHUB_OUTPUT"], "a", encoding="utf-8") as output:
                output.write("reused=true\n")
        return
    remote = f"https://github.com/{os.environ['CHECKOUT_REPO']}.git"
    # The workflow's token is repository-bound; never lend it to a sibling checkout.
    token = os.environ.pop("CHECKOUT_TOKEN", "")
    if token and os.environ["CHECKOUT_REPO"] == os.environ.get("GITHUB_REPOSITORY"):
        checkout_environment.update(git_auth_environment(remote, token))
    del token
    if kind == "clawhub":
        workspace = os.path.join(workspace, "clawhub-source")
    reset = kind in ("linux-node", "android", "clawhub")
    label = "ClawHub checkout" if kind == "clawhub" else "checkout"
    started_at = time.monotonic()
    try:
        for attempt in range(1, 6 if reset else 2):
            try:
                checkout()
                if reset:
                    print(f"{label} attempt {attempt}/5 succeeded", flush=True)
                if kind == "clawhub":
                    print(f"{label} completed in {int(time.monotonic() - started_at)}s", flush=True)
                raise SystemExit(0)
            except (FetchTimeout, GitFailure) as error:
                # Only command failures are retryable. Ownership/inspection errors
                # escape to the fail-closed boundary below, never workspace deletion.
                check_cancelled()
                if not reset:
                    raise SystemExit(124 if isinstance(error, FetchTimeout) else error.code)
                print(f"::warning::{label} attempt {attempt}/5 failed", flush=True)
                backoff(attempt * 5)
        print(f"{label} failed after 5 attempts", file=sys.stderr)
        raise SystemExit(1)
    finally:
        checkout_environment.clear()


def terminal_diagnostic(error, owner_code):
    # Code identity, not a filename supplied by policy, proves source provenance.
    codes = {id(owner_code): owner_code}
    pending = [owner_code]
    while pending:
        for value in pending.pop().co_consts:
            if type(value) is type(owner_code):
                codes[id(value)] = value
                pending.append(value)
    names = {value: value.__name__ for value in vars(builtins).values()
             if isinstance(value, type) and issubclass(value, BaseException)}
    names.update({FetchTimeout: "FetchTimeout", GitFailure: "GitFailure"})
    records, seen, via = [], set(), "terminal"
    while error is not None and id(error) not in seen and len(records) < 4:
        seen.add(id(error))
        record = {"type": names.get(type(error), "unknown"), "via": via}
        for field in ("errno", "winerror"):
            value = getattr(error, field, None)
            if type(value) is int and -(2 ** 31) <= value < 2 ** 32:
                record[field] = value
        frames, trace = [], error.__traceback__
        # Bound traversal as well as output; malformed metadata cannot stall exit.
        for _ in range(256):
            if trace is None:
                break
            if type(trace) is not TracebackType:
                raise TypeError
            frame, code = trace.tb_frame, trace.tb_frame.f_code
            if frame.f_globals is globals() and id(code) in codes and 0 < trace.tb_lineno < 2 ** 31:
                frames.append({"function": code.co_name[:64], "line": trace.tb_lineno})
                frames = frames[-6:]
            trace = trace.tb_next
        record["owner_frames"] = frames
        if trace is not None:
            record["traceback_truncated"] = 1
        records.append(record)
        cause = error.__cause__
        error, via = (cause, "cause") if cause is not None else (error.__context__, "context")
    return records


if __name__ == "__main__":
    exit_code, terminal_error = 0, None
    try:
        main()
    except FetchTimeout:
        exit_code = 124
    except GitFailure as error:
        exit_code = error.code
    except Exception as error:
        exit_code, terminal_error = 125, error
    # Leave the handler before diagnostics or exit can raise: older Python's
    # implicit exception chaining can loop on an already-cyclic context.
    if terminal_error is not None:
        name, diagnostic = "unknown", "unavailable"
        try:
            records = terminal_diagnostic(terminal_error, sys._getframe().f_code)
            diagnostic = json.dumps(records, separators=(",", ":"))
            name = records[0]["type"]
        except BaseException:
            pass  # Diagnostics must never replace the authoritative terminal exit.
        try:
            print(f"::error::Git ownership/setup failed ({name}); refusing reuse or retry", file=sys.stderr)
            print(f"[ci-git-owner] diagnostic={diagnostic}", file=sys.stderr)
        except BaseException:
            pass
    raise SystemExit(exit_code)
