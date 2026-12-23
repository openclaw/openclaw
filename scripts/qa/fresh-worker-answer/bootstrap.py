"""Fixed target-side job entry. Only the authenticated placement owner may dispatch this file."""
from contextlib import contextmanager
import ctypes
import dataclasses
import hashlib
import importlib.util
import json
import os
from pathlib import Path
import re
import secrets
import select
import signal
import socket
import struct
import stat
import subprocess
import sys
import tempfile
import time


def require(ok, why):
    if not ok:
        raise ValueError(why)


def unique(pairs):
    d = {}
    for key, value in pairs:
        require(key not in d, "duplicate key")
        d[key] = value
    return d


def read_scope():
    chunks=bytearray();end=time.monotonic()+10
    while len(chunks)<=65536:
        left=end-time.monotonic()
        require(left>0 and select.select([0],[],[],left)[0],"incomplete dispatch input")
        block=os.read(0,65537-len(chunks))
        if not block:break
        chunks+=block
    raw=bytes(chunks)
    require(0 < len(raw) <= 65536, "job input size")
    doc = json.loads(raw.decode(), object_pairs_hook=unique)
    pkg = Path(__file__).resolve().parent
    tooling = pkg.parents[2]
    require(str(tooling) == doc["toolingRoot"] and len(sys.argv) == 1 and
            sys.flags.isolated and sys.flags.no_site and sys.dont_write_bytecode and __debug__ and
            sys.executable == "/usr/bin/python3", "wrong bootstrap invocation")
    for name in ("bootstrap.py", "target_adapter.py"):
        require(hashlib.sha256((pkg/name).read_bytes()).hexdigest() == doc["toolHashes"][name], "tool drift")
    spec = importlib.util.spec_from_file_location("settled_owner_adapter", pkg/"target_adapter.py")
    module = importlib.util.module_from_spec(spec)
    sys.modules[spec.name] = module
    spec.loader.exec_module(module)
    grant = module.checked_scope(doc, hashlib.sha256(raw).hexdigest())
    require(type(doc["expiresUnixMs"]) is int, "invalid job expiry")
    ttl = doc["expiresUnixMs"]/1000 - time.time()
    require(0 < ttl <= 2400, "job validity window")
    return module, grant, time.monotonic()+ttl


def qa_env(channel, tag, g):
    # The launcher supplies a scrubbed, secretless environment on the verified target.
    keys = ("HOME","XDG_RUNTIME_DIR","HTTPS_PROXY","HTTP_PROXY","ALL_PROXY","NO_PROXY",
            "https_proxy","http_proxy","all_proxy","no_proxy","NODE_EXTRA_CA_CERTS","SSL_CERT_FILE",
            "SSL_CERT_DIR","NODE_USE_ENV_PROXY","CURL_CA_BUNDLE","REQUESTS_CA_BUNDLE")
    env = {k:os.environ[k] for k in keys if k in os.environ}
    env.update(PATH=str(g.pnpm.parent)+":/usr/bin:/bin", LANG="C.UTF-8", LC_ALL="C.UTF-8",
               GIT_OPTIONAL_LOCKS="0", GIT_NO_LAZY_FETCH="1", GIT_TERMINAL_PROMPT="0", CI="1",
               COREPACK_ENABLE_NETWORK="0", OPENCLAW_FWA_ONCE=channel, OPENCLAW_FWA_TIE=tag,
               OPENCLAW_FWA_INVOCATION=g.invocation_id)
    return env


def owned_peer(qa, peer):
    """Membership in our live pnpm child's tree, not a prearranged host process topology."""
    if qa.poll() is not None:
        return False
    todo = [qa.pid]; seen = set()
    while todo and len(seen) < 2048:
        pid = todo.pop()
        if pid in seen:
            continue
        seen.add(pid)
        for entry in Path(f"/proc/{pid}/task").glob("*/children"):
            try:
                for child in map(int, entry.read_text().split()):
                    if child == peer:
                        return qa.poll() is None
                    todo.append(child)
            except (FileNotFoundError, ProcessLookupError):
                pass
    return False


