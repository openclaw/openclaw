"""Fixed adapter child of the externally dispatched bootstrap. Not a standalone entry point."""
import ctypes
import hashlib
import fcntl
from importlib.machinery import ModuleSpec
from importlib.util import module_from_spec
import json
import os
from pathlib import Path
import re
import signal
import stat
import struct
import select
import sys
import time
import uuid
from dataclasses import dataclass

SCENARIO = "cloud-worker-settled-owner-answer"
SELECTOR = "src/worker/worker.fresh-owner-settled-answer.test.ts"
PIN = "e033ae5c1b813ddfb172e321def784129d4bc927"
CANDIDATE = "6b3f014fa05d66a883639e16fb3986e4f6c7ea90cfa27783a4cf1e1e8fad4199"
IMAGE = "sha256:d8e19ba36e1441fcd3f8a6d3d84c1eeb713ed5f1f46476918b9c3c1c6e765ead"
REPO_DIGEST = "mcr.microsoft.com/playwright@sha256:47b510dd9230bf0b9bfc9b20102241e577ea7a99334ab4c3ca19f19770e9b8ea"
PNPM_HASH = "8cca52dc2aab0081ac153a3c7ad36224cd72b6d7cfea413746b7b97f6a3d8942"
LOCK = "295f7048f08323653002d5de898f944dd83fd25b167ae6793a3372296aff32f1"
PLAN = "9bf0fb0db3551a5a066fd740f9da76d94992a110a3537c6e916e5294d41baa94"
HELPERS = ("candidate.sha256", "contract.py", "coordinator.py", "image_inventory.py",
           "preparation.py", "selector_mapper.py", "source.sha256", "stream_receipt.py", "supervisor.py")
TOOLS = {"bootstrap.py", "run-scenario.ts", "target_adapter.py", "checker.mjs", "verify.mjs", "plan.json"} | {
    "worker/" + name for name in HELPERS
}


def require(ok, why):
    if not ok:
        raise ValueError(why)


def digest(b):
    return hashlib.sha256(b).hexdigest()


def file_hash(path):
    require(path.resolve(strict=True)==path and path.is_file(),"aliased or absent file")
    with path.open("rb") as f:
        return hashlib.file_digest(f,"sha256").hexdigest()


def uuid4(value):
    u = uuid.UUID(value)
    return u.version == 4 and str(u) == value


def proc_info(pid):
    fields = Path(f"/proc/{pid}/stat").read_text().rsplit(") ", 1)[1].split()
    return int(fields[1]), int(fields[19])


@dataclass(frozen=True)
class Grant:
    invocation_id: str
    job_id: str
    target_id: str
    release_ref: str
    release_hash: str
    candidate_root: Path
    tooling_root: Path
    suite: Path
    output_dir: Path
    raw_index_sha256: str
    helper_hashes: dict
    pnpm: Path
    selector: str = SELECTOR
    source_pin: str = PIN


def checked_scope(doc, raw_hash):
    # Correlation and consistency only. Placement and release must already have
    # been checked outside the guest, before this job was submitted.
    keys={"version","environmentId","jobId","releaseRef","invocationId","scenarioId","selector","sourcePin",
          "toolingRoot","candidateRoot","candidateManifestSha256","rawIndexSha256","lockSha256","planSha256",
          "imageId","repoDigest","pnpm","pnpmSha256","toolHashes","expiresUnixMs"}
    require(set(doc)==keys and type(doc["version"]) is int and doc["version"]==1,"unexpected job input")
    require(os.getresuid()==os.getresgid()==(1000,1000,1000) and sys.platform=="linux","non-root Linux required")
    status=dict(line.split(":",1) for line in Path("/proc/self/status").read_text().splitlines() if ":" in line)
    require(set(os.getgroups())<={1000} and all(int(status[k],16)==0 for k in
            ("CapPrm","CapEff","CapInh","CapAmb")),"privileged receiver")
    for key in ("HOME","XDG_RUNTIME_DIR"):
        v=Path(os.environ[key]);st=v.stat()
        require(v==v.resolve(strict=True) and v.is_dir() and st.st_uid==1000 and not st.st_mode & 0o022,
                "unqualified private rootless runtime")
    for k in ("environmentId","jobId","releaseRef"):
        require(isinstance(doc[k],str) and re.fullmatch(r"[a-zA-Z0-9][a-zA-Z0-9:._/-]{0,199}",doc[k]),
                "missing job correlation")
    rid=doc["invocationId"]
    require(uuid4(rid) and doc["scenarioId"]==SCENARIO and doc["selector"]==SELECTOR and doc["sourcePin"]==PIN
            and doc["imageId"]==IMAGE and doc["repoDigest"]==REPO_DIGEST and doc["pnpmSha256"]==PNPM_HASH
            and doc["planSha256"]==PLAN and doc["lockSha256"]==LOCK and doc["candidateManifestSha256"]==CANDIDATE
            and re.fullmatch(r"[0-9a-f]{64}",doc["rawIndexSha256"]),"wrong workload pins")
    tooling,candidate,pnpm=(Path(doc[k]) for k in ("toolingRoot","candidateRoot","pnpm"))
    require(all(str(p.resolve(strict=True))==doc[k] for p,k in ((tooling,"toolingRoot"),(candidate,"candidateRoot"),(pnpm,"pnpm")))
            and not tooling.is_relative_to(candidate) and not candidate.is_relative_to(tooling)
            and not pnpm.is_relative_to(candidate),"wrong local roots")
    pkg=Path(__file__).resolve().parent
    require(candidate.is_dir() and tooling.is_dir(),"missing private checkouts")
    require(pkg==tooling/"scripts/qa/fresh-worker-answer" and file_hash(pnpm)==PNPM_HASH,"tooling identity")
    hashes=doc["toolHashes"]
    require(isinstance(hashes,dict) and set(hashes)==TOOLS and all(file_hash(pkg/n)==hashes[n] for n in TOOLS)
            and {p.name for p in (pkg/"worker").iterdir()}==set(HELPERS),"helper drift")
    suite=tooling/".artifacts"/"qa-e2e"/("fwa-"+rid)
    return Grant(rid,doc["jobId"],doc["environmentId"],doc["releaseRef"],raw_hash,candidate,tooling,
                 suite,suite,doc["rawIndexSha256"],{n:hashes["worker/"+n] for n in HELPERS},pnpm)


