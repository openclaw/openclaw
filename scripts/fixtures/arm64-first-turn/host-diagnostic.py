import sys
ROOT=sys.argv[1]
OWNER=sys.argv[2]
CALIBRATE=False
ARM=sys.argv[3]
assert ARM=='default-ui'
import pathlib,subprocess,json,os,time,hashlib,stat,signal
R=pathlib.Path(ROOT);O=json.loads((R/'owner.json').read_text());assert O['owner']==OWNER
assert os.geteuid()==0
P=R/'proof';OUT=R/('calibration-out' if CALIBRATE else 'out-'+ARM);OUT.mkdir(mode=0o777);OUT.chmod(0o777);(OUT/'phase-events').mkdir(mode=0o777);(OUT/'phase-events').chmod(0o777)


B=json.loads((R/'runtime-build.json').read_text());I=json.loads(subprocess.check_output(['docker','image','inspect',B['tag']]))[0]
assert I['Id']==B['image'] and I['Architecture']=='arm64' and I['Os']=='linux'
assert I['Id'] in (B['manifest'], B['config'])
assert I['Config']['Labels']['org.opencontainers.image.revision']==O['source']
assert os.sched_getaffinity(0), 'no eligible host CPU'
SELECTED_CPU=min(os.sched_getaffinity(0))
for n,h in json.loads((R/'fixture-manifest.json').read_text()).items():assert hashlib.sha256((P/n).read_bytes()).hexdigest()==h

name='arm-strict-'+OWNER[:8]+'-'+R.name
assert subprocess.run(['docker','container','inspect',name],stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL).returncode!=0
args=['docker','create','--pull=never','--name',name,'--label','openclaw.arm-cost='+OWNER,'--network=none','--log-driver=none','--ulimit','core=0:0','--read-only','--cap-drop=ALL','--security-opt=no-new-privileges','--cpus=1','--cpuset-cpus='+str(SELECTED_CPU),'--memory=1g','--memory-swap=1g','--pids-limit=512','--cgroupns=private','--user=1000:1000','--tmpfs','/tmp:rw,nosuid,nodev,size=1g,mode=1777','--mount','type=bind,src='+str(P)+',dst=/proof,readonly','--mount','type=bind,src='+str(P)+',dst=/diag,readonly','--mount','type=bind,src='+str(OUT)+',dst=/out','--env','HOME=/tmp','--env','TMPDIR=/tmp',B['image'],'python3','/proof/controller-wait.py']
if ARM=='delayed-picker':args.append('--delay-picker')
overlay=json.loads((P/'phase-overlay.json').read_text())
for item in overlay:
 assert hashlib.sha256((P/item['local']).read_bytes()).hexdigest()==item['post']
 args[2:2]=['--mount','type=bind,src='+str(P/item['local'])+',dst=/app/'+item['path']+',readonly']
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
CTL=CG/'controller';SVC=CG/'service';CTL.mkdir();SVC.mkdir()
for x in (CG/'cgroup.procs').read_text().split():(CTL/'cgroup.procs').write_text(x)
assert not (CG/'cgroup.procs').read_text().strip()
(CG/'cgroup.subtree_control').write_text('+memory +cpu +pids')
(SVC/'memory.max').write_text('805306368');(SVC/'memory.swap.max').write_text('0')
(SVC/'cpu.max').write_text('100000 100000')
def num(p):
 s=p.read_text().strip()
 return s if s=='max' else int(s)
def kv(p):return {a:int(b) for a,b in (x.split() for x in p.read_text().splitlines())}
def grp(p):
 m=kv(p/'memory.stat');current=num(p/'memory.current')
 return {'current':current,'inactiveFile':m.get('inactive_file'),'workingSet':max(0,current-m.get('inactive_file',0)),'peak':num(p/'memory.peak'),'max':num(p/'memory.max'),'swapMax':num(p/'memory.swap.max'),'swapCurrent':num(p/'memory.swap.current'),'events':kv(p/'memory.events'),'eventsLocal':kv(p/'memory.events.local'),'anon':m.get('anon'),'file':m.get('file'),'shmem':m.get('shmem'),'kernel':m.get('kernel'),'kernelStack':m.get('kernel_stack'),'pageTables':m.get('pagetables'),'slab':m.get('slab'),'pids':num(p/'pids.current'),'cpuMax':(p/'cpu.max').read_text().strip()}
