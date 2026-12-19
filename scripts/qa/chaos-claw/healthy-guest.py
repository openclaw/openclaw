"""One healthy control only, on a fresh standard GitHub-hosted Linux VM."""
import hashlib
import json
import os
from pathlib import Path
import re
import secrets
import shutil
import signal
import stat
import subprocess
import time

def need(ok, reason):
    if not ok:
        raise SystemExit(reason)

def call(*args, **opts):
    return subprocess.run(args, check=True, timeout=opts.pop("timeout", 30), **opts)

def output(*args):
    return call(*args, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL).stdout.decode().strip()

def sha(path):
    with path.open("rb") as f:
        return hashlib.file_digest(f, "sha256").hexdigest()

def record(key, value):
    with (out / key).open("x") as f:
        json.dump(value, f, sort_keys=True)
        f.write("\n")

def phase(stage):
    print("Healthy control:", stage, flush=True)
    with (out/"steps").open("a") as f:
        print(round(time.monotonic()-start, 3), stage, file=f)

def root(*args, **opts):
    return call("sudo", "-n", *args, **opts)

env = os.environ
need(env["GITHUB_REPOSITORY"]=="openclaw/openclaw" and env["GITHUB_EVENT_NAME"]=="workflow_dispatch"
     and env["GITHUB_REF"]=="refs/heads/validation/chaos-claw-healthy-abe3dc4a"
     and env["RUNNER_ENVIRONMENT"]=="github-hosted" and env["GITHUB_RUN_ATTEMPT"]=="1"
     and env["RUNNER_OS"]=="Linux" and env["RUNNER_ARCH"]=="X64" and os.geteuid()!=0, "unsupported job")
head = output("git","rev-parse","HEAD")
need(head==env["GITHUB_SHA"] and not output("git","status","--porcelain"), "checkout drift")
start = time.monotonic()
out = Path(env["RUNNER_TEMP"])/"cc-healthy"
qa = Path("scripts/qa/chaos-claw")
node = Path(shutil.which("node")).resolve()
need(node.is_relative_to("/opt/hostedtoolcache") and output(node,"-v")=="v24.24.0","toolchain")
trial = "cbx_"+secrets.token_hex(6)
user = "cc"+trial[4:]
base = Path("/var/lib")/user
state, ram, home, evidence = (base/d for d in ("state","backing","home","evidence"))
repo = home/"src"
browser = home/"browsers"
image = ram/"private.img"
loop = None
unit = None
made = False
joined = True
source = [Path(n) for n in (out/"expected").read_text().splitlines()]+[Path("pnpm-lock.yaml")]
pins = {str(n):sha(n) for n in source}
record("scope.json",dict(revision=head,run=env["GITHUB_RUN_ID"],attempt=trial,platform=env.get("ImageVersion"),kernel=os.uname().release))
def unloaded(name):
    cutoff=time.monotonic()+5
    while time.monotonic()<cutoff:
        result = subprocess.run(["systemctl","show",name+".service","-p","LoadState","--value"],
                                stdout=subprocess.PIPE,stderr=subprocess.DEVNULL,timeout=5)
        if result.stdout.strip()==b"not-found":
            return True
        time.sleep(0.1)
    return False

def stage(name, budget, args, *, isolated=True, cwd=None, extra=None, check=None):
    global unit, joined
    phase(name)
    # Keep six minutes of the 26-minute step for capture, teardown and readback.
    budget=min(budget,int(1200-(time.monotonic()-start)))
    if check is not None:
        need(isolated,"checks require private network")
        budget=min(budget,int(check["deadline"]-time.monotonic()))
    need(budget>=(221 if name=="chat" else 15),"runner time reserved for cleanup")
    unit = user+"-"+name
    joined = False
    settings = ["NoNewPrivileges=yes","PrivateTmp=yes","ProtectHome=yes","ProtectSystem=strict",
                "CapabilityBoundingSet=","KillMode=control-group","TimeoutStopSec=1s","Restart=no",
                "RuntimeMaxSec="+str(budget)+"s","UMask=0077"]
    if check is not None:
        scratch=check["scratch"]
        settings.append("ReadWritePaths="+str(scratch))
        if name=="static-format":
            cwd=repo
            settings.append("ReadOnlyPaths="+str(repo))
        else:
            work=scratch/"src"
            settings.append("BindReadOnlyPaths="+str(repo/"node_modules/.pnpm")+":"+str(work/"node_modules/.pnpm"))
            cwd=work
            args=["/bin/bash","-euc",r"""
set -o pipefail
tar -C "$1" --exclude='./node_modules/.pnpm' -cf - . | tar -C "$2" -xf -
shift 2
exec "$@"
""","cc-check",str(repo),str(work),*args]
    else:
        settings.append("ReadWritePaths="+str(home))
    if isolated:
        settings.append("PrivateNetwork=yes")
    if name=="chat":
        settings.extend(("ReadWritePaths="+str(state),"ReadWritePaths="+str(evidence)))
    values = dict(HOME=str(home),PATH=f"{node.parent}:/usr/local/bin:/usr/bin:/bin",CI="1",LANG="C.UTF-8",
                  PLAYWRIGHT_BROWSERS_PATH=str(browser),COREPACK_ENABLE_DOWNLOAD_PROMPT="0",
                  OPENCLAW_BUILD_PRIVATE_QA="1",OPENCLAW_ENABLE_PRIVATE_QA_CLI="1",
                  OPENCLAW_QA_REDACT_PUBLIC_METADATA="1",OPENCLAW_TSDOWN_MAX_OLD_SPACE_MB="8192",
                  OPENCLAW_CONTROL_UI_REQUIRE_PLUGIN_DISTRIBUTIONS="1",OPENCLAW_BUILD_ALL_NO_PNPM="1")
    if check is not None:
        values.update(HOME=str(check["scratch"]),XDG_CACHE_HOME="/tmp/cc-cache",
                      COREPACK_HOME=str(home/".cache/node/corepack"))
    values.update(extra or {})
    action = ["sudo","-n","systemd-run","--expand-environment=no","--quiet","--wait","--pipe","--collect","--service-type=exec",
              "--unit="+unit,"--uid="+user,"--gid="+user,"--working-directory="+str(cwd or repo)]
    for setting in settings:
        action.extend(("-p",setting))
    action += ["/usr/bin/env","-i",*(k+"="+v for k,v in values.items()),*args]
    limited = name in ("smoke","load","chat","static-lint") or name.startswith("suite-")
    if check is None:
        result = supervise_chat(action,budget) if name=="chat" else subprocess.run(action, stdin=subprocess.DEVNULL,stdout=subprocess.PIPE if limited else subprocess.DEVNULL,
                                stderr=subprocess.DEVNULL,timeout=budget+10)
    else:
        wait=min(budget,check["deadline"]-time.monotonic())
        if wait<=0:
            check["timedOut"]=True
            raise SystemExit("group deadline before unit start: "+name)
        try:
            result=subprocess.run(action,stdin=subprocess.DEVNULL,stdout=subprocess.PIPE if limited else subprocess.DEVNULL,
                                  stderr=subprocess.DEVNULL,timeout=wait)
        except subprocess.TimeoutExpired:
            check["timedOut"]=True
            raise SystemExit("group deadline during unit wait: "+name) from None
        check.update(exit=result.returncode,timedOut=False)
    joined = unloaded(unit)
    if check is not None:
        check["unloaded"]=joined
    record(name+".json",dict(exit=result.returncode,unloaded=joined))
    need(joined,"unconfirmed unit stop")
    unit = None
    return result

def success(*args,**kw):
    result=stage(*args,**kw)
    need(result.returncode==0, "stage failed: "+args[0])

def as_user(*args,**opts):
    return call("sudo","-n","-u",user,"--","/usr/bin/env","-i","PATH=/usr/bin:/bin",*args,**opts)

def owned_digest(p):
    return as_user("sha256sum","--",p,stdout=subprocess.PIPE).stdout.decode().split()[0]

def capture(*, live=False, arm=False):
    folder=evidence/("one-chat-"+trial)
    # Open the application receipts as the isolated UID. Never follow links.
    common=("observation.json","answer.png","live-ready.json","writer-arm.json")
    names=("writer-arm.json",) if arm else common if live else (*common,"terminal.json","read-incomplete.json","live-joined.json")
    for name in names:
        result=as_user("/usr/bin/python3","-I","-S","-c",r"""
import os,stat,sys,pathlib
p=pathlib.Path(sys.argv[1])
if not p.exists(): sys.exit(0)
st=p.lstat()
if (p.resolve()!=p or not stat.S_ISREG(st.st_mode) or st.st_nlink!=1 or
    st.st_dev!=p.parent.parent.stat().st_dev or not 0<st.st_size<=1048576):sys.exit(2)
fd=os.open(p,os.O_RDONLY|os.O_NOFOLLOW|os.O_NONBLOCK)
with os.fdopen(fd,"rb") as f:
    first=os.fstat(fd)
    if not os.path.samestat(first,st) or not stat.S_ISREG(first.st_mode):sys.exit(3)
    data=f.read(1048577)
    if len(data)!=st.st_size or st.st_mtime_ns!=os.fstat(fd).st_mtime_ns or not os.path.samestat(st,p.lstat()):sys.exit(4)
    sys.stdout.buffer.write(data)
""",folder/name,stdout=subprocess.PIPE)
        data=result.stdout
        if not data:
            need(not (live or arm) and not (out/name).exists(),"missing trial evidence")
            continue
        if name.endswith(".json"):
            need(json.loads(data)["attempt"]==trial,"wrong trial")
        else:
            need(data.startswith(b"\x89PNG\r\n\x1a\n"),"missing PNG header")
        if (out/name).exists():
            need(not arm and (not live or name=="writer-arm.json") and name in common and (out/name).read_bytes()==data,"live receipt changed")
        else:
            with (out/name).open("xb") as receipt: receipt.write(data)


