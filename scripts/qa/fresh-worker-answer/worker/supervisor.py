import os,sys,ctypes,time,json,subprocess as sp,selectors,re,signal,hashlib
from pathlib import Path
from .stream_receipt import Logs, container_exit


class ContainerIdentity:
    def __init__(self):
        self.announced=None
        self.inspected=None
        self.conflict=False

    def observe(self, name):
        if self.announced is None:self.announced=name
        elif self.announced!=name:self.conflict=True

    def inspect(self, payload, image, root, scratch):
        if self.conflict or not self.announced:raise ValueError("ambiguous container identity")
        limits,owned=inspected_limits(payload,self.announced,image,root,scratch)
        self.inspected=limits["containerName"]
        return limits,owned


def inspected_limits(data, name, image, root, scratch):
    records=json.loads(data)
    if len(records)!=1:raise ValueError("ambiguous inspection")
    v=records[0];cf=v["Config"];hc=v["HostConfig"]
    if cf["Labels"].get("io.openclaw.vitest-isolated")!=name:raise ValueError("ownership label mismatch")
    cid=v.get("Id")
    if not isinstance(cid,str) or not re.fullmatch(r"[0-9a-f]{64}",cid):raise ValueError("missing inspected container ID")
    actual=v.get("Image","").removeprefix("sha256:")
    if (v.get("Name","").removeprefix("/")!=name or not re.fullmatch("[0-9a-f]{64}",actual)
        or "sha256:"+actual!=image):raise ValueError("inspected container or immutable image mismatch")
    wr=[m for m in v["Mounts"] if m.get("RW")]
    good=(len(wr)==1 and wr[0]["Destination"]=="/workspace" and
         re.fullmatch(re.escape(str(scratch))+r"/vitest-isolated-[^/]+/source",wr[0]["Source"]))
    period=hc.get("CpuPeriod") or hc.get("CPUPeriod"); quota=hc.get("CpuQuota") or hc.get("CPUQuota")
    ncpu=hc.get("NanoCpus") or hc.get("NanoCPUs");cpu=ncpu/1e9 if ncpu else quota/period if quota and period else None
    got=dict(containerName=name,containerId=cid,imageId="sha256:"+actual,memoryBytes=hc.get("Memory"),memorySwapBytes=hc.get("MemorySwap"),cpus=cpu,
            pids=hc.get("PidsLimit"),network=hc.get("NetworkMode"),user=cf.get("User"),
            readOnlyRoot=hc.get("ReadonlyRootfs"),privileged=hc.get("Privileged"),labelVerified=True,
            mountCount=len(v["Mounts"]),onlySnapshotWritable=bool(good))
    if not (good and got["memoryBytes"]==got["memorySwapBytes"]==8589934592 and cpu==4 and
           got["pids"]==512 and got["network"]=="none" and got["user"]=="1000:1000" and
           got["readOnlyRoot"] is True and got["privileged"] is False):
     raise ValueError("missing or mismatched required limits: "+str(got))
    return got,str(Path(wr[0]["Source"]).parent.relative_to(root))

