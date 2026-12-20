"""Target-side library. No CLI and no ambient release or placement resolver."""
import contextlib
import hashlib
import json
import math
import os
import re
import shutil
import signal
import subprocess
import struct
import sys
import time
import uuid
from pathlib import Path

from .contract import ARGV, F, FIXTURE, IMAGE, LOCK, PIN, PLAN, REPO_DIGEST, TITLE, data, fresh, need, sha
from .selector_mapper import selector_observation

HERE = Path(__file__).resolve().parent
mono = time.monotonic
CANDIDATE_MANIFEST = "6b3f014fa05d66a883639e16fb3986e4f6c7ea90cfa27783a4cf1e1e8fad4199"


def boot():
    return Path("/proc/sys/kernel/random/boot_id").read_text().strip()


def git(root, *args, deadline=None):
    remaining = 5 if deadline is None else min(5, deadline - mono())
    need(remaining > 0, "no time for source observation")
    env={"PATH":"/usr/bin:/bin","GIT_CONFIG_NOSYSTEM":"1","GIT_CONFIG_GLOBAL":"/dev/null",
         "GIT_NO_LAZY_FETCH":"1","GIT_OPTIONAL_LOCKS":"0","GIT_TERMINAL_PROMPT":"0"}
    if deadline is None:
        return subprocess.check_output(["git",*args],cwd=root,timeout=remaining,text=True,
                                       stderr=subprocess.DEVNULL,env=env).strip()
    rc,output=bounded_command(["git",*args],min(deadline,mono()+5),cwd=root,env=env,stdout=subprocess.PIPE)
    need(rc==0,"cleanup git observation failed")
    return output.decode().strip()


def custody(root, released_index, *, end=None):
    def observe(*args):
        return git(root,*args,deadline=end)
    index = Path(observe("rev-parse", "--path-format=absolute", "--git-path", "index"))
    need(root == root.resolve() and Path(observe("rev-parse", "--show-toplevel")) == root
         and observe("rev-parse", "HEAD") == PIN and sha(index) == released_index, "unreleased candidate")
    pins = HERE / "candidate.sha256"
    need(sha(pins) == CANDIDATE_MANIFEST, "candidate manifest drift")
    expected = {n:h for h,n in (line.split("  ", 1) for line in pins.read_text().splitlines())}
    modified = {"docs/help/testing/qa-runners.md","extensions/qa-lab/src/scenario-catalog.test.ts",
                "scripts/run-vitest.mts","test/vitest/vitest.pattern-file.ts","test/vitest/vitest.pattern-file.test.ts"}
    staged = set(observe("diff", "--cached", "--no-renames", "--name-status").splitlines())
    need(len(expected) == 15 and staged == {("M" if n in modified else "A")+"\t"+n for n in expected}
         and not observe("diff", "--name-only") and not observe("ls-files", "--others", "--exclude-standard"),
         "unreviewed staged, unstaged or untracked file")
    for n,h in expected.items():
        need(sha(root/n) == h and observe("rev-parse", ":"+n) == observe("hash-object", n), "stage drift: "+n)
    for line in (HERE/"source.sha256").read_text().splitlines():
        h,n=line.split("  ",1)
        need(sha(root/n)==h,"pinned source drift: "+n)
    need(sha(root/F)==FIXTURE and sha(root/"pnpm-lock.yaml")==LOCK and sha(index)==released_index,"candidate drift")
    return {"status":observe("status","-sb"),"fixture":F,"rawIndexAfter":released_index,"head":PIN}

def dirs(root):
    # HEAD workspace roots, not values of prior 'existing' fields.
    projects=[Path("."),Path("ui"),Path("tools/solid-lint")]
    for group in ("extensions","packages","examples"):
        projects += [p.parent.relative_to(root) for p in sorted((root/group).glob("*/package.json"))]
    return sorted(set(str(p/"node_modules") for p in projects)|{".artifacts","dist"})

def identity(root,p):
    need(p.resolve()==p and p.is_dir(),"unsafe directory: "+str(p))
    st=p.lstat()
    need(st.st_uid==os.getuid() and st.st_dev==root.stat().st_dev,"directory owner/device")
    return [st.st_dev,st.st_ino,st.st_uid]