class Job:
    def __init__(self, adapter, grant, expiry, dispatch_fd, last_live):
        self.module, self.grant = adapter, grant
        self.worker = adapter.load_worker()
        self.clock = adapter.JobClock(expiry)
        self.qa = self.qa_fd = self.child = self.child_fd = self.wait = self.frame_fd = None
        self.conn = self.peer_fd = None
        self.frame = bytearray()
        self.peer_done = False
        self.release_reason = None
        self.joined = None
        self.dispatch_fd = dispatch_fd
        self.last_dispatch_live = last_live
        self.last_qa_live = self.last_peer_live = last_live
        self.frame_error = False
        self.wait_saved = False
        self.wait_attempted = False
        self.wait_observation_saved = False
        self.qa_wait_saved = False
        self.qa_wait_attempted = False
        self.io_end = None
        self.in_receipt_io = False
        self.exclusive_family = False
        self.members = {}
        self.member_fds = {}
        self.family_error = None
        self.qa_term_sent = False
        self.family_terminal = None

    def take_family_custody(self):
        require(len(list(Path("/proc/self/task").iterdir()))==1 and
                not Path("/proc/thread-self/children").read_text().split(), "bootstrap requires exclusive child custody")
        require(ctypes.CDLL(None,use_errno=True).prctl(36,1,0,0,0)==0, "cannot adopt orphaned job descendants")
        self.exclusive_family=True

    def sample_family(self):
        """Walk pinned QA lineage and direct adoptions of the dedicated job, never the host process table."""
        if self.qa is None or self.family_terminal is not None:
            return
        end=self.clock.end()
        try:
            with self.worker.until(end):
                todo=[(pid,fd,"qa-descendant") for (pid,_),fd in self.member_fds.items()]
                if self.qa_fd is not None:
                    todo.append((self.qa.pid,self.qa_fd,"qa-descendant"))
                if self.exclusive_family:
                    todo.append((os.getpid(),None,"adopted-job-child"))
                seen=set()
                while todo:
                    parent,pfd,source=todo.pop()
                    if (parent,pfd) in seen or (pfd is not None and self.dead(pfd)):
                        continue
                    seen.add((parent,pfd))
                    for listing in Path(f"/proc/{parent}/task").glob("*/children"):
                        try: children=listing.read_text().split()
                        except (FileNotFoundError,ProcessLookupError):continue
                        for item in children:
                            pid=int(item)
                            if parent==os.getpid() and ((pid==self.qa.pid and self.qa.returncode is None) or
                                                       (pid==self.child and self.wait is None)):
                                continue
                            try:
                                pp,born=self.module.proc_info(pid)
                                if pp!=parent or (pid,born) in self.members:continue
                                fd=os.pidfd_open(pid)
                                try:
                                    if self.module.proc_info(pid)!=(pp,born) or (pfd is not None and self.dead(pfd)):
                                        continue
                                    key=(pid,born)
                                    self.members[key]=dict(pid=pid,startTicks=born,observedParent=pp,source=source,
                                                           wait=None,termAt=None,killAt=None)
                                    self.member_fds[key]=fd; fd=None
                                    todo.append((pid,self.member_fds[key],"qa-descendant" if source=="qa-descendant" else "owned-job-descendant"))
                                finally:
                                    if fd is not None:os.close(fd)
                            except (FileNotFoundError,ProcessLookupError):continue
                for key,fd in self.member_fds.items():
                    row=self.members[key]
                    if self.dead(fd) and row["wait"] is None:
                        try:
                            info=os.waitid(os.P_PIDFD,fd,os.WEXITED|os.WNOHANG)
                        except ChildProcessError:
                            continue  # Another parent owns the wait.
                        if info is not None:
                            row["wait"]={"siCode":info.si_code,"status":info.si_status}
        except (OSError,ValueError) as exc:
            self.family_error=type(exc).__name__
            self.stop("QA family inventory incomplete")

    def family_empty(self):
        if any(not self.dead(fd) for fd in self.member_fds.values()):return False
        if not self.exclusive_family:return True  # No authority over unrelated children in partial fixtures.
        try:
            with self.worker.until(self.clock.end()):
                return not Path("/proc/thread-self/children").read_text().split()
        except (OSError,ValueError) as exc:
            self.family_error=type(exc).__name__
            return False

    def stop_family(self):
        now=time.monotonic()
        for key,fd in self.member_fds.items():
            if time.monotonic()>=self.clock.end():break
            if self.dead(fd):continue
            row=self.members[key]
            try:
                if row["termAt"] is None:
                    signal.pidfd_send_signal(fd,signal.SIGTERM);row["termAt"]=now
                elif row["killAt"] is None and now-row["termAt"]>=3:
                    signal.pidfd_send_signal(fd,signal.SIGKILL);row["killAt"]=now
            except ProcessLookupError:pass
            except OSError as exc:self.family_error=type(exc).__name__

    def stop(self, reason, at=None):
        at = time.monotonic() if at is None else at
        self.clock.cancel(at)
        if self.release_reason is None:
            self.release_reason = reason

    @staticmethod
    def dead(fd):
        if fd is None:
            return False
        poll = select.poll(); poll.register(fd, select.POLLIN)
        return bool(poll.poll(0))

    def observe_liveness(self):
        now = time.monotonic()
        if self.dead(self.dispatch_fd):
            self.stop("dispatch parent lost", self.last_dispatch_live)
        else:
            self.last_dispatch_live = now
        if now >= self.clock.expiry:
            self.stop("job validity expired", self.clock.expiry)
        self.clock.tick()
        if self.qa is not None and not self.peer_done:
            if self.qa.poll() is not None:self.stop("owned QA exited before result delivery",self.last_qa_live)
            else:self.last_qa_live=now
        if self.peer_fd is not None and not self.peer_done:
            if self.dead(self.peer_fd):self.stop("occurrence producer exited",self.last_peer_live)
            else:self.last_peer_live=now

    def poll(self):
        self.sample_family()
        self.observe_liveness()
        if self.child is not None and self.wait is None:
            pid,bits = os.waitpid(self.child, os.WNOHANG)
            if pid:
                self.wait = os.waitstatus_to_exitcode(bits)
                self.wait_observation_saved=self.retain_wait("adapter",pid,self.wait)
        if self.frame_fd is not None:
            try:
                part = os.read(self.frame_fd, 4097)
            except BlockingIOError:
                part = None
            if part == b"":
                os.close(self.frame_fd); self.frame_fd = None
            elif part is not None:
                if len(self.frame)+len(part)>4096:
                    self.frame_error=True
                    self.stop("oversized adapter frame")
                elif not self.frame_error:
                    self.frame.extend(part)
        if self.qa is not None and self.qa.poll() is not None and not self.qa_wait_attempted:
            self.qa_wait_attempted=True
            self.qa_wait_saved=self.retain_wait("qa",self.qa.pid,self.qa.returncode)

    def active(self):
        self.poll()
        require(self.clock.first_stop() is None and time.monotonic()<self.clock.end(), "job stopped")

    def accept_request(self, listener, tag):
        listener.setblocking(False)
        while True:
            self.active()
            if select.select([listener],[],[],.05)[0]:
                self.conn,_ = listener.accept()
                break
        listener.close()  # exactly one occurrence; no request queue or retry
        conn = self.conn
        conn.setblocking(False)
        peer,uid,gid=struct.unpack("3i",conn.getsockopt(socket.SOL_SOCKET,socket.SO_PEERCRED,12))
        self.last_peer_live=time.monotonic()
        self.peer_fd=os.pidfd_open(peer)
        require(uid==gid==1000 and owned_peer(self.qa,peer) and not self.dead(self.peer_fd),
                "not the producer of this QA job")
        data=bytearray()
        until=min(self.clock.end(),time.monotonic()+5)
        while not data.endswith(b"\n"):
            self.active()
            require(time.monotonic()<until and len(data)<8192,"incomplete occurrence")
            if select.select([conn],[],[],.05)[0]:
                chunk=conn.recv(8192-len(data));require(chunk,"producer disconnected");data+=chunk
        req=json.loads(data.decode(),object_pairs_hook=unique)
        g=self.grant
        require(set(req)=={"scenarioId","selector","invocationId","tie","challenge","pid","outputDir","toolingRoot"}
                and req["scenarioId"]==self.module.SCENARIO and req["selector"]==g.selector and req["pid"]==peer
                and req["invocationId"]==g.invocation_id and secrets.compare_digest(req["tie"],tag)
                and req["toolingRoot"]==str(g.tooling_root) and re.fullmatch("[0-9a-f]{32}",req["challenge"]),
                "foreign occurrence request")
        output=Path(req["outputDir"])
        require(str(output.resolve(strict=True))==req["outputDir"] and output.name==self.module.SCENARIO
                and self.module.uuid4(output.parent.name) and output.parent.parent==g.suite/"script/occurrences"
                and list(output.parent.parent.iterdir())==[output.parent] and not any(output.iterdir()),
                "not the single fresh scenario occurrence")
        for p in (g.suite,g.suite/"script",output.parent.parent,output.parent,output):
            st=p.stat()
            require(p.is_dir() and st.st_uid==1000 and st.st_mode & 0o077 == 0,"shared occurrence")
        self.grant=dataclasses.replace(g,output_dir=output)
        return req["challenge"]

    def launch_adapter(self):
        self.active()
        require(self.child is None and self.qa.poll() is None,"duplicate adapter or ended QA")
        r,w=os.pipe2(os.O_NONBLOCK|os.O_CLOEXEC)
        self.frame_fd=r
        pid=os.fork()
        if pid==0:
            try:
                # The bootstrap alone handles provider signals; the child's release
                # checks observe its latched stop/parent loss on the shared clock.
                for sig in (signal.SIGTERM,signal.SIGHUP,signal.SIGINT):
                    signal.signal(sig,signal.SIG_IGN)
                for key in tuple(os.environ):
                    if key.startswith("OPENCLAW_FWA_"):
                        del os.environ[key]
                rc=self.module.adapter_child(self.grant,self.clock,w,self.worker)
            except BaseException:
                rc=2
            os._exit(rc)
        self.child=pid
        os.close(w)
        self.child_fd=os.pidfd_open(pid)

    @contextmanager
    def receipt_io(self):
        # Refresh liveness before entering synchronous I/O. While blocked we
        # cannot poll a pidfd: even loss immediately after its last live sample
        # must not give us more than the existing 45 seconds from that sample.
        self.observe_liveness()
        limits = [self.clock.end(), self.last_dispatch_live + 45]
        if not self.peer_done:
            if self.qa is not None:limits.append(self.last_qa_live + 45)
            if self.peer_fd is not None:limits.append(self.last_peer_live + 45)
        if self.io_end is not None:limits.append(self.io_end)
        self.io_end = min(limits)
        prior_stop=self.release_reason
        self.in_receipt_io = True
        try:
            with self.worker.until(self.io_end):
                yield self.io_end
                self.observe_liveness()
                if prior_stop is None and self.release_reason is not None:
                    raise InterruptedError("job lost during receipt I/O")
                if time.monotonic() >= min(self.io_end, self.clock.end()):
                    raise TimeoutError("receipt I/O exceeded the shared cutoff")
        finally:
            self.in_receipt_io = False

    @contextmanager
    def receipt_fd(self, path, flags, end):
        # Called inside receipt_io: path resolution, open, transfer and normal
        # close are all guarded. No buffered flush or unbounded close on unwind.
        require(path.parent.resolve(strict=True) == path.parent, "aliased receipt directory")
        fd = os.open(path, flags | os.O_NOFOLLOW | os.O_NONBLOCK | os.O_CLOEXEC, 0o600)
        try:
            require(stat.S_ISREG(os.fstat(fd).st_mode), "receipt is not a regular file")
            yield fd
        finally:
            # In particular, do not retry a possibly interrupted close.
            with self.worker.until(min(end, self.clock.end())):
                os.close(fd)

    def write_receipt(self, path, raw, end):
        with self.receipt_fd(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, end) as fd:
            require(os.write(fd, raw) == len(raw), "partial receipt write")

    def read_receipt(self, path, end, limit):
        with self.receipt_fd(path, os.O_RDONLY, end) as fd:
            require(os.fstat(fd).st_size <= limit, "oversized receipt")
            raw = bytearray()
            while len(raw) <= limit:
                chunk = os.read(fd, min(65536, limit + 1 - len(raw)))
                if not chunk:break
                raw.extend(chunk)
            require(len(raw) <= limit, "receipt grew beyond its bound")
            return bytes(raw)

    def retain_wait(self, kind, pid, rc):
        # rc has already been collected by waitpid/Popen.poll. File I/O cannot
        # overwrite it, and no frame/terminal/absence observation is implied.
        try:
            with self.receipt_io() as end:
                row={"invocationId":self.grant.invocation_id,"releaseSha256":self.grant.release_hash,
                     "pid":pid,"code":rc if rc>=0 else None,"signal":-rc if rc<0 else None}
                self.write_receipt(self.grant.output_dir/(kind+"-process-wait.json"),json.dumps(row).encode(),end)
            return True
        except (OSError,ValueError):
            self.stop("unable to retain "+kind+" wait")
            return False

    def save_wait(self):
        if self.wait_attempted or self.child is None or self.wait is None:
            return
        self.wait_attempted = True
        g = self.grant
        wait = {"invocationId":g.invocation_id,"releaseSha256":g.release_hash,"coordinatorPid":self.child,
                "code":self.wait if self.wait >= 0 else None, "signal":-self.wait if self.wait < 0 else None,
                "waitObserved":True}
        with self.receipt_io() as end:
            raw = bytes(self.frame)
            self.write_receipt(g.output_dir/"adapter-frame.bin", raw, end)
            wait.update(frameBytesRetained=len(raw),frameSha256=self.module.digest(raw),
                        frameComplete=self.frame_fd is None and not self.frame_error)
            self.write_receipt(g.output_dir/"adapter-wait.json", json.dumps(wait).encode(), end)
        self.wait_saved = True

    def deliver(self, challenge):
        while self.wait is None or self.frame_fd is not None:
            self.active()
            if select.select([self.conn],[],[],.03)[0]:
                self.stop("producer disconnected or sent duplicate request")
        self.active()
        g=self.grant
        self.save_wait()
        require(self.wait_observation_saved and self.wait_saved and not self.frame_error and self.frame_fd is None,"unconfirmed adapter receipt")
        with self.receipt_io() as end:
            frame=json.loads(self.frame.decode(),object_pairs_hook=unique)
            need={"invocationId":g.invocation_id,"jobId":g.job_id,"targetId":g.target_id,"releaseRef":g.release_ref,
                  "releaseSha256":g.release_hash,"outputDir":str(g.output_dir),"selector":g.selector,
                  "sourcePin":g.source_pin,"coordinatorPid":self.child}
            require(self.wait in (0,1,2) and all(frame.get(k)==v for k,v in need.items()) and
                    re.fullmatch("[a-f0-9]{64}",frame["terminalSha256"]), "unbound adapter return")
            terminal=g.output_dir/g.invocation_id/"coordinator-terminal.json"
            with self.receipt_fd(terminal, os.O_RDONLY, end) as fd:
                digest=hashlib.sha256()
                while chunk := os.read(fd,65536):digest.update(chunk)
            require(digest.hexdigest()==frame["terminalSha256"],"terminal changed")
            joined={**need,"coordinatorWait":self.wait,"terminalSha256":frame["terminalSha256"]}
            response=json.dumps({"challenge":challenge,"joined":joined},separators=(",",":")).encode()+b"\n"
            self.observe_liveness()
            require(self.release_reason is None and self.clock.first_stop() is None, "job stopped before return")
            require(len(response)<=8192 and self.conn.send(response)==len(response),"incomplete producer reply")
        self.joined=joined
        self.peer_done=True
        self.conn.close();self.conn=None

    def finish(self):
        if self.family_terminal is not None:return
        # An unfinished exchange ends as unknown; let the producer publish blocked
        # without holding it at a socket read while we join the adapter.
        if self.conn is not None and not self.peer_done:
            self.conn.close();self.conn=None
        if self.qa is not None:
            while time.monotonic()<self.clock.end()-.65:
                self.poll()
                joined=self.qa.poll() is not None and (self.child is None or self.wait is not None)
                if joined and self.family_empty():break
                if joined:self.stop("QA family still present after direct waits")
                if self.clock.first_stop() is not None:
                    self.stop_family()
                    if not self.qa_term_sent and self.qa_fd is not None and not self.dead(self.qa_fd):
                        try:
                            signal.pidfd_send_signal(self.qa_fd,signal.SIGTERM)
                            self.qa_term_sent=True
                        except ProcessLookupError:pass
                time.sleep(max(0,min(.02,self.clock.end()-.65-time.monotonic())))
            for fd,live in ((self.child_fd,self.child is not None and self.wait is None),
                            (self.qa_fd,self.qa.poll() is None)):
                if live and fd is not None and time.monotonic()<self.clock.end():
                    self.stop("owned child unjoined at cutoff")
                    try:signal.pidfd_send_signal(fd,signal.SIGKILL)
                    except ProcessLookupError:pass
            while time.monotonic()<self.clock.end():
                self.poll()
                if self.qa.poll() is not None and (self.child is None or self.wait is not None) and self.family_empty():break
                self.stop_family()
                time.sleep(min(.01,max(0,self.clock.end()-time.monotonic())))
            self.poll()
            try:self.save_wait()
            except (OSError,ValueError):self.stop("unable to retain adapter wait")
        empty=self.family_empty()
        joined=(self.qa is not None and self.qa.returncode is not None and
                (self.child is None or self.wait is not None))
        survivors=[dict(pid=k[0],startTicks=k[1]) for k,fd in self.member_fds.items() if not self.dead(fd)]
        self.family_terminal={"exclusiveSubreaper":self.exclusive_family,"finalInventoryEmpty":empty,
                              "confirmed":self.exclusive_family and joined and empty and not survivors and
                              self.family_error is None and time.monotonic()<self.clock.end(),
                              "inventoryError":self.family_error,"survivors":survivors,"members":list(self.members.values())}
        for fd in self.member_fds.values():os.close(fd)
        self.member_fds.clear()
        if self.conn is not None:self.conn.close()
        for fd in (self.qa_fd,self.child_fd,self.peer_fd,self.frame_fd):
            if fd is not None:os.close(fd)
        self.qa_fd=self.child_fd=self.peer_fd=self.frame_fd=None
        # dispatch_fd remains observable through the final evidence readback.


