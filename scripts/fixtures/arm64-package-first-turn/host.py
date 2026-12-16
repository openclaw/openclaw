import sys
from maintenance_barrier import MaintenanceBarrier, chat_submission, process_presence, zero_oom
ROOT=sys.argv[1]
OWNER=sys.argv[2]
CALIBRATE=False
ARM=sys.argv[3]
CPU=int(sys.argv[4])
assert ARM=='default-ui'
import pathlib,subprocess,json,os,time,hashlib,stat,signal
R=pathlib.Path(ROOT);O=json.loads((R/'owner.json').read_text());assert O['owner']==OWNER
assert os.geteuid()==0 and os.sched_getaffinity(0)=={CPU}
P=R/'proof';OUT=R/('calibration-out' if CALIBRATE else 'out-'+ARM);OUT.mkdir(mode=0o777);OUT.chmod(0o777);(OUT/'phase-events').mkdir(mode=0o777);(OUT/'phase-events').chmod(0o777)


B=json.loads((R/'runtime-build.json').read_text());I=json.loads(subprocess.check_output(['docker','image','inspect',B['tag']]))[0]
assert I['Id']==B['image'] and I['Architecture']=='arm64' and I['Config']['Labels']['openclaw.arm-cost']==OWNER
for n,h in json.loads((R/'fixture-manifest.json').read_text()).items():assert hashlib.sha256((P/n).read_bytes()).hexdigest()==h

name='arm-strict-'+OWNER[:8]+'-'+R.name
assert subprocess.run(['docker','container','inspect',name],stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL).returncode!=0
args=['docker','create','--pull=never','--name',name,'--label','openclaw.arm-cost='+OWNER,'--network=none','--cpuset-cpus='+str(CPU),'--log-driver=none','--ulimit','core=0:0','--read-only','--cap-drop=ALL','--security-opt=no-new-privileges','--cpus=1','--memory=1g','--memory-swap=1g','--pids-limit=512','--cgroupns=private','--user=1000:1000','--tmpfs','/tmp:rw,nosuid,nodev,size=1g,mode=1777','--mount','type=bind,src='+str(P)+',dst=/proof,readonly','--mount','type=bind,src='+str(OUT)+',dst=/out','--env','HOME=/tmp','--env','TMPDIR=/tmp',B['image'],'python3','/proof/controller-wait.py']
if ARM=='delayed-picker':args.append('--delay-picker')
overlay=json.loads((P/'phase-overlay.json').read_text());assert overlay==[]
cid=subprocess.check_output(args,text=True).strip();assert len(cid)==64
subprocess.run(['docker','start',cid],check=True,stdout=subprocess.DEVNULL)
c=json.loads(subprocess.check_output(['docker','container','inspect',cid]))[0]
assert c['Image']==B['image'] and c['Config']['Labels']['openclaw.arm-cost']==OWNER
for _ in range(100):
 if (OUT/'controller-waiting').exists():break
 time.sleep(.1)
assert (OUT/'controller-waiting').exists()
pid=c['State']['Pid'];cgtext=pathlib.Path('/proc',str(pid),'cgroup').read_text();line=cgtext.strip().splitlines();assert len(line)==1 and line[0].startswith('0::/')
rel=line[0].split('::',1)[1];CG=pathlib.Path('/sys/fs/cgroup')/rel.lstrip('/');assert cid in str(CG)
assert (CG/'memory.max').read_text().strip()=='1073741824'
assert (CG/'memory.swap.max').read_text().strip()=='0'
assert (CG/'cpu.max').read_text().strip()=='100000 100000'
assert (CG/'cpuset.cpus.effective').read_text().strip()==str(CPU)
CTL=CG/'controller';SVC=CG/'service';CTL.mkdir();SVC.mkdir()
for x in (CG/'cgroup.procs').read_text().split():(CTL/'cgroup.procs').write_text(x)
assert not (CG/'cgroup.procs').read_text().strip()
assert 'cpuset' in (CG/'cgroup.controllers').read_text().split()
(CG/'cgroup.subtree_control').write_text('+memory +cpu +pids +cpuset')
(SVC/'memory.max').write_text('805306368');(SVC/'memory.swap.max').write_text('0')
(SVC/'cpu.max').write_text('100000 100000')
assert (SVC/'memory.max').read_text().strip()=='805306368' and (SVC/'memory.swap.max').read_text().strip()=='0'
assert (SVC/'cpu.max').read_text().strip()=='100000 100000'
assert (SVC/'cpuset.cpus.effective').read_text().strip()==str(CPU)
def num(p):
 s=p.read_text().strip()
 return s if s=='max' else int(s)