def checked_preparation(root, rd, rid, grant, phase_owner):
    phase_end=data(rd/"init.json")["monotonic"]
    for name, cap, evidence in (
        ("prep", 900, "prep-terminal.json"),
        ("image", 240, "image-revisions.json"),
    ):
        # The release owner starts a separate bounded process with cwd=root, joins
        # its family, and returns its actual terminal receipt, not a success flag.
        phase_owner.require_current_release(grant)
        att=phase_owner.run_joined(name,grant,root,rd)
        fresh(rd/(name+"-owner.json"),att)
        need(att["nativeRunId"]==rid and att["targetId"]==data(rd/"release.json")["targetId"]
             and att["releaseRef"]==data(rd/"release.json")["releaseRef"] and att["phase"]==name and att["attempts"]==1
             and att["runDir"]==str(rd) and att["boot"]==boot() and att["nativeExecutionReceipt"]
             and att["jobId"]==grant.job_id and att["releaseSha256"]==grant.release_hash and att["stopped"] is None
             and type(att["exit"]) is int and att["exit"]==0 and att["joined"] is True
             and phase_end<=att["startedMonotonic"]<=att["endedMonotonic"]<=mono()
             and att["endedMonotonic"]-att["startedMonotonic"]<=cap and att["evidenceSha256"]==sha(rd/evidence),
             name+" was not qualified by its execution owner")
        phase_end=att["endedMonotonic"]
    ps=data(rd/"prep-terminal.json");ad=data(rd/"admission.json");im=data(rd/"image-revisions.json")
    need(ps["terminalExit"]==0 and not ps["deadlineReached"] and ps["elapsedSeconds"]<=900 and ps["processGroupAbsent"] is True and ps["remainingChildren"]==[],"prep closure")
    need(ad["head"]==PIN and ad["commandNotYetRun"]==ARGV and ad["rootless"] and ad["sameDevice"] and
         ad["pnpm"]["version"]=="12.15.0" and ad["node"]=="v26.12.1" and ad["imageId"]==IMAGE,"fresh admission")
    need((rd/"private/bin/pnpm").is_symlink() and sha((rd/"private/bin/pnpm").resolve())==ad["pnpm"]["sha256"]=="8cca52dc2aab0081ac153a3c7ad36224cd72b6d7cfea413746b7b97f6a3d8942","private pinned toolchain")
    for pkg in ["playwright","playwright-core"]:
        dep=(root/"node_modules"/pkg).resolve(strict=True)
        need(dep.is_relative_to(root/"node_modules/.pnpm") and data(dep/"package.json")["version"]=="1.64.1","checkout-local "+pkg)
    bs=data(dep/"browsers.json")["browsers"]
    need(sorted((b["name"],b["revision"]) for b in bs if b["name"] in ("chromium","chromium-headless-shell"))==[("chromium","1248"),("chromium-headless-shell","1248")],"installed revisions")
    need(im["imageId"]==IMAGE and im["readOnlyArchiveExit"]==0 and im["expectedRevision"]=="1248" and im["exactRevisionMatch"] is True,"image contents")
    inv=data(rd/"invocation.json")
    need(inv["expectedPlanHash"]==PLAN and inv["nativeRunId"]==rid and inv["argv"]==ARGV,"invocation drift")
    for n in ("stdout","stderr"):
        rs=data(rd/"prep-streams.json")[n];p=rd/("prep."+n+".log")
        need(rs["bytesObserved"]==ps["bytesByStream"][n] and rs["bytesRetained"]==p.stat().st_size and
             rs["sha256Retained"]==sha(p),"prep raw stream "+n)
    st=data(rd/"before-state.json");need(st["locations"]==dirs(root) and st["existing"]==[],"workspace inventory changed")
    owned={n:identity(root,root/n) for n in st["locations"] if os.path.lexists(root/n)}
    need("node_modules" in owned and identity(root,rd/"private")==data(rd/"init.json")["privateIdentity"],"missing prepared dependencies")
    # Prove deletion eligibility BEFORE timing-sensitive cleanup; index rechecked there.
    need(not git(root,"ls-files","--",*owned) and set(git(root,"check-ignore","--",*owned).splitlines())==set(owned),"tracked/nonignored install")
    fresh(rd/"owned-install.json",owned)
    return owned

class CleanupClock:
    """Two single-writer monotonic ceilings in an anonymous, close-on-exec file.
    The forked supervisor is slot 1; the coordinator is slot 0. No receipt I/O
    or acknowledgement is needed to communicate the first stop before TERM.
    """
    def __init__(self, start, parent):
        self.parent = parent
        self.start = start
        self.work_end = start + 900
        self.end = self.work_end + 45
        self.slot = 0
        self.fd = os.dup(parent.fd)  # bootstrap reads these same two ceiling slots
        try:need(os.pwrite(self.fd, struct.pack("=dd", self.end, self.end), 0) == 16, "clock init")
        except BaseException:
            os.close(self.fd)
            raise

    def limit(self, ceiling=None):
        peer, = struct.unpack("=d", os.pread(self.fd, 8, 8*(1-self.slot)))
        need(math.isfinite(peer) and self.start <= peer <= self.work_end+45, "invalid peer clock")
        parent_stop = self.parent.first_stop()
        if parent_stop is not None:
            self.end = min(self.end, parent_stop+45)
        if ceiling is not None:
            self.end = min(self.end, ceiling, peer)
            need(os.pwrite(self.fd, struct.pack("=d", self.end), 8*self.slot) == 8, "clock publication")
        else:
            self.end = min(self.end, peer)
        return self.end


def run_once(root, rd, record, grant, owner):
    t0 = mono()
    record.update(workEndMonotonic=t0+900, hardEnd=t0+945, firstStopMonotonic=None, outerStop=False)
    clock = CleanupClock(t0, owner.clock)
    try:
        fresh(rd/"work-clock.json",{"start":t0,"end":clock.work_end,"boot":boot(),"nativeRunId":record["nativeRunId"]})
        fresh(rd/"launch.claim",{"nativeRunId":record["nativeRunId"],"command":ARGV,"monitorSha256":sha(HERE/"supervisor.py")})
        _monitor_once(root, rd, record, grant, owner, clock)
    finally:
        try:record["hardEnd"]=min(record["hardEnd"],clock.limit())
        finally:os.close(clock.fd)