class JobClock:
    """Inside this job only. Monitor slots 0/8 retain their existing semantics.
    Bootstrap alone writes the first cancellation and last-live sample at 16/24.
    """
    def __init__(self, expiry):
        self.expiry=expiry
        def reserve(fd):
            try:return fcntl.fcntl(fd,fcntl.F_DUPFD_CLOEXEC,8)
            finally:os.close(fd)
        self.fd=reserve(os.memfd_create("settled-owner-job",os.MFD_CLOEXEC))
        self.parent_fd=reserve(os.pidfd_open(os.getpid()))
        self._publish(0,0,0,time.monotonic())

    def _publish(self,*values):
        require(os.pwrite(self.fd,struct.pack("=dddd",*values),0)==32,"job clock init")

    def tick(self):
        require(os.pwrite(self.fd,struct.pack("=d",time.monotonic()),24)==8,"job clock update")

    def cancel(self, first):
        # Single bootstrap writer; repeated requests can only tighten.
        old,=struct.unpack("=d",os.pread(self.fd,8,16))
        require(os.pwrite(self.fd,struct.pack("=d",min(old,first) if old else first),16)==8,"stop publication")

    def first_stop(self):
        stop,heartbeat=struct.unpack("=dd",os.pread(self.fd,16,16))
        poll=select.poll();poll.register(self.parent_fd,select.POLLIN)
        bounds=[stop] if stop else []
        if poll.poll(0):bounds.append(heartbeat)  # last time parent was known alive
        if time.monotonic()>=self.expiry:bounds.append(self.expiry)
        return min(bounds) if bounds else None

    def end(self):
        a,b=struct.unpack("=dd",os.pread(self.fd,16,0))
        stop=self.first_stop()
        return min([self.expiry+45]+[x for x in (a,b) if x>0]+([stop+45] if stop is not None else []))