def allocation(cut):
    # Read the mounted trial's space-info accounting, never another volume's.
    # Separate counters are a prerequisite, not evidence of an allocator refusal.
    start_ns = time.monotonic_ns()
    data_root = Path("/sys/fs/btrfs") / fsid / "allocation"
    need(output("findmnt","-nro","FSTYPE","-T",state)=="btrfs" and
         output("findmnt","-nro","SOURCE","-T",state)==loop and
         output("sudo","-n","losetup","-ln","-O","BACK-FILE",loop)==str(image) and
         output("sudo","-n","blkid","-p","-s","UUID","-o","value",loop)==fsid,
         "trial storage changed")
    def counter(name):
        value=(data_root/name).read_text(encoding="ascii").strip()
        need(re.fullmatch("[0-9]+",value),"invalid space counter")
        return int(value)
    groups={}
    for group,kind in (("data",1),("metadata",4)):
        counters={field:counter(group+"/"+field) for field in
                  ("flags","total_bytes","bytes_used","bytes_reserved","bytes_pinned",
                   "bytes_may_use","bytes_readonly","disk_total","disk_used")}
        need(counters["flags"]&7==kind and counters["total_bytes"]>0,
             "separate data and metadata groups required")
        groups[group]=counters
    record("allocation-"+cut+".json",dict(attempt=trial,revision=head,cut=cut,
           fsid=fsid,loop=loop,stateDev=str(state.stat().st_dev),groups=groups,
           reserveSize=counter("global_rsv_size"),reserved=counter("global_rsv_reserved"),
           begin=start_ns,end=time.monotonic_ns()))

def reservation_build():
    # Run before the checkout is handed to the fixture. Identity only:
    # neither a producer allowlist nor evidence that a data check succeeded.
    release=os.uname().release
    need(re.fullmatch(r"[A-Za-z0-9.+_-]{1,96}",release),"unrecognized kernel release")
    def field(path,limit):
        try:
            with Path(path).open("rb") as stream:
                data=stream.read(limit+1)
            return data if 0<len(data)<=limit else None
        except OSError:
            return None
    def digest(data):
        return hashlib.sha256(data).hexdigest() if data else None
    def note(data):
        # GNU ELF build-id, x86-64 little endian. Never export other notes.
        if not data: return None
        offset=0
        while offset+12<=len(data):
            namesz,descsz,kind=(int.from_bytes(data[offset+i:offset+i+4],"little")
                               for i in (0,4,8))
            name=offset+12
            desc=name+((namesz+3)&~3)
            if desc+descsz>len(data): return None
            if kind==3 and data[name:name+namesz]==b"GNU\0" and descsz in (16,20,32):
                return data[desc:desc+descsz].hex()
            offset=desc+((descsz+3)&~3)
        return None
    signature=field("/proc/version_signature",256)
    match=re.fullmatch(rb"Ubuntu ([0-9][a-zA-Z0-9.~+_-]+) ([0-9][a-zA-Z0-9.~+_-]+)\s*",signature or b"")
    return dict(release=release,ubuntuBuild=match[1].decode("ascii") if match else None,
        upstream=match[2].decode("ascii") if match else None,
        kernelBuildId=note(field("/sys/kernel/notes",65536)),
        btrfsBuildId=note(field("/sys/module/btrfs/notes/.note.gnu.build-id",256)),
        btrfsBtfHash=digest(field("/sys/kernel/btf/btrfs",4194304)))

def reservation_format():
    # Read just the kernel's public event field description. Do not enable a
    # trace, read trace buffers, change permissions or assume producer semantics.
    fmt="/sys/kernel/tracing/events/btrfs/btrfs_space_reservation/format"
    result=subprocess.run(["sudo","-n","cat",fmt],stdout=subprocess.PIPE,
                          stderr=subprocess.DEVNULL,timeout=5)
    fields={}
    if result.returncode==0:
        for line in result.stdout.decode("ascii",errors="replace").splitlines():
            m=re.search(r"field:([^;]+);[ \t]*offset:([0-9]+);[ \t]*size:([0-9]+);[ \t]*signed:([01]);",line)
            if m:
                field=re.search(r"\b(fsid|type|val|bytes|reserve)(?:\[\d+\])?$",m[1])
                if field:
                    fields[field[1]]=[int(v) for v in m.groups()[1:]]
    record("reservation-format.json",dict(attempt=trial,kernel=os.uname().release,
        formatHash=hashlib.sha256(result.stdout).hexdigest() if fields else None,
        fields=fields,build=reservation_build(),enabledByTrial=False,producerVerified=False))

def verify_store():
    # All chat processes have stopped. Read metadata only, under the fixture UID.
    result=as_user("/usr/bin/python3","-I","-S","-c",r"""
import os,stat,sys,pathlib,json
state=pathlib.Path(sys.argv[1])
db,=state.glob("*/state/agents/qa/agent/openclaw-agent.sqlite")
if db.resolve(strict=True)!=db: sys.exit(2)
with os.fdopen(os.open(db,os.O_RDONLY|os.O_NOFOLLOW|os.O_NONBLOCK),"rb") as f:
    st=os.fstat(f.fileno())
    if not (stat.S_ISREG(st.st_mode) and st.st_size>0 and st.st_nlink==1 and
            st.st_dev==state.stat().st_dev and os.path.samestat(db.lstat(),st)): sys.exit(3)
    print(json.dumps({"mainFile":str(st.st_dev)+":"+str(st.st_ino),"bytes":st.st_size}))
""",state,stdout=subprocess.PIPE)
    seen=json.loads(result.stdout)
    source=(out/"observation.json").read_bytes()
    observed=json.loads(source)
    need(set(seen)=={"mainFile","bytes"} and type(seen["bytes"]) is int and seen["bytes"]>0
         and re.fullmatch(r"[0-9]+:[0-9]+",seen["mainFile"]) and
         seen["mainFile"]==observed["mainFile"]==observed["read"]["mainFile"] and
         observed["attempt"]==trial and observed["pin"]==head,"unbound post-close database")
    record("store-after-close.json",dict(**seen,attempt=trial,fsid=fsid,
           observationSha256=hashlib.sha256(source).hexdigest()))

# Read-only observation: run as the isolated chat UID, not root. No file content,
# paths, environment variables or process command lines in the retained packet.
def observe_live_store(pid, main_file, observation_sha, writer=None):
    need(type(pid) is int and 1 < pid < 1<<22 and unit == user+"-chat", "live owner")
    service = unit+".service"
    cgroup = output("systemctl","show",service,"--property=ControlGroup","--value")
    need(cgroup=="/system.slice/"+service and
         output("systemctl","is-active",service)=="active","unexpected chat service")
    started = time.monotonic_ns()
    result=as_user("/usr/bin/python3","-I","-S","-c",r"""
import os, stat, sys, json, select
from pathlib import Path
pid=int(sys.argv[1])
cg,expected,node,state,task,born=sys.argv[2:]
proc=Path("/proc")/str(pid)
def require(b):
    if not b: raise SystemExit("live file identity not established")
def owner():
    require(proc.stat().st_uid==os.getuid() and os.getuid()!=0)
    require((proc/"cgroup").read_text().splitlines()==["0::"+cg])
    require(os.path.samefile(proc/"exe",node))
    require(os.path.samefile(proc/"ns/time", "/proc/self/ns/time"))
    return int((proc/"stat").read_text().rsplit(")",1)[1].split()[19])
# Require the original task to survive the whole sample, including both
# file descriptor inventories. An absent descriptor is unknown, not a hit.
require(proc.stat().st_uid==os.getuid())
handle=os.pidfd_open(pid)
poll=select.poll()
poll.register(handle, select.POLLIN)
birth=owner()
def task_owner():
    if not task: return {}
    tid=int(task)
    require(1<tid<1<<22)
    t=proc/"task"/task
    require(t.stat().st_uid==os.getuid() and
            (t/"cgroup").read_text().splitlines()==["0::"+cg] and
            all(os.path.samefile(t/"ns"/n,proc/"ns"/n) for n in ("time","pid","mnt")))
    row=(t/"stat").read_text()
    require(int(row.split(" ",1)[0])==tid and row.rsplit(")",1)[1].split()[19]==born)
    return dict(tid=tid,taskBirth=born)
worker=task_owner()
root=Path(state)
main,=root.glob("*/state/agents/qa/agent/openclaw-agent.sqlite")
require(main.resolve(strict=True)==main)
fd=os.open(main,os.O_RDONLY|os.O_NOFOLLOW|os.O_NONBLOCK)
st=os.fstat(fd)
require(stat.S_ISREG(st.st_mode) and st.st_nlink==1 and st.st_dev==root.stat().st_dev)
in_service=proc/"root"/main.relative_to("/")
require(os.path.samestat(st,in_service.stat()))
actual=str(st.st_dev)+":"+str(st.st_ino)
require(actual==expected)
def opened():
    matches=set()
    for f in (proc/"fd").iterdir():
        try:
            if os.readlink(f)!=str(main): continue
            if not os.path.samestat(st,f.stat()): continue
            flags,=[int(l.split()[1],8) for l in (proc/"fdinfo"/f.name).read_text().splitlines() if l.startswith("flags:")]
            if flags & os.O_ACCMODE == os.O_RDWR and os.path.samestat(st,f.stat()):
                matches.add(int(f.name))
        except FileNotFoundError: continue
    return matches
common=opened() & opened()
require(common and birth==owner() and os.path.samestat(st,main.lstat()) and os.path.samestat(st,in_service.stat()) and not poll.poll(0))
names={k:os.readlink(proc/"ns"/ns) for k,ns in (("pidNs","pid"),("mountNs","mnt"))}
boot=Path("/proc/sys/kernel/random/boot_id").read_text().strip()
require(not poll.poll(0) and owner()==birth and worker==task_owner())
print(json.dumps(dict(pid=pid,startTicks=str(birth),mainFile=actual,writeHandles=len(common),boot=boot,**worker,**names)))
""",str(pid),cgroup,main_file,str(node),state,str(writer["tid"]) if writer else "",
        writer["taskBirth"] if writer else "",stdout=subprocess.PIPE,timeout=5)
    seen=json.loads(result.stdout)
    if writer:
        need(all(seen[k]==writer[k] for k in ("tid","taskBirth","boot","pidNs","mountNs")) and
             seen["startTicks"]==writer["processBirth"],"writer task changed")
    need(set(seen)==({"pid","startTicks","mainFile","writeHandles","pidNs","mountNs","boot"} |
                     ({"tid","taskBirth"} if writer else set())) and
         seen["pid"]==pid and seen["mainFile"]==main_file and
         type(seen["startTicks"]) is str and re.fullmatch(r"[1-9][0-9]*",seen["startTicks"]) and
         type(seen["writeHandles"]) is int and seen["writeHandles"]>0,
         "unbound live file")
    return dict(**seen,attempt=trial,revision=head,fsid=fsid,begin=started,
                end=time.monotonic_ns(),observationSha256=observation_sha)