def _monitor_once(root, rd, record, grant, owner, clock):
    from .supervisor import supervise

    with (rd/"monitor.log").open("xb") as log:
        pid=os.fork()
        if pid==0:
            try:
                os.chdir(root)
                os.dup2(log.fileno(),1);os.dup2(log.fileno(),2)
                with open(os.devnull,"rb") as empty:os.dup2(empty.fileno(),0)
                # Do not hand the launcher handles belonging to the placement owner.
                keep={"HOME","XDG_RUNTIME_DIR","LANG"}
                for key in tuple(os.environ):
                    if key not in keep:del os.environ[key]
                os.environ.update(PATH="/usr/bin:/bin",GIT_OPTIONAL_LOCKS="0",GIT_NO_LAZY_FETCH="1",
                                  GIT_TERMINAL_PROMPT="0",PYTHONDONTWRITEBYTECODE="1")
                for fd in os.listdir("/proc/self/fd"):
                    if int(fd)>2 and int(fd) not in (clock.fd,clock.parent.fd,clock.parent.parent_fd):
                        try:os.close(int(fd))
                        except OSError:pass
                clock.slot=1
                rc=supervise(root,rd,clock)
            except BaseException as e:
                print("supervisor exception:",type(e).__name__,file=sys.stderr,flush=True)
                rc=2
            os._exit(rc)
        fd=None
        next_release_check=clock.start

        def poll():
            if record["monitorExit"] is None:
                waited,status=os.waitpid(pid,os.WNOHANG)
                if waited:
                    record["monitorExit"]=os.waitstatus_to_exitcode(status)
                    record["monitorWaitMonotonic"]=mono()
            return record["monitorExit"] is not None

        def stop(reason, sig):
            now=mono()
            if record["firstStopMonotonic"] is None:
                parent_stop=clock.parent.first_stop()
                first=min(now,parent_stop) if parent_stop is not None else now
                record.update(firstStopMonotonic=first,firstStopReason=reason,outerStop=True)
                record["hardEnd"]=min(record["hardEnd"],first+45)
                clock.limit(record["hardEnd"])  # published before the first signal
                try:
                    with until(min(clock.limit(),now+.05)):
                        fresh(rd/"first-stop.json",{"nativeRunId":record["nativeRunId"],
                              "firstStopMonotonic":first,"reason":reason,"end":clock.end})
                except OSError as exc:
                    record["stopReceiptError"]=type(exc).__name__
            if fd is not None and mono()<clock.limit():
                try:signal.pidfd_send_signal(fd,sig)
                except ProcessLookupError:pass

        try:
            fd=os.pidfd_open(pid)
            while not poll():
                hard=clock.limit()
                if mono()>=hard-1:break
                try:
                    with until(hard-1):
                        if (rd/"cleanup-clock.json").exists():
                            received=deadline(rd)
                            clock.limit(received)
                            record["supervisorReceiptEnd"]=min(received,record.get("supervisorReceiptEnd",received))
                except (OSError,ValueError,KeyError,TypeError):pass
                hard=clock.limit()
                now=mono()
                if now>=hard-1:break
                if not record["outerStop"]:
                    if now>=clock.work_end:
                        stop("work deadline",signal.SIGTERM)
                    elif now>=next_release_check:
                        try:
                            with until(min(clock.work_end,hard-1)):
                                owner.require_current_release(grant)
                        except Exception:
                            record["releaseRevoked"]=True
                            stop("release lost or unverified",signal.SIGTERM)
                        next_release_check=now+.25
                time.sleep(max(0,min(.08,clock.limit()-1-mono())))
        finally:
            try:
                if not poll():
                    record["outerCustodyUnknown"]=True
                    if record["firstStopMonotonic"] is None and mono()<clock.limit()-1:
                        stop("monitor finalization",signal.SIGTERM)
                    # Keep one second inside the existing ceiling for containment
                    # and evidence. Never wait through a second grace interval.
                    while not poll() and mono()<clock.limit()-1:
                        time.sleep(max(0,min(.02,clock.limit()-1-mono())))
                    if not poll():
                        stop("unjoined supervisor",signal.SIGKILL)
                    while not poll() and mono()<clock.limit()-.65:
                        time.sleep(max(0,min(.01,clock.limit()-.65-mono())))
                    poll()  # collect an already waitable status, never infer an exit
            finally:
                record["hardEnd"]=min(record["hardEnd"],clock.limit())
                if fd is not None:os.close(fd)
                if record["monitorExit"] is not None:
                    try:
                        with until(record["hardEnd"]-.2):
                            fresh(rd/"monitor-wait.json",{"nativeRunId":record["nativeRunId"],"pid":pid,
                                  "monitorExit":record["monitorExit"],"observed":record["monitorWaitMonotonic"],
                                  "firstStop":record["firstStopMonotonic"],"end":record["hardEnd"]})
                    except (OSError,ValueError):record["waitReceiptIncomplete"]=True


def deadline(rd):
    w=data(rd/"work-clock.json");d=data(rd/"cleanup-clock.json")
    need(w["boot"]==d["boot"]==boot() and w["nativeRunId"]==d["nativeRunId"]==data(rd/"invocation.json")["nativeRunId"] and
         w["end"]==d["workEnd"]==w["start"]+900 and w["start"]<=d["start"]<=mono() and
         w["start"]<=d["end"]<=min(w["end"]+45,d["start"]+45),"invalid shared clock")
    return d["end"]