def kv(p):return {a:int(b) for a,b in (x.split() for x in p.read_text().splitlines())}
def grp(p):
 m=kv(p/'memory.stat');current=num(p/'memory.current')
 return {'current':current,'inactiveFile':m.get('inactive_file'),'workingSet':max(0,current-m.get('inactive_file',0)),'peak':num(p/'memory.peak'),'max':num(p/'memory.max'),'swapMax':num(p/'memory.swap.max'),'swapCurrent':num(p/'memory.swap.current'),'events':kv(p/'memory.events'),'eventsLocal':kv(p/'memory.events.local'),'anon':m.get('anon'),'file':m.get('file'),'shmem':m.get('shmem'),'kernel':m.get('kernel'),'kernelStack':m.get('kernel_stack'),'pageTables':m.get('pagetables'),'slab':m.get('slab'),'pids':num(p/'pids.current'),'cpuMax':(p/'cpu.max').read_text().strip(),'cpuStat':kv(p/'cpu.stat')}
def ids(p):
 vals=set()
 for v in p.rglob('cgroup.procs'):
  try:vals.update(map(int,v.read_text().split()))
  except OSError:pass
 vals.update(map(int,(p/'cgroup.procs').read_text().split()))
 return sorted(vals)
def classify_command(cmd):
 # A full NUL-terminated read is needed before interpreting argument boundaries.
 if not cmd or len(cmd)>=16384 or not cmd.endswith(b'\0'):return None,None
 args=cmd[:-1].split(b'\0')
 command=21 if args[1:4]==[b'/opt/consumer/lib/node_modules/openclaw/openclaw.mjs',b'update',b'plugins'] else 0
 sqlite=int(any(args[i:i+2]==[b'--openclaw-sqlite-readonly-child',b'session'] for i in range(len(args)-1)))
 return command,sqlite
def remember_command(observed,identity,cmd,mono_ms):
 command,sqlite=classify_command(cmd)
 if command==21 or sqlite==1:
  # This is the first positive argv classification, not proof of an operation.
  observed.setdefault((identity[0],identity[2]),[*identity,mono_ms,command,sqlite])
firstCommandObservations={}
directUpdateObservations={}
gatewayIdentity=None
barrier=None
identityMap={}
def leader(p):
 try:
  q=pathlib.Path('/proc',str(p));fields=q.joinpath('stat').read_text().rsplit(')',1)[1].split();s=dict(x.split(':',1) for x in q.joinpath('status').read_text().splitlines());cmd=q.joinpath('cmdline').open('rb').read(16384)
  identityMap[p]=[p,int(s.get('NSpid','0').split()[-1]),int(fields[19])]
  # Keep argv and birth together if a process disappears or its PID is reused mid-read.
  if int(q.joinpath('stat').read_text().rsplit(')',1)[1].split()[19])==identityMap[p][2]:
   remember_command(firstCommandObservations,identityMap[p],cmd,round(time.monotonic()*1000,3))
   if classify_command(cmd)[0]==21 and gatewayIdentity is not None and int(fields[1])==gatewayIdentity[0]:
    parent=pathlib.Path('/proc',fields[1]);parent_fields=parent.joinpath('stat').read_text().rsplit(')',1)[1].split()
    confirmed=q.joinpath('stat').read_text().rsplit(')',1)[1].split()
    if int(parent_fields[19])==gatewayIdentity[2] and int(confirmed[19])==identityMap[p][2] and int(confirmed[1])==gatewayIdentity[0]:
     directUpdateObservations.setdefault((p,identityMap[p][2]),[*identityMap[p],*gatewayIdentity,round(time.monotonic()*1000,3)])
  role=1 if b'/opt/consumer/lib/node_modules/openclaw/openclaw.mjs' in cmd else 2 if b'sqlite' in cmd and b'session' in cmd else 3 if b'revision' in cmd else 4 if b'directory' in cmd and b'watch' in cmd else 5 if b'broker' in cmd else 6 if b'generation' in cmd else 7 if cmd.split(b'\0')[1:2]==[b'--version'] else 0
  return [int(s.get('NSpid','0').split()[-1]),int(fields[19]),int(pathlib.Path('/proc',fields[1],'status').read_text().split('NSpid:',1)[1].splitlines()[0].split()[-1]),role,int(s.get('VmRSS','0').split()[0]),int(s.get('RssAnon','0').split()[0]),int(s.get('RssFile','0').split()[0]),int(s.get('RssShmem','0').split()[0]),int(s.get('Threads','0')),int(b'--max-old-space-size=256' in cmd),int(b'--max-semi-space-size=4' in cmd)]
 except (OSError,ValueError,IndexError):return None