def nominate_live(report,challenge,observation_sha,until):
    # Use the supervisor checkout, not the service's writable build tree.
    # Report paths, callbacks, and executable capabilities never cross this boundary.
    import base64
    selector=qa/"healthy-storage-nomination.ts"
    planner=qa/"lineage-planner.ts"
    planner_sha="0c880d68b2b96dd5d143df6f167de2e80a1a804c943b084797370b3ebfc74501"
    for path,expected in ((selector,pins[str(selector)]),(planner,planner_sha)):
        need(path.resolve(strict=True)==Path.cwd()/path and sha(path)==expected,"selection source drift")
    def encode(path):
        raw=path.read_bytes()
        need(0<len(raw)<=1048576,"selection input length")
        return base64.b64encode(raw).decode("ascii")
    members={f:encode(out/f) for f in ("live-ready.json","observation.json","writer-arm.json",
                                       "store-live.json","storage.json")}
    report_hash=sha(report)
    value=encode(report)
    # Only a main-file writer can be considered by this driver. This catalog is
    # not a claim that the store was on the successful path, nor an offer of pressure.
    eligible=[dict(id="inspect-main-writer",member="store/sqlite-main")]
    before=time.monotonic_ns()
    need(before<until,"late selection")
    checked=dict(trial=trial,revision=head,reportSha256=report_hash,readySha256=challenge,
                 observationSha256=observation_sha,supervisorNowNs=str(before))
    glue="""import {readFileSync} from 'node:fs';
if(process.version!=='v24.24.0') throw Error('node pin');
const {planStorageInspection}=await import(process.argv[1]);
const {pins,report,members,eligible}=JSON.parse(readFileSync(0,'utf8'));
const bytes=value=>Buffer.from(value,'base64');
const {result,planner}=planStorageInspection({pins,report:bytes(report),members:Object.fromEntries(
  Object.entries(members).map(([k,v])=>[k,bytes(v)]))},eligible);
const choice=JSON.stringify(result), audit=JSON.stringify(planner);
if(Buffer.byteLength(choice)>16384 || Buffer.byteLength(audit)>1048576) throw Error('selection size');
process.stdout.write(choice+'\\n'+audit);"""
    data=json.dumps(dict(pins=checked,report=value,members=members,eligible=eligible)).encode()
    answer=call(node,"--input-type=module","-e",glue,selector.resolve().as_uri(),env={},
                input=data,stdout=subprocess.PIPE,stderr=subprocess.DEVNULL,timeout=4)
    after=time.monotonic_ns()
    choice,separator,audit=answer.stdout.partition(b"\n")
    need(before<=after<until and sha(report)==report_hash and
         sha(out/"live-ready.json")==challenge and sha(out/"observation.json")==observation_sha and
         separator and 0<len(choice)<=16384 and 0<len(audit)<=1048576,"late or changed selection")
    result=json.loads(choice)
    need(set(result)=={"decision","admittedMenu","nomination"} and
         result["decision"]=="INSPECTED_CLOSE" and result["admittedMenu"]==[],"unexpected intervention")
    chosen=result["nomination"]
    plan=json.loads(audit)
    need((chosen is None and plan is None) or
         (isinstance(chosen,dict) and isinstance(plan,dict) and plan["winner"]==chosen["choice"] and
          [x["id"] for x in plan["input"]["menu"]]==[plan["winner"]] and
          [r["id"] for r in plan["ranks"]]==[plan["winner"]] and
          plan["supportRefs"]==chosen["supportRefs"]),"unbound planner receipt")
    record("healthy-nomination.json",dict(pins=checked,selectorSha256=pins[str(selector)],
           endedNs=str(after),eligible=eligible,result=result))
    need(chosen and chosen["report"]==report_hash and chosen["ready"]==challenge and
         chosen["observation"]==observation_sha and
         dict(id=chosen["choice"],member=chosen["cut"]) in eligible,"missing bound nomination")
    raw=json.dumps(chosen,sort_keys=True,separators=(",",":"),ensure_ascii=True,allow_nan=False).encode("ascii")
    need(0<len(raw)<=2816,"nomination exceeds private frame")
    payload=base64.urlsafe_b64encode(raw).rstrip(b"=")
    selection_sha=sha(out/"healthy-nomination.json")
    record("healthy-planner.json",dict(schema="cc-healthy-planner-v1",pins=checked,
           influence="not-demonstrated",
           selectorSha256=pins[str(selector)],plannerSha256=planner_sha,eligible=eligible,
           nominationSha256=selection_sha,plan=plan))
    return report_hash,selection_sha,payload


def before_send(line,started):
    match=re.fullmatch(rb"CC_WRITER_READY_V1 ([a-f0-9]{64})",line)
    need(match and time.monotonic()<started+160,"no valid writer cut")
    capture(arm=True)
    path=out/"writer-arm.json"
    digest=match[1].decode("ascii")
    need(sha(path)==digest,"pre-send receipt drift")
    w=json.loads(path.read_bytes())
    need(w["attempt"]==trial and w["pin"]==head and w["finalWord"]==0 and
         type(w["tid"]) is int and 1<w["tid"]<1<<22 and
         all(re.fullmatch("[1-9][0-9]{0,19}",w[k]) for k in
             ("processBirth","taskBirth","armDeadlineNs","armedNs")) and
         re.fullmatch(r"[1-9][0-9]*:[1-9][0-9]*",w["mainFile"]) and
         w["mainFile"].split(":")[0]==str(state.stat().st_dev) and
         int(w["armedNs"])<=time.monotonic_ns()<int(w["armDeadlineNs"]),
         "unconfirmed writer task before click")
    seen=observe_live_store(w["pid"],w["mainFile"],None,w)
    need(int(w["armedNs"])<=seen["begin"]<=seen["end"]<int(w["armDeadlineNs"]) and
         sha(path)==digest,"late or changed writer cut")
    del seen["observationSha256"]
    record("store-before-send.json",dict(**seen,armSha256=digest,source=w["source"],
           readySlot=w["readySlot"],routeSlot=w["routeSlot"],prefix=w["prefix"]))
    need(time.monotonic_ns()<int(w["armDeadlineNs"]),"writer proof too late")
    return b"CC_WRITER_VERIFIED_V1 "+match[1]+b"\n"