class _DeadlineAlarm(BaseException):
    pass


@contextlib.contextmanager
def until(end):
    # Ordinary diagnostic handlers must not consume a one-shot deadline alarm.
    def expired(*_):raise _DeadlineAlarm()
    sampled=mono()
    delay,interval=signal.getitimer(signal.ITIMER_REAL)
    outer=sampled+delay if delay else math.inf
    # Userspace needs time to handle the interrupt and retain the observation.
    # A late delivery is still late; the caller's evidence cutoff is not moved.
    operational=end-.025
    if mono()>=min(operational,outer):raise TimeoutError("no shared cleanup time remains")
    if outer<=operational:
        yield  # the earlier enclosing timer stays armed, including its handler
        if mono()>=end:raise TimeoutError("late bounded operation")
        return
    prev=signal.signal(signal.SIGALRM,expired)
    try:
        remaining=operational-mono()
        if remaining<=0:raise TimeoutError("no shared cleanup time remains")
        try:
            signal.setitimer(signal.ITIMER_REAL,remaining)
            yield
            if mono()>=end:raise TimeoutError("late bounded operation")
        except _DeadlineAlarm:raise TimeoutError("shared cleanup deadline reached") from None
    finally:
        signal.setitimer(signal.ITIMER_REAL,0)
        signal.signal(signal.SIGALRM,prev)
        if delay:
            left=outer-mono()
            if left>0:signal.setitimer(signal.ITIMER_REAL,left,interval)
            else:signal.raise_signal(signal.SIGALRM)


def bounded_command(argv,end,*,env,stdout,cwd=None,stderr=subprocess.DEVNULL,observation=None,before_stop=None):
    """No subprocess.run/context-manager unconditional wait on timeout."""
    observation={} if observation is None else observation
    proc=None;fd=None
    try:
        with until(end):
            proc=subprocess.Popen(argv,cwd=cwd,env=env,stdin=subprocess.DEVNULL,stdout=stdout,stderr=stderr)
            fd=os.pidfd_open(proc.pid)
            observation["pid"]=proc.pid
            remaining=end-mono()-.05
            if remaining<=0:raise TimeoutError("no bounded wait remains")
            output,_=proc.communicate(timeout=remaining)
            if mono()>=end:raise TimeoutError("late process wait")
            return proc.returncode,output
    finally:
        if proc is not None:
            try:
                if proc.poll() is None and fd is not None and mono()<end:
                    if before_stop is not None:end=min(end,before_stop())
                    try:
                        if mono()<end:signal.pidfd_send_signal(fd,signal.SIGKILL)
                    except ProcessLookupError:pass
                while proc.poll() is None and mono()<end:
                    time.sleep(max(0,min(.005,end-mono())))
                observation["waitExit"]=proc.poll()
                observation["joined"]=observation["waitExit"] is not None
            finally:
                if fd is not None:os.close(fd)
                for pipe in (proc.stdout,proc.stderr):
                    if pipe is not None:pipe.close()


def confirm_cleanup(r,end,record):
    name=r.get("containerName")
    need(isinstance(name,str) and re.fullmatch(r"openclaw-vitest-[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}",name),"no exact owned name")
    start=mono();probe_end=min(start+5,end-.65)
    q={"source":"coordinator exact-name query","name":name,"start":start,"endBudget":end,
       "budget":max(0,probe_end-start),"probeEnd":probe_end,"result":"unknown","returncode":None}
    record["independentFinalProbe"]=q
    try:
        rc,_=bounded_command(["podman","--remote=false","container","exists",name],probe_end,
            stdout=subprocess.DEVNULL,observation=q,env={k:v for k,v in os.environ.items()
            if k in ("HOME","XDG_RUNTIME_DIR","LANG")}|{"PATH":"/usr/bin:/bin"})
        q["end"]=mono()
        need(q["end"]<=probe_end,"late final existence result")
        q.update(returncode=rc,result={0:"present",1:"absent"}.get(rc,"unknown"))
    except Exception as exc:
        q.update(error=type(exc).__name__,end=mono(),result="unknown",returncode=None);raise
    if r.get("containerNameConflict") is not False or (r.get("observedLimits") or {}).get("containerName")!=name:
        q.update(result="unknown",reason="conflicting or uninspected container")
        raise ValueError(q["reason"])
    need(q["result"]=="absent","independent absence not proved")
    checks=[p for p in r["probeReceipts"] if p["phase"]=="final.exists"]
    need(len(checks)==1 and checks[0].get("name")==name and checks[0].get("returncode")==1 and "error" not in checks[0] and
         checks[0]["endMonotonic"]<=min(checks[0]["probeEndMonotonic"],end) and
         r["containerExistsAfterExit"]==1,"conflicting or unconfirmed monitor probe")
    need(r["processGroupAbsent"] is True and r["remainingChildren"]==[] and r["remainingIdentities"]==[] and
         r["remainingGeneratedRoots"]==[],"unconfirmed family or scratch")