def ids(p):
 vals=set()
 for v in p.rglob('cgroup.procs'):
  try:vals.update(map(int,v.read_text().split()))
  except OSError:pass
 vals.update(map(int,(p/'cgroup.procs').read_text().split()))
 return sorted(vals)
def leader(p):
 try:
  q=pathlib.Path('/proc',str(p));fields=q.joinpath('stat').read_text().rsplit(')',1)[1].split();s=dict(x.split(':',1) for x in q.joinpath('status').read_text().splitlines());cmd=q.joinpath('cmdline').read_bytes()
  role=1 if b'/app/openclaw.mjs' in cmd else 2 if b'sqlite' in cmd and b'session' in cmd else 3 if b'revision' in cmd else 4 if b'directory' in cmd and b'watch' in cmd else 5 if b'broker' in cmd else 6 if b'generation' in cmd else 7 if cmd.split(b'\0')[1:2]==[b'--version'] else 0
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
smapsLast=-1;smapsRows=[];brokerResourceRows=[]
started=time.monotonic();frames=[];stage='setup';released=False;listenerPid=None;admission=None;runFailure=None
(OUT/'cgroups-ready').write_text('1')
try:
 while time.monotonic()-started<120:
  if not released and (OUT/'launcher.pid').exists():
   ns=int((OUT/'launcher.pid').read_text());matches=[]
   for p in ids(CTL):
    try:
     vals=dict(x.split(':',1) for x in pathlib.Path('/proc',str(p),'status').read_text().splitlines())
     if int(vals['NSpid'].split()[-1])==ns:matches.append(p)
    except (OSError,KeyError,ValueError):pass
   assert len(matches)==1
   launch=matches[0];assert pathlib.Path('/proc',str(launch),'cmdline').read_bytes().find(b'/proof/launch.py')>=0
   (SVC/'cgroup.procs').write_text(str(launch));assert launch in ids(SVC)
   assert os.sched_getaffinity(launch)=={SELECTED_CPU}, 'service CPU affinity mismatch'
   assert c['HostConfig']['CpusetCpus']==str(SELECTED_CPU), 'container cpuset mismatch'
   assert (CG/'cpu.max').read_text().strip()=='100000 100000'
   assert (SVC/'cpu.max').read_text().strip()=='100000 100000'
   assert (SVC/'memory.max').read_text().strip()=='805306368'
   assert (SVC/'memory.swap.max').read_text().strip()=='0'
   hostBirth=int(pathlib.Path('/proc',str(launch),'stat').read_text().rsplit(')',1)[1].split()[19])
   namespaceBirth=int(pathlib.Path('/proc',str(launch),'root','proc',str(ns),'stat').read_text().rsplit(')',1)[1].split()[19])
   assert hostBirth==namespaceBirth, 'namespace process birth mismatch'
   admission={'outer':{'memoryMax':num(CG/'memory.max'),'swapMax':num(CG/'memory.swap.max'),'cpuMax':(CG/'cpu.max').read_text().strip()},'service':{'memoryMax':num(SVC/'memory.max'),'swapMax':num(SVC/'memory.swap.max'),'cpuMax':(SVC/'cpu.max').read_text().strip()},'isolation':{'networkMode':c['HostConfig']['NetworkMode'],'capDrop':c['HostConfig']['CapDrop'],'readOnly':c['HostConfig']['ReadonlyRootfs']},'kernel':{'namespace':c['HostConfig']['CgroupnsMode'],'hostAffinity':len(os.sched_getaffinity(0)),'selectedCPU':SELECTED_CPU,'placement':'single pinned container CPU on native multi-core ARM host','serviceCpuset':(SVC/'cpuset.cpus.effective').read_text().strip() if (SVC/'cpuset.cpus.effective').exists() else None,'serviceOomGroup':num(SVC/'memory.oom.group')},'nodeHeapFlags':['--max-old-space-size=256','--max-semi-space-size=4'],'observerPreloads':1,'compiledPhaseProbes':False,'launcherNamespacePid':ns,'launcherHostBirth':int(pathlib.Path('/proc',str(launch),'stat').read_text().rsplit(')',1)[1].split()[19])}
   (OUT/'admission.json').write_text(json.dumps(admission));(OUT/'release').write_text('1');released=True
  try:
   controllerState=json.loads((OUT/'state.json').read_text());stage=controllerState['stage'];ack=controllerState.get('ackMonoUs')
  except (OSError,ValueError,KeyError):pass
  if released:listenerPid=listener()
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
  frames.append({'wallMs':round(time.time()*1000),'monoMs':round(time.monotonic()*1000,3),'serviceLeaderMissing':len(ids(SVC))-len(rows),'ms':round((time.monotonic()-started)*1000,3),'stage':stage,'outer':grp(CG),'service':grp(SVC),'controller':grp(CTL),'leaders':rows,'listenerPid':listenerPid,'smapsMonoMs':round(smapsLast*1000,3),'smaps':smapsRows,'brokerResourceRows':brokerResourceRows})
  if frames[-1]['service']['events'].get('oom_kill',0)>0:
   runFailure='service-oom';break
  if (OUT/'result.json').exists():break
  time.sleep(.25)
 else:runFailure='fixture-timeout'
