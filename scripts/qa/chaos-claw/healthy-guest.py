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

def stage(name, budget, args, *, isolated=True, cwd=None, extra=None):
    global unit, joined
    phase(name)
    # Keep six minutes of the 26-minute step for capture, teardown and readback.
    budget=min(budget,int(1200-(time.monotonic()-start)))
    need(budget>=(221 if name=="chat" else 15),"runner time reserved for cleanup")
    unit = user+"-"+name
    joined = False
    settings = ["NoNewPrivileges=yes","PrivateTmp=yes","ProtectHome=yes","ProtectSystem=strict",
                "CapabilityBoundingSet=","KillMode=control-group","TimeoutStopSec=1s","Restart=no",
                "RuntimeMaxSec="+str(budget)+"s","UMask=0077","ReadWritePaths="+str(home)]
    if isolated:
        settings.append("PrivateNetwork=yes")
    if name=="chat":
        settings.extend(("ReadWritePaths="+str(state),"ReadWritePaths="+str(evidence)))
    values = dict(HOME=str(home),PATH=f"{node.parent}:/usr/local/bin:/usr/bin:/bin",CI="1",LANG="C.UTF-8",
                  PLAYWRIGHT_BROWSERS_PATH=str(browser),COREPACK_ENABLE_DOWNLOAD_PROMPT="0",
                  OPENCLAW_BUILD_PRIVATE_QA="1",OPENCLAW_ENABLE_PRIVATE_QA_CLI="1",
                  OPENCLAW_QA_REDACT_PUBLIC_METADATA="1",OPENCLAW_TSDOWN_MAX_OLD_SPACE_MB="8192",
                  OPENCLAW_CONTROL_UI_REQUIRE_PLUGIN_DISTRIBUTIONS="1",OPENCLAW_BUILD_ALL_NO_PNPM="1")
    values.update(extra or {})
    action = ["sudo","-n","systemd-run","--expand-environment=no","--quiet","--wait","--pipe","--collect","--service-type=exec",
              "--unit="+unit,"--uid="+user,"--gid="+user,"--working-directory="+str(cwd or repo)]
    for setting in settings:
        action.extend(("-p",setting))
    action += ["/usr/bin/env","-i",*(k+"="+v for k,v in values.items()),*args]
    limited = name in ("smoke","load","chat")
    result = supervise_chat(action,budget) if name=="chat" else subprocess.run(action, stdin=subprocess.DEVNULL,stdout=subprocess.PIPE if limited else subprocess.DEVNULL,
                            stderr=subprocess.DEVNULL,timeout=budget+10)
    joined = unloaded(unit)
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
    for path,expected in ((selector,pins[str(selector)]),
                          (planner,"0c880d68b2b96dd5d143df6f167de2e80a1a804c943b084797370b3ebfc74501")):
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
const {nominateStorage}=await import(process.argv[1]);
const {pins,report,members,eligible}=JSON.parse(readFileSync(0,'utf8'));
const bytes=value=>Buffer.from(value,'base64');
const choice=nominateStorage({pins,report:bytes(report),members:Object.fromEntries(
  Object.entries(members).map(([k,v])=>[k,bytes(v)]))},eligible);