def supervise(root, c, shared):
    if not __debug__:
        raise RuntimeError("unoptimized supervisor required")
    w=c/'private';scratch=root/'.openclaw/tmp'
    def read(p): return json.loads(p.read_text())
    def save(f,obj):
     with (c/f).open('x') as g:json.dump(obj,g,indent=2);g.write('\n')
    def h(p):return hashlib.sha256(p.read_bytes()).hexdigest()
    from .coordinator import bounded_command, until
    def get(*args):
     end=min(time.monotonic()+5,shared.work_end,shared.limit())
     rc,out=bounded_command(args,end,cwd=root,env=None,stdout=sp.PIPE,
                            before_stop=lambda:shared.limit(time.monotonic()+45))
     if rc!=0:raise ValueError("preflight query refused")
     return out.decode().strip()
    a=read(c/'admission.json');prep=read(c/'prep-terminal.json'); image=read(c/'image-revisions.json')
    assert prep['terminalExit']==0 and not prep['remainingChildren'] and prep['processGroupAbsent'] and not prep['deadlineReached']
    assert image['exactRevisionMatch'] and image['imageId']==a['imageId'] and a['rootless'] and a['uid']==os.getuid()!=0 and get('uname','-s')=='Linux'
    assert __debug__ and root==Path.cwd() and os.getuid()==os.getgid()==1000
    assert get('git','rev-parse','HEAD')==a['head'] and get('env','GIT_OPTIONAL_LOCKS=0','git','status','-sb')==json.loads((c/'stage.json').read_bytes())['status']
    assert h(Path(get('git','rev-parse','--git-path','index')))==json.loads((c/'stage.json').read_bytes())['rawIndexAfter']
    get('sha256sum','--quiet','-c',str(Path(__file__).with_name('source.sha256')))
    assert all(h(root/f)==d for f,d in a['sources'].items()) and not list(scratch.glob('vitest-isolated-*'))
    sec=json.loads(get('podman','--remote=false','info','--format','{{json .Host.Security}}')); assert sec['rootless'] and sec['selinuxEnabled']==False
    assert get('podman','--remote=false','image','inspect','--format','{{.Id}}',a['repoDigest']).removeprefix('sha256:')==a['imageId'].removeprefix('sha256:')
    b=(w/'bin/pnpm').resolve();assert h(b)==a['pnpm']['sha256']
    from .contract import ARGV
    args=read(c/'invocation.json')['argv']; assert args==ARGV; files=args[-1:]; assert files==[json.loads((c/'stage.json').read_bytes())['fixture']]
    assert args[0]=='node' and args[1]=='scripts/run-vitest.mjs' and args[2]=='--isolated-image' and args[3]==a['imageId']
    assert ctypes.CDLL(None,use_errno=True).prctl(36,1,0,0,0)==0
    def children():return [int(x) for x in Path('/proc/thread-self/children').read_text().split()]
    assert not children()
    env={k:v for k,v in os.environ.items() if k in ['HOME','XDG_RUNTIME_DIR']}
    env.update(PATH=str(w/'bin')+':/usr/bin:/bin',TMPDIR=str(w/'tmp'),npm_execpath=str(b),GIT_OPTIONAL_LOCKS='0',LANG='C.UTF-8',LC_ALL='C.UTF-8',CI='1',COREPACK_ENABLE_NETWORK='0')
    save('test-start.json',dict(utc=time.strftime('%FT%TZ',time.gmtime()),argv=args,timeoutSeconds=900,cleanupGraceSeconds=45,before=dict(ownedChildren=[],generatedRoots=[],containerName='stock random UUID; stock unused-name check before create'),hostHome='only for local rootless Podman; never mounted',hostProxyEnvironment=False))
    logs=Logs(c,"test")
    # All fallible post-launch operations live under one owner. PID fds fence signaling;
    # kernel start ticks and PPID independently describe how each identity was acquired.
    clock=time.monotonic
    start=clock(); work=read(c/"work-clock.json")
    assert work["boot"]==Path("/proc/sys/kernel/random/boot_id").read_text().strip()
    assert work["nativeRunId"]==read(c/"invocation.json")["nativeRunId"]
    runEnd=work["end"];assert work["start"]<=start<runEnd and runEnd==work["start"]+900
    cleanEnd=None;cleanStart=None;phase="launch"
    p=None; rc=None; absent=None; cg=None; identity=ContainerIdentity(); wrapInner=None
    s=selectors.DefaultSelector(); buf={}; byte={"stdout":0,"stderr":0}
    actualSnap=None; ownedRoot=None; observed=[]; entries=[]; summary=[]; faults=[]
    cases={k:{"passed":0,"failed":0,"skipped":0} for k in files}
    vitestStarted=False; browserOK=False; primary=None; secondary=[]; stopReason=None
    identities={};fds={};handles={};actions=[];probes=[];drainComplete=False;logClosed=False
    def start_cleanup():
     nonlocal cleanEnd,cleanStart
     if cleanEnd is None:
      cleanStart=clock();cleanEnd=shared.limit(min(runEnd+45,cleanStart+45))
      try:
       with bounded(cleanEnd):save("cleanup-clock.json",dict(boot=work["boot"],nativeRunId=work["nativeRunId"],workEnd=runEnd,start=cleanStart,end=cleanEnd))
      except Exception as exc:note("cleanup.clock-publish",exc)
     else:
      cleanEnd=min(cleanEnd,shared.limit())
    def note(where,exc):
     nonlocal primary
     e={"phase":where,"type":type(exc).__name__,"message":safe(str(exc)),"seconds":round(clock()-start,4)}
     if primary is None:primary=e
     else:secondary.append(e)
    def left(end):
     t=min(end,shared.limit())-clock()
     if t<=0:raise TimeoutError("absolute time budget exhausted")
     return t
    def proc(i):
     try:
      z=Path(f"/proc/{i}/stat").read_text().rsplit(") ",1)[1].split()
      return dict(pid=i,birth=int(z[19]),ppid=int(z[1]),pgid=int(z[2]),sid=int(z[3]),state=z[0])
     except (FileNotFoundError,ProcessLookupError):return None
    def attach(i,parent,role):
     z=proc(i)
     if z is None or z["ppid"]!=parent:return
     k=(i,z["birth"])
     if k in identities:return
     try:fd=os.pidfd_open(i)
     except ProcessLookupError:return
     z2=proc(i)
     if z2 is None or z2["birth"]!=k[1] or z2["ppid"]!=parent:
      os.close(fd);return
     fds[k]=fd;identities[k]=dict(z2,role=role,seen=round(clock()-start,4))
    def children_of(i):
     found=set()
     for file in Path(f"/proc/{i}/task").glob("*/children"):
      try:found.update(int(j) for j in file.read_text().split())
      except (FileNotFoundError,ProcessLookupError):pass
     return found
    def discover():
     parents=[(os.getpid(),None)];seen=set()
     while parents:
      i,b=parents.pop()
      if (i,b) in seen:continue
      seen.add((i,b))
      if b is not None:
       z=proc(i)
       if z is None or z["birth"]!=b:continue
      for j in children_of(i):
       attach(j,i,"descendant");z=proc(j)
       if z and (j,z["birth"]) in identities:parents.append((j,z["birth"]))
    def current(k):
     z=proc(k[0]);return z if z and z["birth"]==k[1] else None
    def signal_one(k,sig,reason="probe timeout",firstTerm=None):
     z=current(k)
     if z is None or z["state"]=="Z":return
     start_cleanup()
     if clock()>=min(cleanEnd,shared.limit()):return
     try:signal.pidfd_send_signal(fds[k],sig)
     except ProcessLookupError:return
     actions.append({"pid":k[0],"birth":k[1],"signal":int(sig),"reason":reason,"firstTermMonotonic":firstTerm,"at":clock(),"seconds":round(clock()-start,4)})
    def enroll(h,role):
     # Retain Popen even if recording identity fails.
     handles[h.pid]=h;attach(h.pid,os.getpid(),role)
    waitRecorded=False
    def record_wait():
     nonlocal waitRecorded
     if rc is not None and not waitRecorded:
      waitRecorded=True
      start_cleanup()
      try:
       with bounded(cleanEnd):
        save("launcher-wait.json",dict(nativeRunId=work["nativeRunId"],wrapperExit=rc,
             stockContainerAgreedExit=None,waitObservedMonotonic=clock()))
      except Exception as exc:note("launcher-wait.receipt",exc)
    def reap():
     nonlocal rc
     if p is not None:rc=p.poll()
     record_wait()
     for i,child in list(handles.items()):
      if child is not p:child.poll()
     for k in list(identities):
      z=current(k)
      if z and z["ppid"]==os.getpid() and z["state"]=="Z" and not (k[0] in handles and handles[k[0]].returncode is None):
       try:os.waitpid(k[0],os.WNOHANG)
       except ChildProcessError:pass
    def living():
     return [k for k in identities if current(k) is not None]
    def probe(arg,end,where):
     begun=clock();until=min(end,shared.limit(),begun+5);budget=until-begun;left(until)
     pr=sp.Popen(['podman','--remote=false',*arg],env={k:v for k,v in env.items() if k in ['HOME','XDG_RUNTIME_DIR','LANG']}|{'PATH':'/usr/bin:/bin'},
         stdin=sp.DEVNULL,stdout=sp.PIPE,stderr=sp.PIPE)
     enroll(pr,"probe"); item={"phase":where,"name":arg[-1],"pid":pr.pid,"budget":budget,"start":round(begun-start,4),"startMonotonic":begun,"probeEndMonotonic":until};probes.append(item)
     try:
      out,_=pr.communicate(timeout=left(until))
      item["waitExit"]=pr.returncode
      left(until)  # A late wait is evidence of a status, not a timely observation.
      item["returncode"]=pr.returncode;return pr.returncode,out
     except BaseException as exc:
      item["error"]=type(exc).__name__
      for k in list(identities):
       if k[0]==pr.pid:signal_one(k,signal.SIGKILL)
      raise
     finally:
      for f in [pr.stdout,pr.stderr]:
       if f is not None:f.close()
      item["endMonotonic"]=clock();item["end"]=round(item["endMonotonic"]-start,4)
      if "returncode" in item and item["endMonotonic"]>min(until,shared.limit()):
       item.pop("returncode");item["error"]="TimeoutError"
       raise TimeoutError("probe completed after its absolute cutoff")
    def drain(end,wait):
     for sk,_ in s.select(min(wait,left(end))):
      k=sk.data;f=sk.fileobj
      try:x=os.read(f.fileno(),65536)
      except BlockingIOError:continue
      if x:
       byte[k]+=len(x);logs.push(k,x)
       lines=re.split(b'[\r\n]',buf[k]+x);buf[k]=lines.pop()[-65536:]
       for q in lines:line(q,k)
      else:
       s.unregister(f);f.close();line(buf[k],k)
    stripansi=re.compile(r'\x1b\[[0-?]*[ -/]*[@-~]')
    def safe(x):
     x=x.replace(str(root),'<checkout>').replace(str(Path.home()),'<home>')
     x=re.sub(r'\b(?:https?|wss?)://[^\s]+','<URL>',x,flags=re.I)
     x=re.sub(r'(?i)\b(?:bearer\s+|(?:token|password|secret|authorization|cookie|api[_-]?key)\s*[:=]\s*)\S+', '<redacted>',x)
     x=re.sub(r'(?<![\w])(?:[A-Za-z0-9_/-]{60,}={0,2})(?![\w])','<long value>',x)
     return x[:420]
    def line(txt,stream):
     nonlocal actualSnap,browserOK,vitestStarted
     st=stripansi.sub('',txt.decode('utf-8','replace')).strip()
     if not st:return
     m=re.fullmatch(r'\[vitest:isolated\] source sha256:[0-9a-f]{64}; [0-9]+ working-tree files; network=none; container=(openclaw-vitest-[0-9a-f-]{36})',st)
     if stream=="stderr" and m:identity.observe(m[1])
     m=re.search(r'source sha256:([0-9a-f]{64})',st)
     if m:actualSnap=m[1]
     if 'Chromium OK' in st:browserOK=True
     if re.search(r'\bRUN\s+v?5\.',st):vitestStarted=True
     if '[vitest:isolated]' in st:observed.append(safe(st))
     if re.search(r'^(Test Files|Tests|Duration|Start at)\s',st):
      summary.append(safe(st))
     if re.search(r'\b(error|failed|exception|refused|mismatch|uncertain|timeout|could not|cannot|unexpected|invalid|fatal)\b',st,re.I) and not re.match(r'^[✓✔↓-]',st) and len(faults)<70:
      faults.append(safe(st))
     for f in files:
      if f not in st:continue
      if len(entries)<400:entries.append(safe(st))
      if not re.search(r'\s>\s',st):continue
      status='passed' if re.match(r'^[✓✔√]',st) else 'failed' if re.match(r'^[×✗✕x]',st) else 'skipped' if re.match(r'^[↓-]',st) else None
      if status:cases[f][status]+=1
    def terminate_and_join():
     # Same absolute cleanup allowance across stop, drain, final probe, logs and receipt.
     start_cleanup()
     first={}; killed=set(); familyEnd=cleanEnd-12
     launcher=next((k for k,v in identities.items() if v["role"]=="launcher"),None)
     while clock()<min(familyEnd,shared.limit()-12):
      familyEnd=min(familyEnd,shared.limit()-12)
      discover();reap();keys=living();now=clock()
      if not keys and not children() and not s.get_map():return
      active=p is not None and p.returncode is None
      for k in keys:
       # Let the stock launcher stop, join and remove its container before
       # containing verified survivors. Grace belongs to each identity.
       if active and k!=launcher and now<familyEnd-6:continue
       if k not in first:
        first[k]=now;signal_one(k,signal.SIGTERM,"launcher-led shutdown" if k==launcher else "verified survivor",now)
       elif now-first[k]>=(max(6,familyEnd-cleanStart-5) if k==launcher else 3) and k not in killed:
        signal_one(k,signal.SIGKILL,"individual grace elapsed",first[k]);killed.add(k)
      if s.get_map():
       try:drain(familyEnd,.04)
       except Exception as exc:
        note("stop.drain",exc)
        for sk in list(s.get_map().values()):s.unregister(sk.fileobj);sk.fileobj.close()
      else:time.sleep(max(0,min(.02,familyEnd-clock())))
     left(cleanEnd);discover();reap()
     if living() or children() or s.get_map():raise TimeoutError("family or streams not joined within single cleanup budget")
    def bounded(end):
     return until(min(end,shared.limit()))
    def interrupted(sig,frame):raise InterruptedError("monitor signal "+str(sig))
    for sig in [signal.SIGTERM,signal.SIGINT,signal.SIGHUP]:signal.signal(sig,interrupted)
    try:
     if clock()>=runEnd or shared.limit()<runEnd+45:raise InterruptedError("work window closed before launch")
     p=sp.Popen(args,env=env,stdout=sp.PIPE,stderr=sp.PIPE,stdin=sp.DEVNULL,start_new_session=True)
     enroll(p,"launcher");phase="stream-setup"
     for k,f in [("stdout",p.stdout),("stderr",p.stderr)]:
      os.set_blocking(f.fileno(),False);s.register(f,selectors.EVENT_READ,k);buf[k]=b""
     last=0
     while True:
      phase="in-flight.drain";discover();reap();now=clock()
      if rc is not None:start_cleanup()
      end=runEnd if cleanEnd is None else min(runEnd,cleanEnd-6)
      left(end)
      if rc is not None and not s.get_map():break
      if s.get_map():drain(end,.08)
      else:time.sleep(min(.03,left(end)))
      if identity.conflict:raise ValueError("conflicting container announcement")
      name=identity.announced
      if name and cg is None and clock()-last>=.25:
       last=clock()
       phase="in-flight.exists";code,_=probe(["container","exists",name],end,phase)
       if code==1:
        if p.poll() is not None:raise ValueError("required limits never observed")
        continue
       if code!=0:raise ValueError("existence unknown: "+str(code))
       phase="in-flight.inspect";code,out=probe(["container","inspect",name],end,phase)
       if code!=0:raise ValueError("inspection unavailable: "+str(code))
       if p.poll() is not None:raise ValueError("launcher completed before limit proof")
       cg,ownedRoot=identity.inspect(out,a["imageId"],root,scratch)
     if cg is None:raise ValueError("required limits unverified")
    except BaseException as exc:
     note(phase,exc);stopReason=phase
    finally:
     # Repeated outside signals must not unwind the custody finalizer.
     for sig in [signal.SIGTERM,signal.SIGINT,signal.SIGHUP]:signal.signal(sig,signal.SIG_IGN)
     start_cleanup()
     try:
      # Drain any buffered output on all paths; never wait indefinitely on a pipe.
      terminate_and_join();drainComplete=not s.get_map()
     except BaseException as exc:note("cleanup.family",exc)
     try:
      if p is not None:
       rc=p.wait(timeout=min(.2,left(cleanEnd-2)));record_wait()
     except BaseException as exc:note("cleanup.launcher-wait",exc)
     name=identity.inspected
     if name:
      try:
       code,_=probe(["container","exists",name],cleanEnd-2,"final.exists")
       if code not in (0,1):raise ValueError("final existence unknown: "+str(code))
       absent=code
       if code!=1:raise ValueError("container still present")
      except BaseException as exc:note("final.exists",exc)
     try:
      # The final diagnostic may itself have timed out. Reap it without resetting cleanup.
      while clock()<min(cleanEnd,shared.limit())-1.5:
       discover();reap()
       if not living() and not children():break
       for k in living():
        if identities[k]["role"]=="probe":signal_one(k,signal.SIGKILL,"unjoined diagnostic")
       time.sleep(max(0,min(.015,shared.limit()-1.5-clock())))
      left(cleanEnd);discover();reap()
     except BaseException as exc:note("final.probe-reap",exc)
     for f in ([p.stdout,p.stderr] if p is not None else []):
      try:
       if f and not f.closed:f.close()
      except Exception as exc:note("final.pipe-close",exc)
     try:s.close()
     except Exception as exc:note("final.selector-close",exc)
     try:
      with bounded(cleanEnd-.75):logs.close()
      logClosed=True
     except BaseException as exc:
      note("logs.close",exc)
      for f in logs.files.values():
       try:
        if not f.closed:
         with bounded(cleanEnd-.6):f.close()
       except BaseException as more:note("logs.close-fallback",more)
     if drainComplete and logClosed:
      try:
       with bounded(cleanEnd-.5):wrapInner=container_exit(c,byte)
      except (ValueError,KeyError,OSError) as exc:note("container.exit-marker",exc)
     lastKnown=[];unjoined=None;newroots=None
     try:
      with bounded(cleanEnd-.4):
       discover();reap();lastKnown=living();unjoined=children()
       newroots=sorted(i.name for i in scratch.glob("vitest-isolated-*"))
       if lastKnown or unjoined:raise RuntimeError("owned identities not joined")
     except BaseException as exc:note("final.inventory",exc);unjoined=None
     for fd in fds.values():
      try:os.close(fd)
      except OSError:pass
     cleanEnd=min(cleanEnd,shared.limit())
     result=dict(nativeRunId=work["nativeRunId"],boot=work["boot"],workEndMonotonic=runEnd,cleanupStartMonotonic=cleanStart,cleanupEndMonotonic=cleanEnd,wrapperExit=rc,wrapperUnknownReason=None if rc is not None else "no launcher wait status",
      launchSignal=-rc if rc is not None and rc<0 else None,stockContainerAgreedExit=wrapInner,
      innerSource="stock attach/inspect/wait marker" if wrapInner is not None else None,
      primaryError=primary,secondaryErrors=secondary,monitorDisposition="disqualified" if primary else "completed",
      deadlineReached=clock()>=runEnd,stopReason=stopReason,elapsedSeconds=round(clock()-start,3),
      streamBytes=byte,stockReports=observed,sourceSnapshotSha256=actualSnap,vitestStartSeen=vitestStarted,
      chromiumPreflight=browserOK,containerName=identity.inspected,containerNameConflict=identity.conflict,containerExistsAfterExit=None if identity.conflict else absent,observedLimits=cg,
      limitsVerified=cg is not None and not identity.conflict,ownedScratchRoot=ownedRoot,remainingGeneratedRoots=newroots,
      remainingChildren=unjoined,remainingIdentities=lastKnown,processGroupAbsent=(not lastKnown and unjoined==[]),
      identities=list(identities.values()),signals=actions,probeReceipts=probes,drainComplete=drainComplete,
      logsClosed=logClosed,caseCountsFromVerbose=cases,diagnosticCaseLines=entries,diagnosticSummary=summary,diagnosticLines=faults)
     # Preserve the receipt even on a secondary sink failure. Fallback also reaches the guardian pipe.
     try:
      with bounded(cleanEnd):save("test-terminal.json",result)
     except BaseException as exc:
      result["receiptWriteError"]={"type":type(exc).__name__,"message":str(exc)}
      try:
       with bounded(cleanEnd):print(json.dumps(result),flush=True)
      except (OSError,TimeoutError):pass
      return 2
     return 2 if primary else rc if isinstance(rc,int) and rc>=0 else 128-rc if isinstance(rc,int) else 2