def listener():
 try:
  port='4965';inodes=set()
  for n in ('tcp','tcp6'):
   for row in pathlib.Path('/proc',str(pid),'net',n).read_text().splitlines()[1:]:
    s=row.split()
    if s[1].split(':')[-1].upper()==port and s[3]=='0A':inodes.add('socket:['+s[9]+']')
  for p in ids(SVC):
   for fd in pathlib.Path('/proc',str(p),'fd').iterdir():
    try:
     if os.readlink(fd) in inodes:
      s=dict(x.split(':',1) for x in pathlib.Path('/proc',str(p),'status').read_text().splitlines())
      return int(s['NSpid'].split()[-1])
    except OSError:pass
 except (OSError,IndexError):pass
 return None
def resourceBroker(p):
 try:
  q=pathlib.Path('/proc',str(p));inodes=set()
  for row in q.joinpath('net/unix').read_text().splitlines()[1:]:
   parts=row.split()
   if len(parts)>=8 and parts[-1].rsplit('/',1)[-1]=='resource.sock' and int(parts[3],16)&0x10000:inodes.add('socket:['+parts[6]+']')
  for fd in q.joinpath('fd').iterdir():
   try:
    if os.readlink(fd) in inodes:return 1
   except OSError:pass
 except (OSError,ValueError,IndexError):pass
 return None
controllerFields=pathlib.Path('/proc',str(pid),'stat').read_text().rsplit(')',1)[1].split()
controllerStatus=dict(x.split(':',1) for x in pathlib.Path('/proc',str(pid),'status').read_text().splitlines())
controllerIdentity=[pid,int(controllerStatus['NSpid'].split()[-1]),int(controllerFields[19])]
def read_chat_submission():
 try:
  try:
   with (OUT/'chat-marker.json').open('rb') as marker:raw=marker.read(2049)
  except FileNotFoundError:raw=None
  return chat_submission(raw,controllerIdentity)
 except Exception as error:
  return {'status':'unavailable','errorClass':type(error).__name__,'chatAttempted':None,'chatAccepted':None}