def live_check(line,started):
    join=re.fullmatch(rb"CC_HEALTHY_LIVE_READY_V1 ([a-f0-9]{64})",line)
    need(join and time.monotonic()<started+160,"live checkpoint unavailable")
    challenge=join[1].decode("ascii")
    capture(live=True)
    ready=out/"live-ready.json"
    need(sha(ready)==challenge,"live-ready bytes differ")
    digest=sha(out/"observation.json")
    live=json.loads(ready.read_bytes())
    observed=json.loads((out/"observation.json").read_bytes())
    need(live["attempt"]==observed["attempt"]==trial and
         live["observationSha256"]==digest and observed["pin"]==head and
         live["uid"]==int(output("id","-u",user)) and live["pid"]==observed["pid"] and observed["stateDev"]==str(state.stat().st_dev) and
         re.fullmatch(r"[0-9]+:[0-9]+",observed["mainFile"]),"live observation binding")
    w=json.loads((out/"writer-arm.json").read_bytes())
    early=json.loads((out/"store-before-send.json").read_bytes())
    writer=observed["answerWriter"]
    ready_row=writer["rows"][w["readySlot"]]
    need(early["armSha256"]==writer["armSha256"]==sha(out/"writer-arm.json") and
         early["end"]<int(writer["sendStartNs"]) and ready_row["kind"]=="ready" and
         all(early[k]==ready_row[k]==w[k] for k in ("pid","tid","taskBirth","source","boot","pidNs","mountNs")) and
         early["startTicks"]==ready_row["processBirth"]==w["processBirth"],"pre-click writer not corroborated")
    seen=observe_live_store(observed["pid"],observed["mainFile"],digest,w)
    need(all(early[k]==seen[k] for k in ("pid","tid","taskBirth","boot","pidNs","mountNs","startTicks",
                                         "mainFile","fsid","revision","attempt")),"writer changed after Send")
    need(live["opening"]["startTicks"]==seen["startTicks"],"Gateway changed")
    allocation("live")
    record("store-live.json",{**seen,"readySha256":challenge})
    call("/usr/bin/python3","-I","-S",qa/"healthy-readback.py",out,"--live","--writer",timeout=7)
    report=out/"healthy-live-known-cuts.json"
    result=json.loads(report.read_bytes())
    need(result["missingJoins"]==[] and result["admittedMenu"]==[] and
         result["structure"]["scope"]=="known-only" and result["trial"]==trial and
         result["commit"]==head and result["membersSha256"]["observation.json"]==digest,
         "unverified live selection")
    selection_hash,selection_sha,payload=nominate_live(report,challenge,digest,int(live["untilNs"]))
    need(sha(report)==selection_hash and time.monotonic_ns()<int(live["untilNs"]) and
         output("systemctl","is-active",unit+".service")=="active","live checkpoint expired")
    need(seen["fsid"]==fsid,"changed supervisor FSID")
    frame=("CC_HEALTHY_LIVE_DECISION_V2 "+challenge+" INSPECTED_CLOSE "+selection_hash+" "+
           selection_sha+" "+fsid+" ").encode("ascii")+payload+b"\n"
    need(0<len(frame)<=4096,"supervisor frame exceeds cap")
    return frame


def supervise_chat(action,budget):
    # stdout is only a wakeup and a digest. The job must own the inputs and
    # compute the decision independently; stdout never supplies a command.
    import selectors
    started=time.monotonic()
    end=started+budget+10
    data=bytearray()
    raised=None
    released=False
    with subprocess.Popen(action,stdin=subprocess.PIPE,stdout=subprocess.PIPE,
                          stderr=subprocess.DEVNULL,bufsize=0) as child:
        try:
            fd=child.stdin.fileno()
            need(os.fpathconf(fd,"PC_PIPE_BUF")>=4096,"bounded atomic decision pipe unavailable")
            os.set_blocking(fd,False)
            with selectors.DefaultSelector() as wait:
                wait.register(child.stdout,selectors.EVENT_READ)
                scan=0
                arm_seen=False
                while True:
                    due=end-time.monotonic()
                    need(due>0 and wait.select(due),"chat supervisor deadline")
                    chunk=os.read(child.stdout.fileno(),8192)
                    if not chunk: break
                    data.extend(chunk)
                    need(len(data)<=1048576,"chat output limit")
                    while (k:=data.find(b"\n",scan))!=-1:
                        line=bytes(data[scan:k])
                        scan=k+1
                        if line.startswith(b"CC_WRITER_READY_V1 "):
                            need(not arm_seen and not released and raised is None,"duplicate writer cut")
                            arm_seen=True
                            try:
                                reply=before_send(line,started)
                                need(time.monotonic()<started+160 and child.poll() is None and
                                     os.write(fd,reply)==len(reply),"unconfirmed pre-send response")
                            except (Exception,SystemExit) as exc:
                                if isinstance(exc,SystemExit) and exc.code=="interrupted":raise
                                raised=exc
                                child.stdin.close()
                            continue
                        if not line.startswith(b"CC_HEALTHY_LIVE_READY_V1 "):continue
                        need(arm_seen,"missing pre-click writer binding")
                        need(not released and raised is None,"duplicate live boundary")
                        try:
                            reply=live_check(line,started)
                            need(time.monotonic()<started+160 and child.poll() is None,
                                 "late live checkpoint")
                            need(os.write(fd,reply)==len(reply),"short supervisor reply")
                            released=True
                        except Exception as exc:
                            raised=exc
                        except SystemExit as exc:
                            if exc.code=="interrupted": raise
                            raised=exc
                        finally:
                            child.stdin.close()
            status=child.wait(timeout=max(.1,end-time.monotonic()))
        finally:
            # If the local client must stop, the outer finally still explicitly
            # stops/joins the service. A client exit alone is not proof of join.
            if child.poll() is None:
                child.kill()
                child.wait(timeout=4)
    if raised is not None:
        record("live-stop.json",dict(attempt=trial,stop=True,phase="live-check"))
    return subprocess.CompletedProcess(action,status if status else (0 if released and raised is None else 2),bytes(data))


def cancel(*_):
    raise SystemExit("interrupted")