def main():
    require(sys.platform=="linux" and sys.executable=="/usr/bin/python3","fixed Linux interpreter required")
    os.umask(0o077)
    started=time.monotonic();parent=os.getppid()
    dispatch_fd=os.pidfd_open(parent)
    require(os.getppid()==parent,"dispatch parent lost during bootstrap")
    job=None;early_stop=None
    def cancellation(_sig,_frame):
        nonlocal early_stop
        if early_stop is None:early_stop=time.monotonic()
        if job is not None:
            job.stop("dispatch cancellation",early_stop)
            if job.in_receipt_io:raise InterruptedError("dispatch cancelled during receipt I/O")
    for sig in (signal.SIGTERM,signal.SIGHUP,signal.SIGINT):signal.signal(sig,cancellation)
    module,g,expiry=read_scope()
    require(early_stop is None and not Job.dead(dispatch_fd),"cancelled before QA dispatch")
    os.chdir(g.tooling_root)
    job=Job(module,g,expiry,dispatch_fd,started)
    job.take_family_custody()
    if early_stop is not None:job.stop("dispatch cancellation",early_stop)
    job.active()
    g.suite.parent.mkdir(mode=0o700,parents=True,exist_ok=True)
    require(g.suite.parent==g.suite.parent.resolve(),"aliased output parent")
    g.suite.mkdir(mode=0o700,exist_ok=False)
    rel=str(g.suite.relative_to(g.tooling_root))
    args=[str(g.pnpm),"openclaw","qa","suite","--provider-mode","mock-openai","--scenario",module.SCENARIO,
          "--output-dir",rel]
    private=None;socket_identity=None
    try:
        private=tempfile.mkdtemp(prefix="oc-fwa-once-",dir="/tmp")
        path=str(Path(private)/"occurrence.sock");tag=secrets.token_hex(32)
        with socket.socket(socket.AF_UNIX,socket.SOCK_STREAM) as listener:
            listener.bind(path);ss=os.lstat(path);socket_identity=(ss.st_dev,ss.st_ino);listener.listen(1)
            job.active()
            job.qa=subprocess.Popen(args,cwd=g.tooling_root,env=qa_env(path,tag,g),
                stdin=subprocess.DEVNULL,stdout=sys.stderr,stderr=sys.stderr,start_new_session=True)
            job.qa_fd=os.pidfd_open(job.qa.pid)
            challenge=job.accept_request(listener,tag)
            job.launch_adapter()
            job.deliver(challenge)
    except BaseException as e:
        job.stop("incomplete bootstrap: "+type(e).__name__)
    finally:
        try:
            if private is not None:
                with job.receipt_io():
                    if socket_identity is not None:
                        ss=os.lstat(path)
                        require(stat.S_ISSOCK(ss.st_mode) and (ss.st_dev,ss.st_ino)==socket_identity,
                                "rendezvous identity changed")
                        os.unlink(path)
                    os.rmdir(private)  # never recursively remove unrecognized contents
        except (OSError,ValueError):job.stop("rendezvous cleanup unconfirmed")
        finally:job.finish()
    try:
        return publish_result(job)
    finally:
        os.close(job.dispatch_fd)