smapsLast=-1;smapsRows=[];brokerResourceRows=[]
startEpoch=time.time();started=time.monotonic();frames=[];stage='setup';released=False;listenerPid=None;admission=None;runFailure=None;harnessStop=None
(OUT/'cgroups-ready').write_text('1')
try:
 while time.monotonic()-started<300:
  if not released and (OUT/'launcher.pid').exists():
   launchInfo=json.loads((OUT/'launcher.pid').read_text());ns=launchInfo['pid'];matches=[]
   for p in ids(CTL):
    try:
     vals=dict(x.split(':',1) for x in pathlib.Path('/proc',str(p),'status').read_text().splitlines())
     if int(vals['NSpid'].split()[-1])==ns and int(pathlib.Path('/proc',str(p),'stat').read_text().rsplit(')',1)[1].split()[19])==launchInfo['birth']:matches.append(p)
    except (OSError,KeyError,ValueError):pass
   assert len(matches)==1
   launch=matches[0];assert pathlib.Path('/proc',str(launch),'cmdline').read_bytes().find(b'/proof/launch.py')>=0
   (SVC/'cgroup.procs').write_text(str(launch));assert launch in ids(SVC)
   assert os.sched_getaffinity(launch)=={CPU}
   admission={'outer':{'memoryMax':num(CG/'memory.max'),'swapMax':num(CG/'memory.swap.max'),'cpuMax':(CG/'cpu.max').read_text().strip()},'service':{'memoryMax':num(SVC/'memory.max'),'swapMax':num(SVC/'memory.swap.max'),'cpuMax':(SVC/'cpu.max').read_text().strip()},'isolation':{'networkMode':c['HostConfig']['NetworkMode'],'capDrop':c['HostConfig']['CapDrop'],'readOnly':c['HostConfig']['ReadonlyRootfs']},'kernel':{'namespace':c['HostConfig']['CgroupnsMode'],'samplerAffinity':sorted(os.sched_getaffinity(0)),'serviceCpuset':(SVC/'cpuset.cpus.effective').read_text().strip() if (SVC/'cpuset.cpus.effective').exists() else None,'serviceOomGroup':num(SVC/'memory.oom.group')},'nodeHeapFlags':['--max-old-space-size=256','--max-semi-space-size=4'],'observerPreloads':0,'compiledPhaseProbes':False,'launcherNamespacePid':ns,'launcherHostBirth':int(pathlib.Path('/proc',str(launch),'stat').read_text().rsplit(')',1)[1].split()[19])}
   gatewayIdentity=[launch,ns,launchInfo['birth']];barrier=MaintenanceBarrier(gatewayIdentity)
   admission['controllerIdentity']=controllerIdentity
   (OUT/'admission.json').write_text(json.dumps(admission));(OUT/'release').write_text('1');released=True
  try:
   controllerState=json.loads((OUT/'state.json').read_text());stage=controllerState['stage'];ack=controllerState.get('ackMonoUs')
  except (OSError,ValueError,KeyError):pass
  if released:listenerPid=listener()
  identityMap={}
  rows=[x for p in ids(SVC) if (x:=leader(p)) is not None]
  if time.monotonic()-smapsLast>=1:
   smapsLast=time.monotonic();smapsRows=[];brokerResourceRows=[]
   for p in ids(SVC):
    try:
     row=leader(p)
     if row is None:continue
     if row[3]==5:brokerResourceRows.append([row[0],row[1],resourceBroker(p)])
     vals=dict(x.split(':',1) for x in pathlib.Path('/proc',str(p),'smaps_rollup').read_text().splitlines()[1:] if ':' in x)
     smapsRows.append([row[0],row[1],*[int(vals[k].split()[0]) if k in vals else None for k in ('Rss','Pss','Pss_Anon','Pss_File','Pss_Shmem','Anonymous')]])
    except (OSError,ValueError,KeyError):pass
  frames.append({'monoMs':round(time.monotonic()*1000,3),'serviceLeaderMissing':len(ids(SVC))-len(rows),'ms':round((time.monotonic()-started)*1000,3),'stage':stage,'outer':grp(CG),'service':grp(SVC),'controller':grp(CTL),'leaders':rows,'pidIdentities':sorted(identityMap.values()),'listenerPid':listenerPid,'smapsMonoMs':round(smapsLast*1000,3),'smaps':smapsRows,'brokerResourceRows':brokerResourceRows})
  observed=frames[-1]
  reason='oom' if any(observed[g][e].get(k,0)>0 for g in ('outer','service') for e in ('events','eventsLocal') for k in ('oom','oom_kill','oom_group_kill')) else 'outer-peak-cap' if observed['outer']['peak']>928*1024**2 else None
  if reason:
   harnessStop={'reason':reason,'monoMs':observed['monoMs'],'observedStage':stage};runFailure=reason;break
  if barrier is not None:
   listeners=[value for value in identityMap.values() if value[1]==listenerPid]
   boundListener=listeners[0] if len(listeners)==1 else None
   status=barrier.advance(observed['monoMs'],stage=='maintenance-barrier',boundListener,list(directUpdateObservations.values()),lambda identity:process_presence(identity,lambda host:pathlib.Path('/proc',str(host),'stat').read_text()),observed)
   if status=='blocked':
    runFailure='maintenance-'+barrier.reason;harnessStop={'reason':runFailure,'monoMs':observed['monoMs'],'observedStage':stage};break
   if status=='qualified':
    assert read_chat_submission()['status']=='absent'
    releaseEvents={name:{'events':kv(group/'memory.events'),'eventsLocal':kv(group/'memory.events.local')} for name,group in (('outer',CG),('service',SVC))}
    if not zero_oom(releaseEvents):
     runFailure='oom-before-chat';harnessStop={'reason':runFailure,'monoMs':round(time.monotonic()*1000,3),'observedStage':stage};break
    now=round(time.monotonic()*1000,3);grant=barrier.summary();grant.update(status='released',releasedMonoMs=now,releaseEvents=releaseEvents)
    temporary=OUT/'maintenance-release.tmp'
    with temporary.open('x') as output:output.write(json.dumps({'schema':1,'controller':controllerIdentity[1:],'barrier':grant}))
    temporary.rename(OUT/'maintenance-release.json');barrier.mark_released(now,releaseEvents)
  if (OUT/'result.json').exists():break
  time.sleep(.25)
 else:runFailure='fixture-timeout'