process.stdout.write(JSON.stringify(choice));"""
    data=json.dumps(dict(pins=checked,report=value,members=members,eligible=eligible)).encode()
    answer=call(node,"--input-type=module","-e",glue,selector.resolve().as_uri(),env={},
                input=data,stdout=subprocess.PIPE,stderr=subprocess.DEVNULL,timeout=4)
    after=time.monotonic_ns()
    need(before<=after<until and sha(report)==report_hash and
         sha(out/"live-ready.json")==challenge and sha(out/"observation.json")==observation_sha and
         len(answer.stdout)<=16384,"late or changed selection")
    result=json.loads(answer.stdout)
    need(set(result)=={"decision","admittedMenu","nomination"} and
         result["decision"]=="INSPECTED_CLOSE" and result["admittedMenu"]==[],"unexpected intervention")
    record("healthy-nomination.json",dict(pins=checked,selectorSha256=pins[str(selector)],
           endedNs=str(after),eligible=eligible,result=result))
    chosen=result["nomination"]
    need(chosen and chosen["report"]==report_hash and chosen["ready"]==challenge and
         chosen["observation"]==observation_sha and
         dict(id=chosen["choice"],member=chosen["cut"]) in eligible,"missing bound nomination")
    raw=json.dumps(chosen,sort_keys=True,separators=(",",":"),ensure_ascii=True,allow_nan=False).encode("ascii")
    need(0<len(raw)<=2816,"nomination exceeds private frame")
    payload=base64.urlsafe_b64encode(raw).rstrip(b"=")
    selection_sha=sha(out/"healthy-nomination.json")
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
    success("dependencies",480,["/bin/bash","-ec",'mkdir -p "$HOME/bin"; corepack enable --install-directory "$HOME/bin"; export PATH="$HOME/bin:$PATH"; pnpm install --frozen-lockfile'],isolated=False)
    browser_check("load",repo,[node,"--import","./scripts/tsx.mjs",str(qa/"healthy-browser.mjs")])
    # Synthetic attribution checks only. No access to chat state, evidence,
    # network, or controller. Never substitute these results for an actual write.
    verify()
    success("reservation-checks",120,[node,"--input-type=module","-e",r"""
import assert from 'node:assert/strict';
import {readFileSync,writeFileSync,mkdtempSync} from 'node:fs';
import {spawnSync} from 'node:child_process';
import {relative,join} from 'node:path';
const root=mkdtempSync('/tmp/cc-reservation-');
const files=join(root,'cases.json'), report=join(root,'report.json');
const wanted=['scripts/qa/chaos-claw/storage-io.test.ts','scripts/qa/chaos-claw/storage-outcome.test.ts',
              'scripts/qa/chaos-claw/healthy-storage-nomination.test.ts'];
const expected=[29,87,11];
writeFileSync(files,JSON.stringify(wanted),{flag:'wx',mode:0o400});
const result=spawnSync(process.execPath,['scripts/run-vitest.mjs','run','--config','test/vitest/vitest.tooling-isolated.config.ts',...wanted,
    '--configLoader=runner','--maxWorkers=1','--no-file-parallelism','--reporter=json','--outputFile.json='+report],
    {stdio:'ignore',env:{...process.env,OPENCLAW_VITEST_INCLUDE_FILE:files}});
assert.equal(result.status,0);
const doc=JSON.parse(readFileSync(report,'utf8'));
assert.equal(doc.success,true);
assert.equal(doc.numTotalTests,127);
assert.equal(doc.numPassedTests,127);
assert.deepEqual(doc.testResults.map(x=>relative(process.cwd(),x.name)).sort(),[...wanted].sort());
for(const row of doc.testResults){
  const idx=wanted.indexOf(relative(process.cwd(),row.name));
  assert.equal(row.status,'passed');
  assert.equal(row.assertionResults.length,expected[idx]);
  for(const test of row.assertionResults)assert.equal(test.status,'passed');
  const mustRun=['requires a real data grant in the failing buffered-write iteration',
      'does not infer usable data capacity from a metadata error or a nonempty sample'];
  if(idx===2){
    const selectionTitles=[
      "nominates from this live checkpoint without authority or a release",
      "changes the nomination when valid support evidence changes with the same eligible choices",
      "closes on a missing member or a substituted READY, observation, or report pin",
      "rejects a different trial or expired healthy checkpoint",
      "rejects missing or inconsistent storage witnesses even when the member bytes are repinned",
      "produces one effect-free handoff for a distinct pending F on the same target",
      "rejects a replayed C request and reuse of a spent release",
      "rejects a substituted writer, generation, inode, FSID or process birth",
      "rejects a different clock, a released acceptance, or a missing pre-ACK observation",
      "refuses a missing or competing eligible singleton rather than choosing by array position",
      "refuses a repinned report whose writer source or generation differs from its sealed rows"
];
    assert.deepEqual(row.assertionResults.map(t=>t.title).sort(),selectionTitles.sort());
  }else assert.equal(row.assertionResults.filter(t=>t.title===mustRun[idx]).length,1);
}
"""])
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