signal.signal(signal.SIGTERM,cancel)
signal.signal(signal.SIGINT,cancel)
try:
    phase("platform")
    need(env.get("ImageOS")=="ubuntu24","unexpected hosted image")
    need(Path("/run/systemd/system").is_dir() and os.uname().machine=="x86_64","unsupported OS")
    need(shutil.disk_usage("/var/lib").free>10*1024**3 and
         int(re.search(r"MemAvailable:\s+(\d+)",Path("/proc/meminfo").read_text())[1])>10500000,"headroom")
    if not shutil.which("mkfs.btrfs"):
        root("apt-get","-o","Acquire::Retries=1","update","-qq",timeout=90)
        root("apt-get","install","-y","--no-install-recommends","--no-remove","btrfs-progs",timeout=60)
    root("modprobe","btrfs")
    need("--expand-environment" in output("systemd-run","--help"),"systemd-run controls")
    root("useradd","--system","--user-group","--no-create-home","--home-dir",home,"--shell","/usr/sbin/nologin",user)
    need(output("id","-Gn",user)==user, "unexpected group")
    root("mkdir","-m","755",base)
    made=True
    root("mkdir","-m","700",ram,state)
    root("mkdir","-m","755",home,evidence)
    root("mount","-t","tmpfs","-o","size=2112M,noswap,mode=0700,nosuid,nodev,noexec","cc-ram",ram)
    root("fallocate","-l","2147483648",image)
    loop=output("sudo","-n","losetup","--find","--show",image)
    need(re.fullmatch(r"/dev/loop\d+",loop) and output("sudo","-n","losetup","-ln","-O","BACK-FILE",loop)==str(image)
         and output("sudo","-n","blockdev","--getsize64",loop)=="2147483648","wrong backing")
    root("mkfs.btrfs","-K","-q",loop)
    root("mount","-t","btrfs","-o","nodev,nosuid,noexec",loop,state)
    need(output("findmnt","-nro","FSTYPE","-T",state)=="btrfs" and output("findmnt","-nro","SOURCE","-T",state)==loop
         and state.stat().st_dev!=evidence.stat().st_dev,"placement")
    fsid=output("sudo","-n","blkid","-p","-s","UUID","-o","value",loop)
    need(re.fullmatch("[0-9a-f-]{36}",fsid) and output("findmnt","-nro","FSTYPE","-T",ram)=="tmpfs","missing fsid or backing")
    record("storage.json",dict(loop=loop,fsid=fsid,
           stateDev=str(state.stat().st_dev),evidenceDev=str(evidence.stat().st_dev),bytes=2147483648,
           backing="tmpfs",free=shutil.disk_usage(state).free))
    allocation("initial")
    reservation_format()
    root("chown",user+":"+user,state,home,evidence)
    root("chmod","700",state)
    root("chmod","755",home,evidence)
    # Transfer tracked bytes only; no runner HOME, Git metadata or checkout credentials.
    root("-u",user,"mkdir","-m","755",repo)
    with subprocess.Popen(["git","archive","--format=tar",head],stdout=subprocess.PIPE) as archive:
        root("-u",user,"tar","-xf","-","-C",repo,stdin=archive.stdout,timeout=100)
        need(archive.wait(timeout=10)==0,"source export")
    def verify():
        for name,digest in pins.items():
            p=repo/name
            need(owned_digest(p)==digest,"input drift")
    verify()
    # Use the hosted image's packaged Chrome with its OS sandbox policy.
    # Do not change user namespace restrictions or install a fallback browser.
    chrome=Path("/opt/google/chrome/chrome")
    phase("chrome-package")
    pkg="google-chrome-stable"
    need(output("dpkg-query","-W","-f=${Status}",pkg)=="install ok installed","Chrome not installed")
    version=output("dpkg-query","-W","-f=${Version}",pkg)
    need(re.fullmatch(r"[0-9]+(?:\.[0-9]+){3}-[0-9]+",version),"Chrome package version")
    need(str(chrome) in output("dpkg-query","-L",pkg).splitlines(),"unpackaged Chrome path")
    # The trusted OS image supplies the package database. Use dpkg's checksum
    # for installed-file consistency, not as a signature or a publisher identity.
    sums=Path(output("dpkg-query","--control-path",pkg,"md5sums"))
    need(sums.parent==Path("/var/lib/dpkg/info") and sums.resolve(strict=True)==sums
         and stat.S_ISREG(sums.lstat().st_mode),"Chrome package metadata")
    for item in (sums,*sums.parents):
        meta=item.lstat()
        need(meta.st_uid==0 and not meta.st_mode & 0o022,"writable package metadata")
    expected=[line[:32] for line in sums.read_text().splitlines() if line[32:]=="  "+str(chrome)[1:]]
    need(len(expected)==1 and re.fullmatch("[0-9a-f]{32}",expected[0]),"Chrome package checksum")
    protected=(Path("/opt"),Path("/opt/google"),chrome.parent,chrome)
    def inspect_chrome():
        stats=[p.lstat() for p in protected]
        need(all(stat.S_ISDIR(s.st_mode) for s in stats[:-1]) and
             chrome.resolve(strict=True)==chrome and stat.S_ISREG(stats[-1].st_mode)
             and stats[-1].st_nlink==1,"unexpected Chrome path")
        need(all(s.st_uid==0 for s in stats),"Chrome path not root-owned")
        need(os.access(chrome,os.X_OK),"Chrome not executable")
        return [(s.st_dev,s.st_ino,stat.S_IMODE(s.st_mode)) for s in stats]
    def checked_payload(identity):
        with chrome.open("rb") as fd:
            def stamp():
                st=os.fstat(fd.fileno())
                need((st.st_dev,st.st_ino,stat.S_IMODE(st.st_mode))==identity
                     and st.st_uid==0 and stat.S_ISREG(st.st_mode) and st.st_nlink==1,"Chrome file changed")
                return st.st_size,st.st_mtime_ns,st.st_ctime_ns
            initial=stamp()
            package_sum=hashlib.md5(usedforsecurity=False)
            digest=hashlib.sha256()
            while block:=fd.read(1048576):
                package_sum.update(block)
                digest.update(block)
            need(stamp()==initial and package_sum.hexdigest()==expected[0],"Chrome package mismatch")
            return digest.hexdigest()
    before=inspect_chrome()
    shell_digest=checked_payload(before[-1])
    # The hosted image applies 0777 under /opt. Remove only group/other
    # write, top-down on the exact root-owned objects checked above.
    if any(mode & 0o022 for _,_,mode in before):
        root("/usr/bin/python3","-I","-S","-c",r"""
import os,stat,json,sys
previous=json.loads(sys.argv[1])
parent=os.open("/",os.O_RDONLY|os.O_DIRECTORY)
for i,name in enumerate(("opt","google","chrome","chrome")):
    fd=os.open(name,os.O_RDONLY|os.O_NOFOLLOW|os.O_NONBLOCK|(os.O_DIRECTORY if i<3 else 0),dir_fd=parent)
    st=os.fstat(fd)
    if st.st_uid!=0 or [st.st_dev,st.st_ino,stat.S_IMODE(st.st_mode)]!=previous[i]:
        sys.exit("Chrome object changed")
    if i==3 and (not stat.S_ISREG(st.st_mode) or st.st_nlink!=1):
        sys.exit("Chrome file type changed")
    if st.st_mode & 0o022:
        os.fchmod(fd,stat.S_IMODE(st.st_mode) & ~0o022)
    os.close(parent)
    parent=fd
os.close(parent)
""",json.dumps(before))
    after=[(dev,ino,mode & ~0o022) for dev,ino,mode in before]
    def verify_chrome():
        need(inspect_chrome()==after and checked_payload(after[-1])==shell_digest
             and inspect_chrome()==after,"Chrome identity, mode or contents changed")
    verify_chrome()
    record("browser.json",dict(channel="chrome",package=pkg,version=version,sandbox=True,
           sha256=shell_digest,packageMatched=True,originalModes=[s[2] for s in before],
           protectedModes=[s[2] for s in after]))
    # Bootstrap the locked Playwright driver before the workspace install.
    smoke=home/"smoke"
    root("-u",user,"mkdir",smoke)
    root("-u",user,"cp",repo/qa/"healthy-browser.mjs",smoke/"smoke.mjs")
    success("browser-install",120,["/bin/bash","-euc",r"""
      mkdir -p node_modules/playwright-core
      curl --retry 1 -fsSL --max-time 40 https://registry.npmjs.org/playwright-core/-/playwright-core-1.64.1.tgz -o pw.tgz
      test "$(openssl dgst -sha512 -binary pw.tgz | openssl base64 -A)" = 'BC4s8y6SEVA6Q1rSxZTto8hI1KUI3xXlHGZgvGqP4IqPdI/a6FX9H29IDNz7vKo9l21b6LfYosScPL6M3xxyDQ=='
      tar -xzf pw.tgz --strip-components=1 -C node_modules/playwright-core
    """],isolated=False,cwd=smoke)
    def browser_check(name,cwd,args):
        verify_chrome()
        result=stage(name,35,args,cwd=cwd)
        label=(result.stdout or b"").strip()
        if result.returncode or label!=b"ok":
            if re.fullmatch(rb"[a-z-]{1,20}:[a-z-]{1,30}",label):
                phase(label.decode())
            raise SystemExit("browser unavailable")
    browser_check("smoke",smoke,[node,"smoke.mjs","core"])
    verify_chrome()
    lint_bun = home/"cc-lint-toolchain"/"bin"/"bun"
    lint_pin = Path("scripts/lib/openclaw-bun.json")
    lint_stage = Path("scripts/stage-openclaw-bun.sh")
    for path in (lint_pin,lint_stage):
        pins[str(path)] = sha(path)
    lint_bun_sha = json.loads(lint_pin.read_bytes())["artifacts"]["linux-x64"]["executableSha256"]
    need(re.fullmatch("[a-f0-9]{64}",lint_bun_sha),"invalid pinned lint tool digest")
    verify()
    success("dependencies",480,["/bin/bash","-euc",r"""
      mkdir -p "$HOME/bin"
      corepack enable --install-directory "$HOME/bin"
      export PATH="$HOME/bin:$PATH"
      OPENCLAW_BUN_CACHE_ROOT="$HOME/.cache/cc-lint-release" /bin/bash scripts/stage-openclaw-bun.sh "$HOME/cc-lint-toolchain" linux x64
      pnpm install --frozen-lockfile
    """],isolated=False)
    browser_check("load",repo,[node,"--import","./scripts/tsx.mjs",str(qa/"healthy-browser.mjs")])
    suites={"scripts/qa/chaos-claw/original-post-transport.test.ts":{"count":20,"sha256":"1d25e465f32751ad36beff79a3bca6c31bd866aa0caf7b9ce88bac7072b9096f","titles":[]},"scripts/qa/chaos-claw/storage-answer-commits.test.ts":{"count":16,"sha256":"1a585a903bc99ad99e2fe15e6604c8c3caef7fa1cbc9fe63ee58757c16e92441","titles":[]},"scripts/qa/chaos-claw/storage-control-evidence.test.ts":{"count":7,"sha256":"fd3de6b11c072488bf8ae8fa72961639745a7b1d0777892b8b123374df095c0f","titles":[]},"scripts/qa/chaos-claw/storage-driver.test.ts":{"count":26,"sha256":"70b4eb343080357b7d38259fa12c4e563384d98633ca3ac76caebe86319d45a4","titles":[]},"scripts/qa/chaos-claw/storage-fresh-reader.test.ts":{"count":6,"sha256":"531a884294254d054e35d436d9dc7ac5a5bf3a712fdcc98bc336e401caf53869","titles":[]},"scripts/qa/chaos-claw/storage-gateway-link.test.ts":{"count":11,"sha256":"5db8bf5ceec290ab0f7497765974ab1271736a2bd5a7ececaf6fdc9c3d6d8e37","titles":[]},"scripts/qa/chaos-claw/storage-input-binding.test.ts":{"count":47,"sha256":"643dd0c3b84e51115e091c413269ef2a7f4f70fa3a150b73243a2719fc3b824b","titles":[]},"scripts/qa/chaos-claw/storage-io-native.test.ts":{"count":24,"sha256":"ab9668c75f3cc7995cbfd4d349967ba80bb8e84a2a51f0f0091b6e8fc5154950","titles":[]},"scripts/qa/chaos-claw/storage-records.test.ts":{"count":18,"sha256":"6ce36586c5415a3d6504d5cad9282053458beb3af3fbf8e53acb67bc0961da38","titles":[]},"scripts/qa/chaos-claw/writer-witness-actor.test.ts":{"count":13,"sha256":"b91828d8d01cabd9310bb1a1c5f52e54e62bde4f9aab78629dbf0a86a060f028","titles":[]},"scripts/qa/chaos-claw/writer-witness-sink.test.ts":{"count":4,"sha256":"b28c0817568f9de805d9d878195f283a04806e9f47bb8fb3da426453a6c12575","titles":[]},"scripts/qa/chaos-claw/mounted-chat.test.ts":{"count":9,"sha256":"bda2019e2f7273298c7b02c24ac70fa9d892846a41c269ed31294c360b3e5e44","titles":[]},"scripts/qa/chaos-claw/storage-admission.test.ts":{"count":15,"sha256":"5960450236e0ce86bf295180bf35f94b16ddf25c312422c695ae7bcd6193d2c2","titles":[]},"scripts/qa/chaos-claw/storage-io.test.ts":{"count":29,"sha256":"6ca20257fc97fa92c2bb877037520542253903530ea36b7b83727ea9af4c22c0","titles":[]},"scripts/qa/chaos-claw/storage-outcome.test.ts":{"count":115,"sha256":"f9301a80dff8ca84ee80ec8e6f29e3187268ff2acd3b9aab11275d4d598f2ec4","titles":["recognizes transferred input custody, not a missing stage row","K01 admitted input missing","K02 wire final without answer","K03 second accepted ID","K04 displayed final then fresh absence then visible commit","K05 different read label, same transaction","K05 same store, wrong branch","K06 authoritative empty","K06 lost committed control","K07 final R without admitted input","K07 answer without R lifecycle success","K07 idle and no fresh read","K08 unrelated SQLITE_FULL","K08 wrong write despite same run","K09 control lacks visible final","K09 receiver reset","K10 late callback erases unsent R","K10 categorical no-effect copy","K10 unconditional retry advice","normalized status is not raw admission","wrong committed tool result","M in envelope differs from receiver","tool envelope has no M","wrong actual tool call","same digest but different captured envelope","missing append identity","neighbor event in same session/command","F stage receipt is not transcript ancestry","missing exact event lookup","wrong K:user despite correct run and body","data-only flags","mixed flags","same name but wrong emitter ABI","another filesystem","stop requested but not joined","safety stop","deadline releases are not successful releases","wrong activation receipt","ACK precedes the confirmed stop","overlapping decision/ACK with no causal link","failure response despite matching M","changed body despite matching M","old stop-after-failure ordering","capacity freed when stopping generator","capacity relief before the selected error","call_id component alone is not T","guest copied the same I/O label","deferred writeback lacks kernel linkage","I/O link belongs to another failure","overlap is not proof of order","changed mount","aborted frame alone","does not infer usable data capacity from a metadata error or a nonempty sample","can recover on R without resolving F","reads the actual event ID, receiver ID out:1 and active lineage true","reads the actual event ID, receiver ID wrong-M and active lineage true","reads the actual event ID, receiver ID out:1 and active lineage false","relates return undefined to actual guarded append and fresh row","relates return f to actual guarded append and fresh row","cannot repair a foreign preexisting run by overwriting it","refuses inconsistent pre-guard already-bound hash relation","refuses inconsistent pre-guard add-run-id hash relation","rejects equal payloads from different observed occurrences","does not ignore content in actual serialized append","does not ignore result data in actual serialized append","does not ignore sibling metadata in actual serialized append","does not ignore wrong stored run in actual serialized append","does not ignore missing stored run in actual serialized append","leaves item suffix unbound","leaves host bytes unbound","leaves missing worker unbound","leaves missing prediction unbound","retains an independently observed stored run discrepancy","retains an independently observed stored item discrepancy","retains an independently observed stored data discrepancy","retains an independently observed stored sibling discrepancy","cannot establish commit from input key","cannot establish commit from wrong decoded E","cannot establish commit from wrong seq","cannot establish commit from foreign fetch","cannot establish commit from stale read","cannot establish commit from missing digest","cannot establish commit from missing read","activation and ACK can be witnessed without any later writer fault","N01: duplicate reads of the same creation do not count twice","N02: a preview and later positive read alone do not date a commit","accepts an actual causal receipt when the clocks cannot order the write","matches storage only with two observed same-write grants for the sealed demand","metadata alone cannot confirm storage attribution: omitted demand","metadata alone cannot confirm storage attribution: missing original grant","metadata alone cannot confirm storage attribution: missing replay grant","metadata alone cannot confirm storage attribution: missing both grants","refuses a pair with duplicate","refuses a pair with repacked","refuses a pair with input drift","refuses a pair with no cleanup","refuses a pair with no creation","refuses a pair with same VM","refuses a pair with same job","refuses a pair with late seal","refuses a pair with bad signature","refuses a pair with changed materialization","refuses a pair with substituted revision","refuses a pair with both demands substituted","refuses a pair with invalid sealed demand","keeps recovery separate: one cause unknown","keeps recovery separate: both causes unknown","keeps recovery separate: other allocation evidence","accepts a JSZip member with exactly 64 MiB of decoded bytes","rejects a JSZip member that exceeds 64 MiB by one decoded byte","rejects legacy JSZip member error before end","rejects legacy JSZip member close before end","separates a contradicted return from a missing observation","two unobserved returns are not a replay match","retains an observed contradiction even when the two returns match"]},"scripts/qa/chaos-claw/healthy-storage-nomination.test.ts":{"count":11,"sha256":"58f87d52b7f0a00555260e6e5ef7cbcc7ca351d4bc208390f1cc092c4205c941","titles":["nominates from this live checkpoint without authority or a release","changes the nomination when valid support evidence changes with the same eligible choices","closes on a missing member or a substituted READY, observation, or report pin","rejects a different trial or expired healthy checkpoint","rejects missing or inconsistent storage witnesses even when the member bytes are repinned","produces one effect-free handoff for a distinct pending F on the same target","rejects a replayed C request and reuse of a spent release","rejects a substituted writer, generation, inode, FSID or process birth","rejects a different clock, a released acceptance, or a missing pre-ACK observation","refuses a missing or competing eligible singleton rather than choosing by array position","refuses a repinned report whose writer source or generation differs from its sealed rows"]},"scripts/qa/chaos-claw/lineage-simulation.test.ts":{"count":21,"sha256":"007c0df09534f444088dcc74ee9d6dbdcd423a642ecd966230d22f925db82428","titles":["walks the fired derivation once per shared event and excludes decoys and logical aliases","does not accept the anchor alone or incomplete, late, or substituted proof rows","keeps the singleton and joint minimal failures for all eight overlapping-route masks","finds all four cross-route minimal failures with no extras over sixteen disjoint-route masks","agrees with an exhaustive oracle for all 127 nonempty three-message conjunction families","executes a predicted cut, learns its surviving route, and revises the next omission menu","isolates a witnessed support change on a frozen forward decision and observes its actual winner","does not award choice influence for a valid new route that leaves the winner unchanged","certifies only the permitted omission domain and never drops a protected upstream event","retains uncovered masks at a decision or menu limit instead of declaring bounded safety","refuses nonpositive, unknown, cyclic, missing, and duplicate identities without a vacuous proof","recomputes the full run on fresh state and refuses changed inputs, evidence, or termination","rejects a forced legal non-winner even with matching choice and effect labels","protects a retry after EFF but counts it only when it arrives by EOT","shares a permanent outage from onset without erasing an earlier in-flight send or a peer send","refuses ambiguous timed identities, noncausal sends, and ill-defined failure windows","learns two successive surviving cuts and replays their actual derivations after a JSON round trip","rejects a suppressor whose deletion restores delivery under a larger failure set","rejects EFF equal to EOT before admitting a failure domain","allows individual omission at EFF minus one but protects the send at EFF from omission only","retains a sole late delivery as an incomplete baseline and refuses its replay"]},"extensions/qa-channel/src/bus-client.test.ts":{"count":20,"sha256":"021bd962b35fa10cf92ff39c38da37a0217c7a0121a8e3dd1c6c6710e575726e","titles":[]},"extensions/qa-lab/src/lab-server.test.ts":{"count":35,"sha256":"2d9cac84411d5b3549468475ccc3471742f0c769d26a0fb32a046451a236ac66","titles":[]},"extensions/qa-lab/src/storage-reply-hold.test.ts":{"count":6,"sha256":"b2eccf435967721f5a151f0078ecf322ed65eb04f2ea2cf2c0fb444bf9e48be4","titles":[]},"src/infra/sqlite-append-witness.test.ts":{"count":10,"sha256":"33ee08e809ecc3fe4ba290063cac8153f67a36ad678fa23d65a07cd153093fd0","titles":[]},"test/qa-channel-message-tool-delivery.test.ts":{"count":14,"sha256":"b587736dbe2345d8e7055392a7019557039b4fd92955c5963efb2fc65f8826de","titles":[]},"scripts/qa/chaos-claw/storage-exploration.test.ts":{"count":4,"sha256":"eb6624b2ffce1ab1a8a97a365bd81d850350016b1f8e270b1dec13c05db6cc6e","titles":["does not qualify reversed arms, a missing value, a wrong value or agreement","deletes a redundant read without demanding its old ranking or replacing its operand","covers every known support with an inclusion-minimal structural cut without closing unknowns","selects one safe affordable action and distinguishes new support from replay"]}}
    planner=qa/"lineage-planner.ts"
    need(sha(planner)=="0c880d68b2b96dd5d143df6f167de2e80a1a804c943b084797370b3ebfc74501","planner changed")
    for name,wanted in suites.items():
        need(sha(Path(name))==wanted["sha256"],"changed test")
        pins[name]=wanted["sha256"]
    pins[str(planner)]=sha(planner)
    verify()
    discovery=str(qa/"storage-exploration.test.ts")
    locked="explores witnessed branch membership and replays retained choices on fresh stores"
    tooling=[p for p in suites if p.startswith(str(qa)+"/") and p!=discovery]
    owners={"extensions/qa-channel/src/bus-client.test.ts":20,
            "extensions/qa-lab/src/lab-server.test.ts":35,
            "extensions/qa-lab/src/storage-reply-hold.test.ts":6,
            "src/infra/sqlite-append-witness.test.ts":10,
            "test/qa-channel-message-tool-delivery.test.ts":14}
    groups=[("tooling",tooling,1+len(owners)),("discovery",[discovery],len(owners)),
            ("owners",list(owners),0)]
    need(len(tooling)==17 and sum(suites[p]["count"] for p in tooling)==392 and
         suites[discovery]["count"]==4 and all(suites.get(p,{}).get("count")==n for p,n in owners.items()) and
         sorted(p for _,group,_reserve in groups for p in group)==sorted(suites) and
         sum(s["count"] for s in suites.values())==481,"suite partition")

    runner=r"""
import assert from 'node:assert/strict';
import {readFileSync,writeFileSync,mkdtempSync,lstatSync,existsSync} from 'node:fs';
import {spawnSync} from 'node:child_process';
import {relative,join} from 'node:path';
import {createHash} from 'node:crypto';
const [group,spec,discovery,locked]=process.argv.slice(1);
const expected=JSON.parse(spec), selected=Object.keys(expected);
const root=mkdtempSync('/tmp/cc-checks-');
const files=join(root,'files.json'),report=join(root,'report.json');
const tooling=group==='tooling'||group==='discovery';
const options=tooling?['--config','test/vitest/vitest.tooling-isolated.config.ts','--pool=forks','--isolate']:[];
const env={...process.env,TMPDIR:root,TMP:root,TEMP:root,
  OPENCLAW_VITEST_FS_MODULE_CACHE_PATH:join(root,'vitest-fs'),
  BUN_RUNTIME_TRANSPILER_CACHE_PATH:join(root,'bun')};
if(tooling){
  writeFileSync(files,JSON.stringify(selected),{flag:'wx',mode:0o400});
  env.OPENCLAW_VITEST_INCLUDE_FILE=files;
}else{
  assert.equal(group,'owners');
  options.push('--isolate');
  delete env.OPENCLAW_VITEST_INCLUDE_FILE;
  delete env.OPENCLAW_TEST_PROJECTS_PARALLEL;
  env.OPENCLAW_TEST_PROJECTS_SERIAL='1';
}
if(group==='discovery'){
  assert.deepEqual(selected,[discovery]);
  const escaped=expected[discovery].titles.map(s=>s.replace(/[.*+?^$(){}|[\]\\]/g,'\\$&'));
  assert.equal(escaped.length,4);
  options.push('--testNamePattern','^(?:'+escaped.join('|')+')$');
}
const workers=group==='discovery'?['--maxWorkers=1','--no-file-parallelism']:['--maxWorkers=2','--fileParallelism'];
const digest=b=>createHash('sha256').update(b).digest('hex');
for(const file of selected) assert.equal(digest(readFileSync(file)),expected[file].sha256);
const result=spawnSync(process.execPath,['scripts/run-vitest.mjs','run',...options,...selected,
  '--configLoader=runner',...workers,'--reporter=json','--outputFile.json='+report],{stdio:'ignore',env});
let reportState=existsSync(report)?'malformed':'missing', rows=[];
try {
  const info=lstatSync(report);
  assert.ok(info.isFile()&&info.nlink===1&&info.size>0&&info.size<=16*1024*1024);
  const doc=JSON.parse(readFileSync(report,'utf8'));
  assert.deepEqual(doc.testResults.map(r=>relative(process.cwd(),r.name)).sort(),[...selected].sort());
  let excluded=0;
  for(const row of doc.testResults){
    const file=relative(process.cwd(),row.name), want=expected[file];
    const tests=row.assertionResults.filter(t=>{
      if(group==='discovery'&&file===discovery&&t.title===locked&&['pending','skipped'].includes(t.status)){
        excluded++;return false;
      }
      return true;
    });
    assert.equal(tests.length,want.count);
    const names=tests.map(t=>t.title);
    assert.ok(names.every(n=>typeof n==='string'&&n.length>0));
    const failed=tests.flatMap((t,i)=>t.status==='passed'?[]:[i]);
    const required=file==='scripts/qa/chaos-claw/storage-io.test.ts'?'requires a real data grant in the failing buffered-write iteration':
      file==='scripts/qa/chaos-claw/storage-outcome.test.ts'?'does not infer usable data capacity from a metadata error or a nonempty sample':null;
    const pass=row.status==='passed'&&tests.length===want.count&&!failed.length&&
      want.titles.every(t=>names.filter(n=>n===t).length===1)&&
      (!required||names.filter(n=>n===required).length===1)&&digest(readFileSync(file))===want.sha256;
    rows.push({file,pass,count:tests.length,failed,titlesHash:digest(JSON.stringify(names.sort()))});
  }
  const total=selected.reduce((n,f)=>n+expected[f].count,0);
  reportState=(result.status===0&&doc.success===true&&doc.numPassedTests===total&&
    doc.numTotalTests===total+excluded&&excluded<=1&&rows.every(r=>r.pass))?'verified':'rejected';
} catch { rows=[]; }
process.stdout.write(JSON.stringify({runnerExit:result.status,reportState,rows}));
process.exitCode=reportState==='verified'?0:1;
"""

    lint_codes=("verified","tool-bytes","tool-revision","launch","parity","report-limit","diagnostics","wrapper-exit")
    lint_rules=("other","eslint(curly)","eslint(no-shadow)","eslint(no-underscore-dangle)",
                "unicorn(no-array-sort)","unicorn(prefer-structured-clone)","oxc(no-map-spread)",
                "typescript(prefer-promise-reject-errors)")
    lint_adapter=r"""
import hashlib,json,os,pathlib,selectors,subprocess,sys
bun,expected,summary_rules,node,wrapper,*args=sys.argv[1:]
rules=json.loads(summary_rules)
files=args[2:]
def end(phase,code,locations=()):
    print(json.dumps(dict(phase=phase,exit=code,locations=locations),separators=(",",":")),flush=True)
    sys.exit(code if code>=0 else 128-code)
tool=pathlib.Path(bun)
if (not tool.is_absolute() or tool.resolve()!=tool or not tool.is_file() or not os.access(tool,os.X_OK)):
    end("tool-bytes",1)
with tool.open("rb") as f:
    if hashlib.file_digest(f,"sha256").hexdigest()!=expected:
        end("tool-bytes",1)
env={**os.environ,"OPENCLAW_BUN_PATH":bun}
pin=json.loads(pathlib.Path("scripts/lib/openclaw-bun.json").read_bytes())
version=subprocess.run([bun,"--revision"],env=env,stdin=subprocess.DEVNULL,stdout=subprocess.PIPE,
                       stderr=subprocess.DEVNULL,check=False)
if version.returncode or version.stdout.strip()!=pin["revision"].encode():
    end("tool-revision",1)
try:
    proc=subprocess.Popen([node,wrapper,*args,"--format=json"],env=env,stdin=subprocess.DEVNULL,
                          stdout=subprocess.PIPE,stderr=subprocess.PIPE)
except OSError:
    end("launch",1)
limit=1048576
buf=[bytearray(),bytearray()]
with selectors.DefaultSelector() as sel:
    for i,stream in enumerate((proc.stdout,proc.stderr)):
        sel.register(stream,selectors.EVENT_READ,i)
    while sel.get_map():
        for key,_ in sel.select():
            chunk=os.read(key.fd,65536)
            if not chunk:
                sel.unregister(key.fileobj)
                key.fileobj.close()
            else:
                b=buf[key.data]
                b.extend(chunk[:max(0,limit+1-len(b))])
code=proc.wait()
raw,errors=buf
if code==0:
    end("verified",0)
if b"[lint] parity failed" in errors:
    end("parity",code)
if len(raw)>limit or len(errors)>limit:
    end("report-limit",code)
rows=[]
try:
    data=json.loads(raw)
    names={s:i for i,k in enumerate(files) for s in (k,str(pathlib.Path(k).absolute()),pathlib.Path(k).absolute().as_uri())}
    for item in data["diagnostics"]:
        pos=item["labels"][0]["span"]
        i=names.get(item.get("filename")); line=pos.get("line"); col=pos.get("column")
        if i is not None and type(line) is int and 0<line<=1000000 and type(col) is int and 0<col<=1000000:
            rule=item.get("code")
            rows.append([i,line,col,rule if rule in rules else "other"])
            if len(rows)==8:
                break
except (UnicodeError,ValueError,TypeError,KeyError,IndexError,AttributeError):
    pass
end("diagnostics" if rows else "wrapper-exit",code,rows)
"""

    def checked_group(group, cutoff, args, selected=None, prior_static=None):
        name=("suite-" if selected else "static-")+group
        expected=sum(suites[p]["count"] for p in selected) if selected else 0
        began=time.monotonic()
        status=dict(outcome="started",exit=None,runnerExit=None,timedOut=None,unloaded=None,
                    report="unavailable" if selected else None,verified=0,lastCompletedStaticCheck=prior_static)
        def progress(event):
            now=time.monotonic()
            record(name+"-"+event+".json",dict(attempt=trial,revision=head,group=group,event=event,
                   elapsedMs=int((now-start)*1000),groupMs=int((now-began)*1000),
                   cutoffMs=int((cutoff-start)*1000),expected=expected,files=list(selected or ()),**status))
        progress("start")
        status["outcome"]="incomplete"
        scratch=home/("check-"+name)
        stage_state=dict(deadline=cutoff,scratch=scratch,exit=None,timedOut=None,unloaded=None)
        try:
            if cutoff-time.monotonic()<15:
                status["outcome"]="insufficient-budget"
                raise SystemExit("insufficient group budget: "+name)
            as_user("/usr/bin/python3","-I","-S","-c",r"""
import pathlib,sys
seed,work=map(pathlib.Path,sys.argv[1:3])
store=seed/"node_modules/.pnpm"
if store.resolve(strict=True)!=store or not store.is_dir() or work.parent.resolve(strict=True)!=work.parent:
    raise SystemExit(2)
work.mkdir(mode=0o700)
if sys.argv[3]!="static-format":
    (work/"src/node_modules/.pnpm").mkdir(parents=True)
""",repo,scratch,name,timeout=min(15,cutoff-time.monotonic()),stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL)
            result=stage(name,1200,args,check=stage_state)
            if group=="lint":
                status["lint"]={"phase":"no-summary","exit":None,"locations":[]}
                if 0<len(result.stdout or b"")<=2048:
                    try:
                        summary=json.loads(result.stdout)
                        locs=summary["locations"]
                        if (set(summary)=={"phase","exit","locations"} and summary["phase"] in lint_codes and
                            type(summary["exit"]) is int and -127<=summary["exit"]<=255 and
                            type(locs) is list and len(locs)<=8 and all(
                                type(row) is list and len(row)==4 and type(row[0]) is int and 0<=row[0]<len(files)
                                and all(type(n) is int and 0<n<=1000000 for n in row[1:3])
                                and row[3] in lint_rules for row in locs)):
                            status["lint"]={"phase":summary["phase"],"exit":summary["exit"],
                                            "locations":[[files[i],line,col,rule] for i,line,col,rule in locs]}
                    except (ValueError,TypeError,KeyError):
                        pass
                need(result.returncode==0 and status["lint"]=={"phase":"verified","exit":0,"locations":[]},
                     "lint gate incomplete")
            rows=[]
            if selected:
                need(0<len(result.stdout)<=16384,"missing group summary: "+name)
                status["report"]="malformed"
                try:
                    summary=json.loads(result.stdout)
                    need(type(summary) is dict and set(summary)=={"runnerExit","reportState","rows"} and
                         (summary["runnerExit"] is None or type(summary["runnerExit"]) is int) and
                         summary["reportState"] in ("missing","malformed","rejected","verified") and type(summary["rows"]) is list,
                         "malformed group summary: "+name)
                    status["runnerExit"]=summary["runnerExit"]
                    status["report"]=summary["reportState"]
                    rows=summary["rows"]
                    for row in rows:
                        need(type(row) is dict and set(row)=={"file","pass","count","failed","titlesHash"} and
                             row["file"] in selected and type(row["pass"]) is bool and type(row["count"]) is int and
                             type(row["failed"]) is list and all(type(i) is int and i>=0 for i in row["failed"]) and
                             re.fullmatch("[0-9a-f]{64}",row["titlesHash"]),"invalid case record: "+name)
                        wanted=suites[row["file"]]["titles"]
                        if wanted and row["pass"]:
                            encoded=json.dumps(sorted(wanted),separators=(",",":"),ensure_ascii=False).encode()
                            need(row["titlesHash"]==hashlib.sha256(encoded).hexdigest(),"pinned title digest: "+name)
                    need(status["report"]=="verified" and status["runnerExit"]==0 and result.returncode==0 and
                         sorted(row["file"] for row in rows)==sorted(selected) and
                         all(row["pass"] and row["count"]==suites[row["file"]]["count"] and
                             not row["failed"] for row in rows),"incomplete suite verification: "+name)
                except (ValueError,TypeError,KeyError):
                    raise SystemExit("malformed group summary: "+name) from None
            need(result.returncode==0 and stage_state["unloaded"] is True,"check did not complete: "+name)
            status.update(verified=expected,lastCompletedStaticCheck=prior_static if selected else group)
            status["outcome"]="scratch-cleanup-incomplete"
            as_user("rm","-rf","--one-file-system","--",scratch,timeout=max(.001,min(30,cutoff-time.monotonic())),
                    stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL)
            need(time.monotonic()<cutoff,"late check: "+name)
            status["outcome"]="passed"
            return rows
        except (OSError,subprocess.CalledProcessError):
            raise SystemExit("group supervision incomplete: "+name) from None
        except subprocess.TimeoutExpired:
            status["outcome"]="supervisor-operation-timeout"
            raise SystemExit("check supervision timed out: "+name) from None
        finally:
            status.update({k:stage_state[k] for k in ("exit","timedOut","unloaded")})
            if status["timedOut"] is True:
                status["outcome"]="timeout"
            progress("finish")

    phase("reservation-checks")
    suite_end=min(start+1200,time.monotonic()+540)
    results=[]
    for group,selected,reserve in groups:
        cutoff=suite_end-15*reserve
        spec={p:suites[p] for p in selected}
        results.extend(checked_group(group,cutoff,[node,"--input-type=module","-e",runner,group,
                       json.dumps(spec,separators=(",",":")),discovery,locked],selected=selected))
    need(time.monotonic()<suite_end and joined and sorted(r["file"] for r in results)==sorted(suites)
         and sum(r["count"] for r in results)==481,"incomplete aggregate suite result")
    record("suites.json",dict(revision=head,attempt=trial,rows=results,excluded="historical-branch-only discovery"))
    record("reservation-checks.json",dict(exit=0,unloaded=joined))
    verify()

    files=[str(qa/(name+".ts")) for name in
           ("lineage-simulation","lineage-simulation.test","storage-outcome.test","storage-replay-comparison")]
    types=[node,"scripts/run-tsgo.mjs","--ignoreConfig","--noEmit","--strict","--skipLibCheck",
           "--target","es2023","--module","nodenext"]
    checks=[("types",[*types,"--types","node",*files]),
            ("lint",["/usr/bin/python3","-I","-S","-c",lint_adapter,str(lint_bun),lint_bun_sha,
                     json.dumps(lint_rules),node,"scripts/run-oxlint.mjs","--tsconfig","config/tsconfig/oxlint.scripts.json",*files]),
            ("format",["node_modules/.bin/oxfmt","--check",*files]),
            ("nomination-types",[*types,"--allowImportingTsExtensions","--types","node",
                                 str(qa/"healthy-storage-nomination.ts")])]
    phase("static-checks")
    static_end=min(start+1200,time.monotonic()+190)
    last_static=None
    for i,(group,args) in enumerate(checks):
        checked_group(group,static_end-15*(len(checks)-i-1),args,prior_static=last_static)
        last_static=group
    need(time.monotonic()<static_end and joined and last_static=="nomination-types","incomplete static checks")
    record("static-checks.json",dict(exit=0,unloaded=joined))

    verify()
    success("build",600,["/bin/bash","-ec",'export PATH="$HOME/bin:$PATH"; pnpm build qaRuntime; pnpm run ui:build'],isolated=False)
    verify()
    verify_chrome()
    record("assets.json",{n:owned_digest(repo/n) for n in ["dist/index.js","dist/control-ui/index.html","dist/extensions/qa-lab/runtime-api.js","dist/extensions/qa-channel/runtime-api.js"]})
    need(not list(evidence.iterdir()),"reused evidence")
    allocation("before")
    trial_result=stage("chat",221,[node,"--import","./scripts/tsx.mjs",str(qa/"one-chat-baseline.mts")],
                        extra=dict(CC_HEALTHY_ANSWER_WITNESS="1",CC_LIVE_CHECKPOINT="1",OPENCLAW_QA_KEEP_TEMP="1",CC_HEAD=head,CC_ATTEMPT=trial,CC_STATE=str(state),CC_EVIDENCE=str(evidence)))
    capture()
    allocation("after")
    if trial_result.returncode==0:
        verify_store()
    need((out/"answer.png").is_file() and trial_result.returncode==0 and re.findall(rb"^CC_ONE_CHAT_OBSERVED ([0-9a-f]{64})$",trial_result.stdout,re.M)==
         [sha(out/"terminal.json").encode()],"unconfirmed chat")