def dispose(root,rd,owned,r,end,record):
    confirm_cleanup(r,end,record)
    with until(end-.65):
        need(sha(Path(git(root,"rev-parse","--path-format=absolute","--git-path","index",deadline=end-.65)))==data(rd/"stage.json")["rawIndexAfter"],"index drift")
        need(not list((root/".openclaw/tmp").glob("vitest-isolated-*")) and shutil.rmtree.avoids_symlink_attacks,"uncertain scratch/unsafe remover")
        st=data(rd/"before-state.json")
        need({n for n in st["locations"] if os.path.lexists(root/n)}==set(owned),"install inventory drift")
        targets=[(root/n,i) for n,i in owned.items()]+[(rd/"private",data(rd/"init.json")["privateIdentity"])]
        # Refuse nested mountpoints, including a bind mount on the same device.
        mounts=[Path(re.sub(r"\\([0-7]{3})",lambda m:chr(int(m[1],8)),l.split()[4])) for l in Path("/proc/self/mountinfo").read_text().splitlines()]
        for p,i in targets:
            need(identity(root,p)==i and not any(m.is_relative_to(p) for m in mounts),"changed or mounted install "+p.name)
        record["removed"]=[]
        for p,i in targets:
            need(mono()<end and identity(root,p)==i,"deadline/identity drift");shutil.rmtree(p)
            record["removed"].append("invocation/private" if p==rd/"private" else str(p.relative_to(root)))
        need(not any(os.path.lexists(p) for p,_ in targets),"retained installation")
        record["installClosed"]=True

def recover(rd, errors):
    path=rd/"test-terminal.json"
    try:return data(path),"terminal file"
    except Exception as exc:errors.append("terminal file: "+str(exc))
    # v1 prints a complete diagnostic fallback if exclusive receipt writing fails.
    # It is useful for preserving a known status, never for qualifying a run.
    try:
        with (rd/"monitor.log").open("rb") as log:
            for line in log:
                if line.startswith(b"{"):
                    try: o=json.loads(line)
                    except ValueError: continue
                    if isinstance(o,dict) and "receiptWriteError" in o and "wrapperExit" in o:return o,"error fallback"
    except Exception as exc:errors.append("fallback: "+str(exc))
    try:
        wait=data(rd/"launcher-wait.json")
        need(wait["nativeRunId"]==data(rd/"invocation.json")["nativeRunId"] and
             type(wait["wrapperExit"]) is int,"unbound partial launcher wait")
        return wait,"partial launcher wait only"
    except (OSError,ValueError,KeyError,TypeError):return {},"unavailable"

def post_exit(root,rd,out,r,end):
    rid=out["nativeRunId"];inv=data(rd/"invocation.json");claim=data(rd/"launch.claim")
    token=data(rd/"release.json")["helperHashes"]["supervisor.py"]
    need(rd.name==rid and
         all(data(rd/f)["nativeRunId"]==rid for f in ["init.json","release.json","work-clock.json","cleanup-clock.json"]) and
         data(rd/"dispatch.claim")["runId"]==rid and inv["nativeRunId"]==claim["nativeRunId"]==rid and
         claim["command"]==ARGV and
         claim["monitorSha256"]==token==sha(HERE/"supervisor.py") and inv["argv"]==data(rd/"test-start.json")["argv"]==ARGV
         and inv["expectedPlanHash"]==PLAN and data(rd/"stage.json")["head"]==PIN,"unbound run capture")
    need(type(out.get("monitorExit")) is int and not out.get("outerCustodyUnknown") and
         out.get("terminalSource")=="terminal file" and
         (type(r.get("wrapperExit")) is int or (r.get("wrapperExit") is None and r.get("processGroupAbsent") is True and
          r.get("remainingChildren")==[] and r.get("remainingIdentities")==[])),"launcher/supervisor termination not established")
    need(r["drainComplete"] is True and r["logsClosed"] is True,"no complete capture")
    st=data(rd/"test-streams.json")["stdout"];log=rd/"test.stdout.log"
    need(st["bytesObserved"]==st["bytesRetained"]==log.stat().st_size==r["streamBytes"]["stdout"]
         and st["sha256Observed"]==st["sha256Retained"]==sha(log)
         and st["sensitiveLinesMasked"]==0,"stdout incomplete or not byte-identical")
    name=r.get("containerName")
    final=None
    q=out.get("independentFinalProbe") or {}
    checks=[p for p in r.get("probeReceipts",[]) if p["phase"]=="final.exists"]
    if (isinstance(name,str) and re.fullmatch(r"openclaw-vitest-[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}",name)
        and r.get("containerNameConflict") is False and (r.get("observedLimits") or {}).get("containerName")==name
        and q.get("source")=="coordinator exact-name query" and q.get("name")==name and "error" not in q
        and type(q.get("returncode")) is int and q["returncode"] in (0,1)
        and q.get("result")=={0:"present",1:"absent"}[q["returncode"]]
        and q["endBudget"]==end<=r["cleanupEndMonotonic"] and q["end"]<=q["probeEnd"]
        and r["cleanupStartMonotonic"]<=q["start"]<=q["end"]<=end and 0<q["budget"]<=min(5,end-q["start"])
        and len(checks)==1 and checks[0].get("name")==name and "error" not in checks[0] and type(checks[0].get("returncode")) is int
        and checks[0]["endMonotonic"]<=min(checks[0]["probeEndMonotonic"],end)
        and checks[0]["returncode"]==r.get("containerExistsAfterExit")==q["returncode"]):
        final={"containerName":name,"exit":q["returncode"]}
    selector=selector_observation(rd,r,out,invocation=inv)
    out["selectorObservation"]=selector
    receipt={"nativeRunId":rid,"file":F,"title":TITLE,"sourcePin":PIN,"stdoutSha256":st["sha256Observed"],"selectorExit":selector["exit"],
             "launcherExit":r["wrapperExit"],"supervisorExit":out["monitorExit"],
             "containerName":name,"finalExists":final}
    fresh(rd/"worker-answer-runner.json",receipt)
    fresh(rd/"worker-answer-observers.json",{"nativeRunId":rid,"containerAgreedExit":r.get("stockContainerAgreedExit"),
         "selectorObserver":selector,
         "launcherWait":"test-terminal.json:wrapperExit","supervisorWait":"run_once:direct monitor wait",
         "coordinatorFinal":q,"monitorFinal":checks,"streamReceipt":sha(rd/"test-streams.json"),
         "launchClaim":sha(rd/"launch.claim"),"runnerReceipt":sha(rd/"worker-answer-runner.json")})
    script=root/"scripts/qa/fresh-worker-answer/verify.mjs"
    need(sha(script)=="14e739ad92671893e779fb7b46edf2a92acd38a57d0c9f7f6a0606f273cdb86a" and
         sha(script.parent/"checker.mjs")=="e5c8a5faf1b24ce97e96294b79666fd9fe7cd04e3d3648432c4463181ab12152" and
         sha(script.parent/"plan.json")==PLAN,"oracle drift")
    cmd=["/usr/bin/node",str(script),str(log),str(rd/"worker-answer-runner.json")]
    remaining=end-mono()-.85
    need(remaining>0,"insufficient remaining shared time for post-exit verifier")
    with (rd/"oracle.stdout").open("xb") as so,(rd/"oracle.stderr").open("xb") as se:
        rc,_=bounded_command(cmd,end-.85,cwd=root,env={"PATH":"/usr/bin:/bin","LANG":"C.UTF-8"},
                             stdout=so,stderr=se,observation=out.setdefault("oracleWait",{}))
    out.update(oracleRun=True,oracleArgv=cmd,oracleExit=rc)
    verdict=data(rd/"oracle.stdout")
    need(rc in (0,1,2) and type(verdict.get("exitCode")) is int and
         verdict["exitCode"]==rc,"invalid verifier result")
    out["oracleResult"]=verdict