class Target:
    def __init__(self,grant,job_clock):
        self.grant=grant
        self.clock=job_clock
        self.started=[]

    def require_current_release(self,grant):
        require(grant is self.grant and self.clock.first_stop() is None,"bootstrap ended or cancelled")


    def run_joined(self, name, grant, root, rd):
        from worker.image_inventory import inspect_image
        from worker.preparation import prepare_frozen
        self.require_current_release(grant)
        require(root == grant.candidate_root and rd == grant.output_dir/grant.invocation_id and
                self.started in ([], ["prep"]), "unexpected phase or directory")
        if self.started == [] and name == "prep":
            cap, evidence = 900, "prep-terminal.json"
            def operation():
                return prepare_frozen(root,rd,grant.pnpm)
        elif self.started == ["prep"] and name == "image":
            cap, evidence = 240, "image-revisions.json"
            def operation():
                return inspect_image(rd)
        else:
            raise ValueError("phase is not released")
        self.started.append(name)
        # This is a single-threaded, dedicated coordinator. Adopt orphaned descendants
        # so an escaped process group cannot be mistaken for phase closure.
        kids = Path("/proc/thread-self/children")
        require(not kids.read_text().split() and ctypes.CDLL(None,use_errno=True).prctl(36,1,0,0,0) == 0,
                "phase process custody unavailable")
        start = time.monotonic()
        with (rd/(name+".phase-log")).open("xb") as log:
            pid = os.fork()
            if pid == 0:
                try:
                    os.close(3)  # the coordinator-to-producer receipt channel
                    os.setsid()
                    os.chdir(root)
                    os.dup2(log.fileno(),1); os.dup2(log.fileno(),2)
                    self.require_current_release(grant)
                    rc = operation()
                except BaseException as exc:
                    print("phase refused:", type(exc).__name__, file=sys.stderr, flush=True)
                    rc = 2
                os._exit(rc)
            status = None
            adopted_waits = []
            stopped = None
            birth = None
            end = min(start+cap,self.clock.end())
            def reap():
                nonlocal status
                while True:
                    try:
                        child, bits = os.waitpid(-1,os.WNOHANG)
                    except ChildProcessError:
                        return
                    if not child:
                        return
                    if child == pid:
                        status = bits
                    else:
                        adopted_waits.append({"pid":child,"waitStatus":bits})
            next_check = start
            try:
                parent,birth = proc_info(pid)
                require(parent==os.getpid(), "phase process identity lost")
                while time.monotonic() < end-1:
                    reap()
                    if status is not None:
                        if kids.read_text().split():
                            stopped = "phase left children"
                        break
                    if time.monotonic() >= next_check:
                        self.require_current_release(grant)
                        next_check = time.monotonic()+0.25
                    time.sleep(.04)
                if status is None:
                    stopped = "phase deadline"
            except BaseException as exc:
                stopped = type(exc).__name__
            finally:
                # Act only on direct children of this exclusive subreaper. Recheck
                # kernel birth and PPID across pidfd_open; never signal a reused PID.
                while time.monotonic() < min(end,self.clock.end()):
                    reap()
                    live = kids.read_text().split()
                    if not live:
                        break
                    for item in live:
                        child = int(item)
                        try:
                            pp,born = proc_info(child)
                            if pp != os.getpid():
                                continue
                            fd = os.pidfd_open(child)
                            try:
                                if proc_info(child) == (pp,born):
                                    signal.pidfd_send_signal(fd,signal.SIGKILL)
                            finally:
                                os.close(fd)
                        except (FileNotFoundError, ProcessLookupError):
                            pass
                    time.sleep(.01)
                reap()
            finished = time.monotonic()
        rc = os.waitstatus_to_exitcode(status) if status is not None else None
        joined = status is not None and not kids.read_text().split()
        path = rd/evidence
        observed = None
        if path.is_file() and path.resolve() == path:
            observed = digest(path.read_bytes())
        return {"nativeRunId":grant.invocation_id,"targetId":grant.target_id,"jobId":grant.job_id,
                "releaseRef":grant.release_ref,"releaseSha256":grant.release_hash,
                "phase":name,"attempts":1,"runDir":str(rd),"boot":Path("/proc/sys/kernel/random/boot_id").read_text().strip(),
                "nativeExecutionReceipt":{"pid":pid,"startTicks":birth,"waitStatus":status,"adoptedWaits":adopted_waits,"stopReason":stopped},
                "exit":rc,"joined":joined,"stopped":stopped,"startedMonotonic":start,
                "endedMonotonic":finished,"evidenceSha256":observed}


def load_worker():
    """Load the hash-verified worker namespace once, before the adapter fork."""
    spec=ModuleSpec("worker",loader=None,is_package=True)
    spec.submodule_search_locations=[str(Path(__file__).parent/"worker")]
    require("worker" not in sys.modules,"worker package already loaded")
    sys.modules["worker"]=module_from_spec(spec)
    from worker import coordinator
    return coordinator


def adapter_child(grant, clock, return_fd, worker):
    """Called only on the fork branch owned by bootstrap; no dispatch via argv or stdin."""
    if return_fd!=3:
        os.dup2(return_fd,3);os.close(return_fd)
    os.set_inheritable(3,False)
    keep={0,1,2,3,clock.fd,clock.parent_fd}
    for f in os.listdir("/proc/self/fd"):
        if int(f) not in keep:
            try:os.close(int(f))
            except OSError:pass
    owner=Target(grant,clock)
    owner.require_current_release(grant)
    request={"invocationId":grant.invocation_id,"jobId":grant.job_id,"targetId":grant.target_id,
             "releaseRef":grant.release_ref,"releaseSha256":grant.release_hash,"selector":SELECTOR,
             "sourcePin":PIN,"outputDir":str(grant.output_dir),"suiteOutputRoot":str(grant.suite)}
    with (grant.output_dir/"request.json").open("x") as f:json.dump(request,f)
    rc,terminal_hash,cleanup_end=worker.run_released_scenario(grant,owner)
    payload=json.dumps({**request,"coordinatorPid":os.getpid(),"terminalSha256":terminal_hash},
                       separators=(",",":")).encode()+b"\n"
    os.set_blocking(3,False)
    require(clock.first_stop() is None or rc!=0,"cancelled result is not a pass")
    require(time.monotonic()<min(clock.end(),cleanup_end if cleanup_end is not None else float("inf")),
            "no time for return frame")
    require(len(payload)<=4096 and os.write(3,payload)==len(payload),"incomplete return frame")
    return rc


if __name__=="__main__":
    sys.exit(2)