finally:
    phase("cleanup")
    if unit:
        subprocess.run(["sudo","-n","systemctl","stop",unit+".service"],timeout=12,check=False)
        joined=unloaded(unit)
    need(joined,"join-unconfirmed; VM disposal required")
    if made:
        if subprocess.run(["sudo","-n","mountpoint","-q",state]).returncode==0:
            need(loop and output("findmnt","-nro","SOURCE","-T",state)==loop,"mount changed")
            root("umount",state)
        if loop:
            need(output("sudo","-n","losetup","-ln","-O","BACK-FILE",loop)==str(image),"device changed")
            root("losetup","-d",loop)
            need(not output("sudo","-n","losetup","-j",image),"loop retained")
        if subprocess.run(["sudo","-n","mountpoint","-q",ram]).returncode==0:
            root("umount",ram)
        need(all(subprocess.run(["sudo","-n","mountpoint","-q",p]).returncode==32 for p in (state,ram)),"mounted")
        # Record storage teardown before removing the large dependency tree.
        # This intermediate receipt must never substitute for cleanup.json.
        try:
            record("mount-release.json",dict(attempt=trial,unmounted=True,detached=bool(loop),joined=joined))
        finally:
            root("rm","-rf","--one-file-system","--",base,timeout=180)
            need(not base.exists(),"workspace retained")
            root("userdel",user)
    record("cleanup.json",dict(joined=joined,removed=made,detached=bool(loop),attempt=trial))
phase("verify")
call("/usr/bin/python3","-I","-S",qa/"healthy-readback.py",out,"--require-live","--writer")