def classify_result(out, terminal):
    verdict=out.get("oracleResult") or {}
    if (out.get("outerGate") and out.get("oracleExit")==0 and
        verdict.get("status")=="CONSISTENT_RECEIPTS_ONLY"):return 0
    sel=out.get("selectorObservation") or {}
    proof=verdict.get("contradiction") or {}
    if (out.get("outerGate") is True and out.get("cleanupStatus")=="confirmed" and out.get("installClosed") is True
        and out.get("failureGate") is True and out.get("oracleExit")==verdict.get("exitCode")==1
        and verdict.get("status")=="REJECTED_EXPORT" and proof.get("type") in ("missing-B-terminal","wrong-B-terminal-answer","wrong-B-active-answer")
        and (proof["type"]!="missing-B-terminal" or (type(proof.get("rowCount")) is int and proof["rowCount"]==0
             and bool(proof.get("readId")) and isinstance(proof.get("key"),list) and len(proof["key"])==4))
        and proof.get("invocationId")==out.get("nativeRunId")==terminal.get("nativeRunId")
        and bool(out.get("nativeRunId")) and proof.get("file")==sel.get("file")==F
        and proof.get("title")==sel.get("title")==TITLE and sel.get("provenance")=="direct Vitest child wait"
        and sel.get("exit")==out.get("monitorExit")==terminal.get("wrapperExit")==terminal.get("stockContainerAgreedExit")==1):
        return 1
    return 2


def outer_gate(rd,out,r,code=0):
    need(out.get("monitorExit")==code and not out.get("outerStop") and not out.get("outerCustodyUnknown"),"monitor exit or deadline")
    need(out.get("terminalSource")=="terminal file" and r["monitorDisposition"]=="completed" and
         r["primaryError"] is None and not r["secondaryErrors"] and not r["deadlineReached"] and
         not r["stopReason"] and not r["signals"],"monitor did not finish naturally")
    need(type(r["wrapperExit"]) is int and r["wrapperExit"]==code and type(r["stockContainerAgreedExit"]) is int and
         r["stockContainerAgreedExit"]==code and r["innerSource"]=="stock attach/inspect/wait marker","inner/outer unknown or nonzero")
    n=r["observedLimits"];need(r["limitsVerified"] is True and n["memoryBytes"]==n["memorySwapBytes"]==8589934592 and
        n["cpus"]==4 and n["pids"]==512 and n["network"]=="none" and n["user"]=="1000:1000" and
        n["imageId"]==IMAGE and n["containerName"]==r["containerName"] and r["containerNameConflict"] is False and
        n["labelVerified"] is True and n["readOnlyRoot"] is True and n["onlySnapshotWritable"] is True and
        n["privileged"] is False,"unqualified actual limits")
    selector=out.get("selectorObservation") or {}
    need(selector.get("exit")==code and selector.get("file")==F and selector.get("title")==TITLE and
         r["vitestStartSeen"] and r["chromiumPreflight"] and r["drainComplete"] and r["logsClosed"] and
         not any("preparing " in l for l in r["stockReports"]),"not exactly one named passing test on source route")
    streams=data(rd/"test-streams.json")
    for k in ("stdout","stderr"):
        p=rd/("test."+k+".log");v=streams[k]
        need(v["bytesObserved"]==r["streamBytes"][k] and v["bytesRetained"]==p.stat().st_size and
             v["sha256Retained"]==sha(p),"stream custody: "+k)
    need(out.get("independentFinalProbe",{}).get("result")=="absent","independent absence unknown")