except Exception as e:runFailure=type(e).__name__
if barrier is not None and runFailure:barrier.abort(runFailure)
final=None
try:final={'outer':grp(CG),'service':grp(SVC),'controller':grp(CTL)}
except OSError:pass
endEpoch=time.time()
try:result=json.loads((OUT/'result.json').read_text())
except (OSError,ValueError):result=None
(OUT/'host-collected').write_text('1')
if runFailure:
 c2=json.loads(subprocess.check_output(['docker','container','inspect',cid]))[0];assert c2['Image']==B['image'] and c2['Config']['Labels']['openclaw.arm-cost']==OWNER
 subprocess.run(['docker','stop','--time','5',cid],check=True,stdout=subprocess.DEVNULL)
try:dockerExit=int(subprocess.check_output(['docker','wait',cid],text=True,timeout=20).strip())
except subprocess.TimeoutExpired:
 c2=json.loads(subprocess.check_output(['docker','container','inspect',cid]))[0];assert c2['Image']==B['image'] and c2['Config']['Labels']['openclaw.arm-cost']==OWNER
 subprocess.run(['docker','stop','--time','5',cid],check=True,stdout=subprocess.DEVNULL);dockerExit=int(subprocess.check_output(['docker','wait',cid],text=True).strip())
c2=json.loads(subprocess.check_output(['docker','container','inspect',cid]))[0]
assert c2['State']['Running'] is False
chatSubmission=read_chat_submission()
phaseData=(OUT/'phases.jsonl').read_bytes() if (OUT/'phases.jsonl').exists() else b''
assert len(phaseData)<200000
phaseRows=[];phaseInvalid=0
for line in phaseData.splitlines():
 try:
  r=json.loads(line);assert isinstance(r,list) and len(r)==12 and all(v is None or type(v)in(int,float) and __import__('math').isfinite(v) for v in r)
  assert r[0] in (1,2) and r[1]>0 and r[2]>0
  phaseRows.append(r)
 except (ValueError,AssertionError):phaseInvalid+=1
pluginRows=[];pluginInvalid=0
file=OUT/'plugin-startup.jsonl'
raw=file.read_bytes() if file.exists() else b''
assert len(raw)<131072
for line in raw.splitlines():
 try:
  r=json.loads(line);assert isinstance(r,list) and len(r)==8 and all(x is None or type(x)in(int,float) and __import__('math').isfinite(x) for x in r)
  pluginRows.append(r)
 except(ValueError,AssertionError):pluginInvalid+=1
boundaryRows=[];boundaryInvalid=0;boundaryBytes=0;boundaryFiles=sorted((OUT/'phase-events').glob('*.jsonl'));assert len(boundaryFiles)<=64
for file in boundaryFiles:
 raw=file.read_bytes();boundaryBytes+=len(raw);assert len(raw)<=65536 and boundaryBytes<=1048576
 for line in raw.splitlines():
  try:
   r=json.loads(line);assert isinstance(r,list) and len(r)==12 and all(type(x)is int and -1<=x<2**53 for x in r);assert r[0]==1 and r[2]>0 and r[3]>=0 and r[4]>0 and r[7] in (1,2,3,4,5)
   boundaryRows.append(r)
  except (ValueError,AssertionError,IndexError):boundaryInvalid+=1
