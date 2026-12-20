"""Private fixture I/O. The frozen compatibility cases substitute the adapter child; no fixture invokes live workload operations."""
from contextlib import ExitStack, contextmanager
import dataclasses
import json
import os
from pathlib import Path
import select
import signal
import socket
import subprocess
import sys
import tempfile
import time
import uuid
from unittest import mock

import bootstrap as b
import target_adapter as a

HERE = Path(__file__).resolve().parent
PKG = HERE.parent
ROOT = PKG.parents[2]
PY = "/usr/bin/python3"
REAL_FORK = os.fork
REAL_PIPE = os.pipe2


def put(p, value):
    p.write_text(json.dumps(value), encoding="utf-8")


def read(p):
    return json.loads(p.read_bytes())


def ready(fd, seconds=5):
    if not select.select([fd], [], [], seconds)[0]:
        raise AssertionError("owned descriptor did not become ready")


class World:
    def __init__(self, check, record):
        self.check, self.record = check, record
        self.stack = ExitStack()
        self.launches = []
        self.adapter_fds = {}
        self.adapter_pin_errors = []
        self.peer_processes = []

    def subworld(self, label):
        rec={"label":label,"causal":{}}
        self.record["causal"].setdefault("subcases",[]).append(rec)
        return World(self.check,rec)

    def __enter__(self):
        st = self.stack
        try:
            artifacts = ROOT / ".artifacts"
            artifacts.mkdir(exist_ok=True)
            self.tmp = Path(st.enter_context(tempfile.TemporaryDirectory(dir=artifacts))).resolve()
            self.candidate = Path(st.enter_context(tempfile.TemporaryDirectory())).resolve()
            self.rid, self.occ = str(uuid.uuid4()), str(uuid.uuid4())
            self.suite = self.tmp / ("fwa-" + self.rid)
            self.output = self.suite / "script" / "occurrences" / self.occ / a.SCENARIO
            self.output.mkdir(parents=True, mode=0o700)
            for p in (self.suite, self.suite/"script", self.output.parent.parent, self.output.parent):
                p.chmod(0o700)
            home, runtime = self.tmp/"home", self.tmp/"runtime"
            home.mkdir(mode=0o700); runtime.mkdir(mode=0o700)
            st.enter_context(mock.patch.dict(os.environ, {"HOME":str(home), "XDG_RUNTIME_DIR":str(runtime)}))
            pnpm = Path(os.environ["FWA_TEST_PNPM"]).resolve(strict=True)
            self.grant = a.Grant(self.rid, "compat-job", "fixture-target", "not-an-execution-release",
                                 "a"*64, self.candidate, ROOT, self.suite, self.output, "b"*64, {}, pnpm)
            # Job normally gets a pristine isolated interpreter before loading its verified namespace.
            st.enter_context(mock.patch.dict(sys.modules))
            for key in list(sys.modules):
                if key=="worker" or key.startswith("worker."):
                    del sys.modules[key]
            dispatch = os.pidfd_open(os.getpid())
            st.callback(os.close, dispatch)
            now = time.monotonic()
            self.job = b.Job(a, self.grant, now+30, dispatch, now)
            st.callback(os.close, self.job.clock.fd)
            st.callback(os.close, self.job.clock.parent_fd)
            self.tag, self.challenge = "f"*64, "a"*32
            self.peer_report = self.tmp/"peer-report.json"
            self.node_report = self.tmp/"node-report.json"
            self.listener = None
            return self
        except BaseException:
            st.close()
            raise

    def _join_adapter(self, pid, closure, cutoff):
        j = self.job
        fd = self.adapter_fds.get(pid)
        if fd is None and pid == j.child:
            fd = j.child_fd
        if fd is None:
            raise RuntimeError(f"fixture adapter {pid} has no bound pidfd; closure unknown")
        entry = {"pid": pid, "wait": None, "reaped": False}
        closure["adapterJoins"].append(entry)
        try:
            exited = os.waitid(os.P_PIDFD, fd, os.WEXITED | os.WNOHANG | os.WNOWAIT)
        except ChildProcessError:
            if not j.dead(fd) or (pid == j.child and j.wait is None):
                raise
            # A nested bootstrap can have collected its own wait. Do not
            # attribute the enclosing Job's exit or another PID to that fork.
            entry.update(reaped=True, source="previously reaped", wait=j.wait if pid == j.child else None)
            return
        if exited is None:
            j.stop("fixture teardown with live adapter")
            try:
                signal.pidfd_send_signal(fd, signal.SIGKILL)
                entry["signalSent"] = "SIGKILL"
            except ProcessLookupError:
                pass
            while not j.dead(fd):
                left = cutoff() - time.monotonic()
                if left <= 0:
                    break
                select.select([fd], [], [], min(.05, left))
        # waitid above established that this is still our unreaped child;
        # no other thread waits for it. A signal or a ready fd isn't a wait.
        who, bits = os.waitpid(pid, os.WNOHANG)
        if who != pid:
            raise TimeoutError(f"fixture adapter {pid} wait unconfirmed at cutoff")
        rc = os.waitstatus_to_exitcode(bits)
        entry.update(reaped=True, wait=rc, source="teardown waitpid")
        if pid == j.child:
            j.wait = rc
            j.wait_observation_saved = j.retain_wait("adapter", pid, rc)

    def __exit__(self, typ, value, tb):
        j = self.job
        errors = []
        closure = self.record["causal"]["fixtureClosure"] = {
            "adapterLaunches": self.launches, "adapterJoins": [], "noRemainingWaitableChildrenForOwnedPids": False,
        }

        def step(phase, action):
            try:
                action()
            except BaseException as exc:
                errors.append((phase, exc))

        def cutoff():
            end = j.clock.end()
            closure["adapterCutoff"] = min(end, closure.get("adapterCutoff", end))
            return closure["adapterCutoff"]

        def release_qa():
            if j.conn is not None:
                j.conn.close(); j.conn = None
            if j.qa is not None and j.qa.stdin is not None and not j.qa.stdin.closed:
                j.qa.stdin.close()
            if j.qa_fd is not None:
                left = j.clock.expiry - time.monotonic()
                if self.launches and j.wait is None:
                    left = min(left, cutoff() - time.monotonic() - .65)
                ready(j.qa_fd, max(0, min(12, left)))

        def join_process(p):
            if p.poll() is not None:
                return
            fd = os.pidfd_open(p.pid)
            try:
                if os.waitid(os.P_PIDFD, fd, os.WEXITED | os.WNOHANG | os.WNOWAIT) is None:
                    try:
                        signal.pidfd_send_signal(fd, signal.SIGKILL)
                    except ProcessLookupError:
                        pass
                p.wait(timeout=max(0, j.clock.expiry - time.monotonic()))
            finally:
                os.close(fd)

        processes = ([j.qa] if j.qa is not None else []) + self.peer_processes

        def verify_waits():
            self.check.assertTrue(j.child is None or j.wait is not None, "unjoined Job adapter")
            self.check.assertCountEqual([x["pid"] for x in closure["adapterJoins"] if x["reaped"]], self.launches)
            for p in processes:
                self.check.assertIsNotNone(p.returncode, "unjoined fixture QA/peer")
            for pid in [*self.launches, *(p.pid for p in processes)]:
                with self.check.assertRaises(ChildProcessError):
                    os.waitid(os.P_PID, pid, os.WEXITED | os.WNOHANG | os.WNOWAIT)
            closure["noRemainingWaitableChildrenForOwnedPids"] = True

        try:
            step("QA readiness", release_qa)
        finally:
            errors.extend(self.adapter_pin_errors)
            for pid in self.launches:
                step("adapter join", lambda: self._join_adapter(pid, closure, cutoff))
            if errors and j.qa is not None:
                step("QA stop/join", lambda: join_process(j.qa))
            step("job finish", j.finish)
            for peer in self.peer_processes:
                step("peer wait", lambda: peer.wait(timeout=max(0, min(3, j.clock.expiry - time.monotonic()))))
            for p in processes:
                step("QA/peer join", lambda: join_process(p))
            step("verify waits", verify_waits)
            step("fixture resources", self.stack.close)
        closure.update(ownedQaPid=j.qa.pid if j.qa else None, qaWait=j.qa.returncode if j.qa else None,
                       adapterPid=j.child, adapterWait=j.wait,
                       otherPeerWaits=[p.returncode for p in self.peer_processes])
        failures = ([("case body", value)] if value is not None else []) + errors
        details = [{"phase": phase, "type": type(exc).__name__, "message": str(exc)}
                   for phase, exc in failures]
        closure.update(primaryFailure=details[0] if details else None, secondaryCleanupErrors=details[1:])
        if failures:
            primary = failures[0][1]
            for item in details[1:]:
                primary.add_note(f"fixture cleanup: {item['phase']}: {item['type']}: {item['message']}")
            if value is None:
                raise primary
        return False

    def scope(self):
        return dict(version=1, environmentId="fixture-target", jobId="compat-job", releaseRef="not-a-grant",
                    invocationId=self.rid, scenarioId=a.SCENARIO, selector=a.SELECTOR, sourcePin=a.PIN,
                    toolingRoot=str(ROOT), candidateRoot=str(self.candidate), candidateManifestSha256=a.CANDIDATE,
                    rawIndexSha256="b"*64, lockSha256=a.LOCK, planSha256=a.PLAN, imageId=a.IMAGE,
                    repoDigest=a.REPO_DIGEST, pnpm=str(self.grant.pnpm), pnpmSha256=a.PNPM_HASH,
                    toolHashes={n:a.file_hash(PKG/n) for n in a.TOOLS}, expiresUnixMs=int(time.time()*1000)+30000)

    def idle_qa(self, code=0):
        p = subprocess.Popen([PY,"-ISB","-c",f"import sys; sys.stdin.buffer.read();sys.exit({code})"],
                             stdin=subprocess.PIPE)
        self.job.qa = p
        self.job.qa_fd = os.pidfd_open(p.pid)
        return p

    def channel(self):
        self.job.conn, receiver = socket.socketpair()
        self.job.conn.setblocking(False)
        self.stack.callback(receiver.close)
        return receiver

    def request(self, *, owned=True, **changes):
        directory = self.stack.enter_context(tempfile.TemporaryDirectory(prefix="oc-fwa-once-", dir="/tmp"))
        path = str(Path(directory)/"occurrence.sock")
        server = self.stack.enter_context(socket.socket(socket.AF_UNIX, socket.SOCK_STREAM))
        server.bind(path); server.listen(1)
        self.listener = server
        req = dict(scenarioId=a.SCENARIO, selector=a.SELECTOR, invocationId=self.rid, toolingRoot=str(ROOT),
                   outputDir=str(self.output), tie=self.tag, challenge=self.challenge)
        req.update(changes)
        cmd = [PY,"-ISB",str(HERE/"occurrence_peer.py"),"parent" if owned else "peer",path,
               json.dumps(req),str(self.peer_report)]
        if owned:
            self.job.qa = subprocess.Popen(cmd)
            self.job.qa_fd = os.pidfd_open(self.job.qa.pid)
        else:
            self.idle_qa()
            self.peer_processes.append(subprocess.Popen(cmd))
        return self.job.accept_request(server, self.tag)

    def take_family_custody(self):
        import ctypes
        prior=ctypes.c_int()
        libc=ctypes.CDLL(None,use_errno=True)
        self.check.assertEqual(libc.prctl(37,ctypes.byref(prior),0,0,0),0)
        self.job.take_family_custody()
        self.stack.callback(libc.prctl,36,prior.value,0,0,0)

    def native_request(self):
        self.take_family_custody()
        directory = self.stack.enter_context(tempfile.TemporaryDirectory(prefix="oc-fwa-once-", dir="/tmp"))
        path = str(Path(directory)/"occurrence.sock")
        server = self.stack.enter_context(socket.socket(socket.AF_UNIX, socket.SOCK_STREAM))
        server.bind(path); server.listen(1)
        env = b.qa_env(path, self.tag, self.grant) | {"OPENCLAW_QA_REF": a.PIN}
        cmd = [PY,"-ISB",str(HERE/"occurrence_peer.py"),"node-parent",str(ROOT),str(self.output),str(self.node_report)]
        self.job.qa = subprocess.Popen(cmd,env=env)
        self.job.qa_fd = os.pidfd_open(self.job.qa.pid)
        return self.job.accept_request(server,self.tag)

    @contextmanager
    def adapter_boundary(self, code=0, frame="valid", *, terminal_fields=None):
        # Substitute the OS process-creation boundary, not Job.launch_adapter/Job.poll/Job.deliver.
        # The real kernel PID exits with code; no test child can enter target_adapter.adapter_child.
        channel = []
        def pipe(flags):
            r,w = REAL_PIPE(flags); channel.append(w); return r,w
        def fork():
            if not channel:
                raise AssertionError("unexpected fork outside adapter launch")
            pid = REAL_FORK()
            if pid == 0:
                try:
                    j = self.job; g = j.grant
                    terminal = g.output_dir/g.invocation_id/"coordinator-terminal.json"
                    terminal.parent.mkdir()
                    put(g.output_dir/"request.json", {"invocationId":g.invocation_id})
                    streams = {}
                    for stream_name in ("stdout","stderr"):
                        sample = ("synthetic fixture " + stream_name + "\n").encode()
                        (terminal.parent/("test."+stream_name+".log")).write_bytes(sample)
                        streams[stream_name] = dict(bytesObserved=len(sample),bytesRetained=len(sample),
                            sha256Observed=a.digest(sample),sha256Retained=a.digest(sample),sensitiveLinesMasked=0)
                    stream_file = terminal.parent/"test-streams.json"
                    put(stream_file, streams)
                    put(terminal, dict(nativeRunId=g.invocation_id, targetId=g.target_id, jobId=g.job_id,
                        releaseRef=g.release_ref, releaseSha256=g.release_hash, outputDir=str(g.output_dir),
                        receiptHashes={"test-streams.json":a.file_hash(stream_file)}, exitCode=code, **(terminal_fields or {})))
                    result = dict(invocationId=g.invocation_id,jobId=g.job_id,targetId=g.target_id,
                        releaseRef=g.release_ref,releaseSha256=g.release_hash,outputDir=str(g.output_dir),
                        selector=a.SELECTOR,sourcePin=a.PIN,coordinatorPid=os.getpid(),terminalSha256=a.file_hash(terminal))
                    if frame=="digest":result["terminalSha256"]="0"*64
                    if frame=="pid":result["coordinatorPid"]+=1
                    if frame=="job":result["jobId"]="foreign-job"
                    if frame=="release":result["releaseSha256"]="0"*64
                    if frame=="occurrence":result["outputDir"]=str(g.suite)
                    if frame=="exit":
                        body=read(terminal);body["exitCode"]=2 if code==1 else 1;put(terminal,body)
                        result["terminalSha256"]=a.file_hash(terminal)
                    if frame!="missing":os.write(channel[-1],json.dumps(result).encode()+b"\n")
                    os._exit(code)
                except BaseException:
                    os._exit(98)
            self.launches.append(pid)
            try:
                fd = os.pidfd_open(pid)
            except OSError as exc:
                # The caller must still receive the fork result and bind its
                # own Job pidfd. Retain failure even if that fallback joins.
                self.adapter_pin_errors.append((f"pin adapter {pid}", exc))
            else:
                self.adapter_fds[pid] = fd
                self.stack.callback(os.close, fd)
            return pid
        with mock.patch.object(os,"pipe2",pipe), mock.patch.object(os,"fork",fork):
            yield

    def launch(self, code=0, frame="valid", *, terminal_fields=None):
        with self.adapter_boundary(code,frame,terminal_fields=terminal_fields):
            self.job.launch_adapter()
        ready(self.job.child_fd)
        # Do not waitpid here: Job.poll must obtain and persist the actual wait.

    def drain(self):
        end=time.monotonic()+2
        while self.job.wait is None or self.job.frame_fd is not None:
            self.check.assertLess(time.monotonic(),end)
            self.job.poll()
        self.check.assertTrue(self.job.wait_observation_saved)

    def timed(self, until, first, supervisor=None, budget=.55):
        # Translate the fixture's monotonic epoch, not its cutoff or grace period.
        origin=time.monotonic()+budget-until
        clock=self.job.worker.CleanupClock(origin+1000,self.job.clock)
        self.stack.callback(os.close,clock.fd)
        if first is not None:clock.limit(origin+first+45)
        if supervisor is not None:
            clock.slot=1;clock.limit(origin+supervisor)
        self.check.assertAlmostEqual(self.job.clock.end()-origin,until,places=4)
        return origin

    def finish_publish(self):
        if self.job.qa.stdin is not None and not self.job.qa.stdin.closed:self.job.qa.stdin.close()
        ready(self.job.qa_fd)
        self.job.finish()
        return self.publish()

    def publish(self):
        read_fd, write_fd=os.pipe()
        try:
            # Redirect only the final bootstrap output FD. Receipt files use the real filesystem.
            old_write,old_blocking=os.write,os.set_blocking
            def write(fd,data):return old_write(write_fd if fd==1 else fd,data)
            def blocking(fd,flag):return old_blocking(write_fd if fd==1 else fd,flag)
            with mock.patch.object(os,"write",write),mock.patch.object(os,"set_blocking",blocking):
                rc=b.publish_result(self.job)
            os.close(write_fd);write_fd=None
            raw=os.read(read_fd,8193)
            return rc,json.loads(raw) if raw else None
        finally:
            if write_fd is not None:os.close(write_fd)
            os.close(read_fd)