def require_source_plan(root, rd, released_index):
    custody(root, released_index)
    script = """
import { resolveIsolatedVitestBuild } from './scripts/lib/vitest-isolated-build.mts';
const {argv, env} = JSON.parse(process.argv[1]);
if (resolveIsolatedVitestBuild(argv, env) !== undefined) process.exitCode = 2;
"""
    env = {
        "PATH": "/opt/openclaw-vitest:/usr/local/bin:/usr/bin:/bin", "HOME": "/tmp/home",
        "TMPDIR": "/workspace/.openclaw/tmp", "LANG": "C.UTF-8", "LC_ALL": "C.UTF-8",
        "CI": "1", "RAYON_NUM_THREADS": "4", "TOKIO_WORKER_THREADS": "4",
        "ROLLDOWN_WORKER_THREADS": "4", "GOMAXPROCS": "4",
        "PLAYWRIGHT_BROWSERS_PATH": "/ms-playwright", "PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD": "1",
        "COREPACK_ENABLE_NETWORK": "0", "npm_config_manage_package_manager_versions": "false",
        "container": "podman",
    }
    plan = subprocess.run(["/usr/bin/node","--input-type=module","-e",script,
                           json.dumps({"argv":ARGV[4:],"env":env})], cwd=root, timeout=10,
                          env={"HOME":str(rd/"private/home"),"PATH":"/usr/bin:/bin","LANG":"C.UTF-8",
                               "GIT_NO_LAZY_FETCH":"1","GIT_OPTIONAL_LOCKS":"0","GIT_TERMINAL_PROMPT":"0"},
                          stdin=subprocess.DEVNULL,stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL)
    fresh(rd/"source-plan.json",{"argv":ARGV[4:],"plannerExit":plan.returncode})
    need(plan.returncode == 0, "source-only stock plan not established; no launch")