mockIngress=None
f=OUT/'mock-ingress.json'
if f.exists():
 raw=f.read_bytes();assert len(raw)<1024
 mockIngress=json.loads(raw);assert isinstance(mockIngress,list) and len(mockIngress)==4 and all(type(x)is int and 0<=x<2**53 for x in mockIngress) and mockIngress[0]==1
manifest=json.loads((P/'manifest.json').read_text())
receipt={'arm':ARM,'source':O['source'],'image':B['image'],'scope':'Installed npm package; synthetic Responses model with static custom-URL catalog; default UI, normal plugin discovery and original configured-picker ordering; no product hooks or overlays','boundaryRows':boundaryRows,'boundaryInvalid':boundaryInvalid,'boundaryBytes':boundaryBytes,'boundaryFiles':len(boundaryFiles),'boundaryManifest':json.loads((P/'phase-manifest.json').read_text()),'overlay':overlay,'mockIngress':mockIngress,'samplingMs':250,'firstCommandObservations':list(firstCommandObservations.values()),'commandObservationColumns':['hostPid','namespacePid','startTick','monoMs','commandEnum','sqliteSessionFlag'],'commandObservationScope':'first positive sampled argv classification per host PID and birth; absent classification is unknown; no operation attribution','manifest':manifest,'pluginStartupRows':pluginRows,'pluginStartupInvalid':pluginInvalid,'startupPhaseRows':phaseRows,'startupPhaseInvalid':phaseInvalid,'hostOriginMonoUs':round(started*1000000),'admission':admission,'controllerResult':result,'frames':frames,'final':final,'dockerExit':dockerExit,'dockerOOMKilled':c2['State']['OOMKilled'],'hostFailure':runFailure,'harnessStop':harnessStop,'listenerPid':listenerPid,'elapsedSeconds':time.monotonic()-started}
receipt['maintenanceBarrier']=barrier.summary() if barrier is not None else None
receipt['chatSubmission']=chatSubmission
receipt['timingMode']='after-observed-maintenance-child'
receipt['kernelEvidence']={'status':'not-requested'}
if any(snapshot[g][e].get(k,0)>0 for snapshot in [*frames,*([final] if final else [])] for g in ('outer','service') for e in ('events','eventsLocal') for k in ('oom','oom_kill','oom_group_kill')):
 try:
  scope={'bootId':pathlib.Path('/proc/sys/kernel/random/boot_id').read_text().strip(),'containerId':cid,'cgroup':str(CG),'startEpoch':startEpoch,'endEpoch':endEpoch}
  payload=json.dumps({'scope':scope,'receipt':{'frames':frames,'firstCommandObservations':receipt['firstCommandObservations']}}).encode()
  assert len(payload)<=16*2**20
  child=subprocess.Popen(['python3','-B',str(pathlib.Path(__file__).with_name('kernel-evidence.py'))],stdin=subprocess.PIPE,stdout=subprocess.PIPE,stderr=subprocess.DEVNULL,start_new_session=True)
  try:stdout,_=child.communicate(payload,timeout=15)
  except subprocess.TimeoutExpired:
   os.killpg(child.pid,signal.SIGKILL);child.communicate(timeout=5);raise
  assert child.returncode==0 and len(stdout)<1048576
  receipt['kernelEvidence']=json.loads(stdout)
 except Exception as error:
  receipt['kernelEvidence']={'status':'unavailable','errorClass':type(error).__name__,'rawLogsRetained':False}
data=(json.dumps(receipt,separators=(',',':'))+'\n').encode();assert len(data)<12000000
with open(R/('arm-picker-'+ARM+'-result.json'),'xb')as f:os.chmod(f.fileno(),0o600);f.write(data)
subprocess.run(['docker','rm',cid],check=True,stdout=subprocess.DEVNULL)
remaining=subprocess.check_output(['docker','container','ls','--all','--no-trunc','--filter','id='+cid,'--format','{{.ID}}'],text=True)
absent=cid not in remaining.splitlines()
print(json.dumps({'bytes':len(data),'sha256':hashlib.sha256(data).hexdigest(),'containerRemoved':absent,'dockerExit':dockerExit,'stage':result.get('failedStage',result.get('stage')) if result else None,'hostFailure':runFailure,'boundaryRows':len(boundaryRows),'boundaryInvalid':boundaryInvalid}),flush=True)
assert absent