def publish_result(job):
    g=job.grant
    qa_wait=job.qa.returncode if job.qa is not None else None
    ok=(job.peer_done and job.joined and job.wait_observation_saved and job.qa_wait_saved and
        job.release_reason is None and job.clock.first_stop() is None)
    status=(0 if job.wait==0 and qa_wait==0 else 1 if job.wait==1 and qa_wait==1 else 2) if ok else 2
    evidence=None
    closure="unconfirmed"
    failure_type=None
    if ok:
        try:
            with job.receipt_io() as end:
                require(job.release_reason is None and job.clock.first_stop() is None, "job stopped before readback")
                producer=g.output_dir
                receipt=job.read_receipt(producer/"placement-receipt.json",end,8192)
                require(json.loads(receipt)==job.joined,"producer did not accept return")
                raw=job.read_receipt(producer/"qa-evidence.json",end,1024*1024)
                entries=json.loads(raw)["entries"]
                require(len(entries)==1 and entries[0]["test"]["id"]==job.module.SCENARIO and
                        entries[0]["result"]["status"]=={0:"pass",1:"fail",2:"blocked"}[job.wait],
                        "producer evidence contradicts joined result")
                terminal_raw=job.read_receipt(producer/g.invocation_id/"coordinator-terminal.json",end,1024*1024)
                require(job.module.digest(terminal_raw)==job.joined["terminalSha256"], "joined terminal changed before summary")
                terminal=json.loads(terminal_raw,object_pairs_hook=unique)
                binding={"nativeRunId":g.invocation_id,"jobId":g.job_id,"targetId":g.target_id,
                         "releaseRef":g.release_ref,"releaseSha256":g.release_hash,"outputDir":str(producer)}
                require(isinstance(terminal,dict) and all(terminal.get(k)==v for k,v in binding.items()) and
                        type(terminal.get("exitCode")) is int and terminal["exitCode"]==job.wait,
                        "cleanup terminal does not bind this joined occurrence")
                closed=terminal.get("cleanupStatus")=="confirmed" and terminal.get("installClosed") is True
                verdict=terminal.get("oracleResult")
                proof=verdict.get("contradiction") if isinstance(verdict,dict) else None
                missing=(isinstance(proof,dict) and proof.get("type")=="missing-B-terminal" and
                         type(proof.get("rowCount")) is int and proof["rowCount"]==0 and
                         proof.get("invocationId")==g.invocation_id and proof.get("file")==g.selector)
                confirmed_digest=job.module.digest(raw)
            evidence=confirmed_digest
            if closed:
                closure="confirmed"
                if status==1 and missing:failure_type="missing-B-terminal"
            else:
                status=2
        except (OSError,ValueError,KeyError,TypeError,IndexError):
            status=2
    try:
        with job.receipt_io():
            if job.release_reason is not None or job.clock.first_stop() is not None:
                status=2;evidence=None;closure="unconfirmed"
            family=job.family_terminal
            family_digest=None
            if family is not None:
                try:
                    family_raw=json.dumps({"invocationId":g.invocation_id,"releaseSha256":g.release_hash,
                                           **family},separators=(",",":")).encode()
                    family_path=g.output_dir/"bootstrap-qa-family.json"
                    job.write_receipt(family_path,family_raw,job.io_end)
                    family_digest=job.module.digest(family_raw)
                except (OSError,ValueError):
                    family_digest=None
            if family_digest is None or family["confirmed"] is not True:
                status=2;closure="unconfirmed"
            summary={"qaFamilySha256":family_digest,"releaseSha256":g.release_hash,"releaseRef":g.release_ref,"invocationId":g.invocation_id,
                     "jobId":g.job_id,"targetId":g.target_id,"qaPid":job.qa.pid if job.qa else None,
                     "qaWait":qa_wait,"adapterWait":job.wait,"frameSha256":job.module.digest(bytes(job.frame)),
                     "waitSaved":job.wait_saved,"adapterWaitObservedOnDisk":job.wait_observation_saved,
                     "qaWaitObservedOnDisk":job.qa_wait_saved,"joined":job.joined,"producerEvidenceSha256":evidence,
                     "bootstrapEvidence":"confirmed" if evidence is not None else "unconfirmed",
                     "closure":closure,"failureType":failure_type if status==1 else None,
                     "stopReason":job.release_reason,"exitCode":status}
            if time.monotonic() >= min(job.io_end,job.clock.end()):return 2
            payload=json.dumps(summary,separators=(",",":")).encode()+b"\n"
            os.set_blocking(1,False)
            require(len(payload)<=8192 and os.write(1,payload)==len(payload),"incomplete dispatch receipt")
    except (OSError,ValueError):
        return 2  # Do not start an untimed fallback write.
    return status


if __name__=="__main__":
    try:rc=main()
    except BaseException:
        rc=2  # No untimed diagnostic write after an exhausted receipt path.
    sys.exit(rc)