def _run_on_admitted_worker(grant, phase_owner):
    """Run the single selector owned by this bootstrap occurrence."""
    need(sys.platform=="linux" and len(list(Path("/proc/self/task").iterdir()))==1 and
         not Path("/proc/thread-self/children").read_text().strip(), "dedicated target receiver required")
    need(__debug__ and sys.platform=="linux" and os.getuid()==os.getgid()==1000, "non-root Linux required")
    root, tooling, output = grant.candidate_root, grant.tooling_root, grant.output_dir
    rid = grant.invocation_id
    need(str(uuid.UUID(rid))==rid and grant.release_ref and grant.target_id, "missing invocation binding")
    need(all(p.is_absolute() and p.resolve(strict=True)==p for p in (root,tooling,output)), "aliased roots")
    need(not root.is_relative_to(tooling) and not tooling.is_relative_to(root)
         and output.is_relative_to(tooling) and output!=tooling
         and HERE==tooling/"scripts/qa/fresh-worker-answer/worker", "tooling/candidate/output overlap")
    need(output.stat().st_dev==root.stat().st_dev and output.stat().st_uid==os.getuid(),
         "private preparation and candidate must share a device")
    # These hashes and the index seal come from the external release, not from the candidate.
    helper_names={"coordinator.py","supervisor.py","preparation.py","image_inventory.py","stream_receipt.py",
                  "selector_mapper.py","contract.py","candidate.sha256","source.sha256"}
    need(set(grant.helper_hashes)==helper_names and
         all(sha(HERE/n)==h for n,h in grant.helper_hashes.items()), "unreleased worker helpers")
    stage=custody(root,grant.raw_index_sha256)
    locations=dirs(root);scratch=root/".openclaw/tmp"
    need(not any(os.path.lexists(root/n) for n in locations) and scratch.resolve()==scratch
         and not list(scratch.glob("vitest-isolated-*")), "candidate already prepared or scratch not private")
    for path in [Path("/etc/containers/mounts.conf"),Path("/usr/share/containers/mounts.conf"),
                 Path.home()/".config/containers/mounts.conf"]:
        need(not path.exists() or not any(l.strip() and not l.lstrip().startswith("#")
             for l in path.read_text().splitlines()),"automatic container mount")
    need(len(os.sched_getaffinity(0))>=4 and shutil.disk_usage(root).free>8589934592
         and int(next(l for l in Path("/proc/meminfo").read_text().splitlines()
                      if l.startswith("MemAvailable:")).split()[1])*1024>8589934592,"insufficient capacity")
    rd=output/rid;rd.mkdir(mode=0o700,exist_ok=False)
    fresh(rd/"release.json",{"nativeRunId":rid,"targetId":grant.target_id,"releaseRef":grant.release_ref,"jobId":grant.job_id,"releaseSha256":grant.release_hash,
                             "helperHashes":grant.helper_hashes,"rawIndexSha256":grant.raw_index_sha256})
    fresh(rd/"invocation.json",{"nativeRunId":rid,"argv":ARGV,"expectedPlanHash":PLAN})
    fresh(rd/"dispatch.claim",{"runId":rid,"releaseRef":grant.release_ref})
    fresh(rd/"stage.json",stage);fresh(rd/"before-state.json",{"locations":locations,"existing":[]})
    w=rd/"private";w.mkdir(mode=0o700)
    for name in "home tmp store cache pnpm data config state".split():(w/name).mkdir(mode=0o700)
    fresh(rd/"init.json",{"nativeRunId":rid,"privateIdentity":identity(root,w),"monotonic":mono(),"boot":boot()})
    out={"nativeRunId":rid,"targetId":grant.target_id,"releaseRef":grant.release_ref,"jobId":grant.job_id,
         "releaseSha256":grant.release_hash,"outputDir":str(output),"monitorExit":None,
         "wrapperExit":None,"innerExit":None,"installClosed":False,"outerGate":False,"oracleRun":False}
    errors=[];owned=None;r={};end=None
    try:
        owned=checked_preparation(root,rd,rid,grant,phase_owner)
        phase_owner.require_current_release(grant)
        require_source_plan(root,rd,grant.raw_index_sha256)
        custody(root,grant.raw_index_sha256)
        phase_owner.require_current_release(grant)
        run_once(root,rd,out,grant,phase_owner)
    except BaseException as exc:errors.append("admission/launch: "+type(exc).__name__)
    # run_once sets this before fork. No missing terminal/clock/error path may
    # fall back to untimed post-launch finalization or create a new allowance.
    end=out.get("hardEnd")
    if end is not None:end=min(end,phase_owner.clock.end())
    clock_receipt=None;terminal_clock_valid=False
    out["cleanupStatus"]="unknown"
    if end is not None:
        try:
            with until(end-.5):
                clock_receipt=deadline(rd)
                end=min(end,clock_receipt)
        except (OSError,ValueError,KeyError,TypeError):
            errors.append("missing or invalid supervisor cleanup clock")
        try:
            with until(end-.4):
                r,source=recover(rd,errors)
                out.update(terminalSource=source,wrapperExit=r.get("wrapperExit"),
                    innerExit=r.get("stockContainerAgreedExit"),innerSource=r.get("innerSource"),
                    monitorPrimary=r.get("primaryError"),monitorSecondary=r.get("secondaryErrors"))
                if source=="terminal file":
                    need(r.get("nativeRunId")==rid and r.get("boot")==boot() and
                         r["workEndMonotonic"]==out["workEndMonotonic"] and
                         out["workEndMonotonic"]-900<=r["cleanupStartMonotonic"]<=mono() and
                         out["workEndMonotonic"]-900<=r["cleanupEndMonotonic"]<=
                         min(r["workEndMonotonic"]+45,r["cleanupStartMonotonic"]+45),
                         "unbound terminal cleanup clock")
                    end=min(end,r["cleanupEndMonotonic"])
                    terminal_clock_valid=True
        except (OSError,ValueError,KeyError,TypeError) as exc:
            errors.append("terminal recovery: "+type(exc).__name__)
        out["hardEnd"]=out["cleanupEndMonotonic"]=end
        try:
            with until(end-.3):fresh(rd/"outcome-before-cleanup.json",out)
        except (OSError,ValueError):errors.append("early terminal record incomplete")
        try:
            need(terminal_clock_valid and owned is not None and clock_receipt is not None and
                 out.get("terminalSource")=="terminal file" and type(out.get("monitorExit")) is int and
                 not out.get("outerCustodyUnknown"),"retain uncertain state")
            dispose(root,rd,owned,r,end,out)
            out["cleanupStatus"]="confirmed"
        except BaseException as exc:errors.append("cleanup: "+type(exc).__name__)
        try:
            with until(end-.75):
                post_exit(root,rd,out,r,end)
                verdict_code=out.get("selectorObservation",{}).get("exit")
                need(type(verdict_code) is int and verdict_code in (0,1),"unknown selector result")
                outer_gate(rd,out,r,verdict_code)
                custody(root,grant.raw_index_sha256,end=end-.75)
                phase_owner.require_current_release(grant)
                need(not Path("/proc/thread-self/children").read_text().split(),"coordinator did not join all children")
                out["failureGate"]=verdict_code==1 and not errors
        except BaseException as exc:errors.append("qualification: "+type(exc).__name__)
    out["errors"]=errors
    out["outerGate"]=not errors and out["installClosed"]
    code=classify_result(out,r)
    def seal_terminal():
        out["exitCode"]=code
        out["receiptHashes"]={n:sha(rd/n) for n in
            ("invocation.json","test-terminal.json","test-streams.json","worker-answer-runner.json",
             "worker-answer-observers.json","oracle.stdout") if (rd/n).is_file()}
        payload=(json.dumps(out,indent=2)+"\n").encode("utf-8")
        with (rd/"coordinator-terminal.json").open("xb") as fp:
            fp.write(payload)
        return hashlib.sha256(payload).hexdigest()
    if end is not None:
        end=min(end,phase_owner.clock.end())
        out["hardEnd"]=out["cleanupEndMonotonic"]=end
        with until(end):terminal_hash=seal_terminal()
    else:terminal_hash=seal_terminal()
    return code,terminal_hash,end


def run_released_scenario(grant, owner):
    need(grant.selector==F and grant.source_pin==PIN, "release selector/source mismatch")
    owner.require_current_release(grant)
    return _run_on_admitted_worker(grant,owner)