except Exception as e:runFailure=type(e).__name__
final=None
try:final={'outer':grp(CG),'service':grp(SVC),'controller':grp(CTL)}
except OSError:pass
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
receipt={'arm':ARM,'source':O['source'],'image':B['image'],'scope':'Diagnostic-only offline cold first chat; ordinary provider config and default Control UI; synthetic invalid key; exact-source numeric preload; no acceptance evaluation','boundaryRows':boundaryRows,'boundaryInvalid':boundaryInvalid,'boundaryBytes':boundaryBytes,'boundaryFiles':len(boundaryFiles),'boundaryManifest':json.loads((P/'phase-manifest.json').read_text()),'overlay':overlay,'mockIngress':mockIngress,'samplingMs':250,'manifest':manifest,'pluginStartupRows':pluginRows,'pluginStartupInvalid':pluginInvalid,'startupPhaseRows':phaseRows,'startupPhaseInvalid':phaseInvalid,'hostOriginMonoUs':round(started*1000000),'admission':admission,'controllerResult':result,'frames':frames,'final':final,'dockerExit':dockerExit,'dockerOOMKilled':c2['State']['OOMKilled'],'hostFailure':runFailure,'listenerPid':listenerPid,'elapsedSeconds':time.monotonic()-started}
diagnosticRows=[];diagnosticBytes=0;diagnosticFiles=sorted(OUT.glob('diag-*.log'));assert len(diagnosticFiles)<=64
for f in diagnosticFiles:
 raw=f.read_bytes();diagnosticBytes+=len(raw);assert len(raw)<=262144 and diagnosticBytes<=4194304
 lines=raw.splitlines();assert len(lines)<=2048
 for line in lines:
  values=[int(x) for x in line.split(b',')];assert all(0<=x<2**53 for x in values);diagnosticRows.append(values)
receipt['diagnosticRows']=diagnosticRows;receipt['diagnosticBytes']=diagnosticBytes;receipt['diagnosticOnly']=True
receipt['bundleManifest']=json.loads((P/'bundle-manifest.json').read_text())
data=(json.dumps(receipt,separators=(',',':'))+'\n').encode();assert len(data)<16000000
with open(R/('arm-picker-'+ARM+'-result.json'),'xb')as f:os.chmod(f.fileno(),0o600);f.write(data)
subprocess.run(['docker','rm',cid],check=True,stdout=subprocess.DEVNULL)
absent=subprocess.run(['docker','container','inspect',cid],stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL).returncode!=0
print(json.dumps({'bytes':len(data),'sha256':hashlib.sha256(data).hexdigest(),'containerRemoved':absent,'dockerExit':dockerExit,'stage':result.get('failedStage',result.get('stage')) if result else None,'hostFailure':runFailure,'boundaryRows':len(boundaryRows),'boundaryInvalid':boundaryInvalid}),flush=True)
assert absent
