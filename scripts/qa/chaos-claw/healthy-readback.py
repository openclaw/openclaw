# Operator-side evidence readback, not a launcher. Never run guest code here.
import hashlib,json,os,pathlib,re,stat,struct,sys
if len(sys.argv)!=2: raise SystemExit("usage: healthy-readback.py OUT")
A=pathlib.Path(sys.argv[1]).resolve(strict=True)
def check(ok,what):
 if not ok: raise SystemExit("Unconfirmed: "+what)
def sha(x): return hashlib.sha256(x).hexdigest()
def parse(data):
 def unique(pairs):
  d=dict(pairs);check(len(d)==len(pairs),"duplicate JSON field");return d
 return json.loads(data,object_pairs_hook=unique)
# Hash the same member bytes the original receipt checks consume (not a second read).
member_hashes={}
def read(name):
 p=A/name
 with os.fdopen(os.open(p,os.O_RDONLY|os.O_NOFOLLOW|os.O_NONBLOCK),"rb") as f:
  st=os.fstat(f.fileno())
  check(stat.S_ISREG(st.st_mode) and st.st_nlink==1 and 0<st.st_size<=1048576,"artifact "+name)
  data=f.read(1048577);after=os.fstat(f.fileno())
  check(len(data)==st.st_size==after.st_size and st.st_mtime_ns==after.st_mtime_ns and
        (p.lstat().st_dev,p.lstat().st_ino)==(st.st_dev,st.st_ino),"artifact changed "+name)
  digest=sha(data)
  check(member_hashes.setdefault(name,digest)==digest,'changed member '+name)
  return data
def js(name):return parse(read(name+".json"))
scope=js("scope");trial=scope["attempt"];head=scope["revision"]
check(re.fullmatch(r"[0-9a-f]{40}",head) and re.fullmatch(r"cbx_[0-9a-f]{12}",trial)
      and re.fullmatch(r"[1-9][0-9]*",str(scope["run"])),"external scope")
storage=js("storage");chat=js("chat");cleanup=js("cleanup")
check(type(chat.get("exit")) is int and chat["unloaded"] is True,"independent chat exit/service")
check(cleanup.get("attempt")==trial and all(cleanup.get(k) is True for k in ("joined","detached","removed")),"supervisor cleanup")
check(not (A/"read-incomplete.json").exists(),"incomplete snapshot retained")
ob=read("observation.json");o=parse(ob);t=js("terminal")
check(t["attempt"]==o["attempt"]==trial and t["observationSha256"]==sha(ob),"attempt and observation bytes")
# healthy-guest.py compares the one stdout digest with these exact terminal bytes before calling this reader.
check(t['schema']=='one-chat-terminal-v2' and t['pin']==head and 0<t['workMs']<=160000 and 0<=t['cleanupMs']<=45000 and 0<t['elapsedMs']<=205000,'terminal')
check(t['clickState']=='returned' and t['wireCounts']==o['wireCounts']==dict(sends=1,ordinary=1,selected=1,replies=1,terminals=1,gaps=0),'single send and final')
check(t['cleanup']==dict(gateway='confirmed-stopped',browser='closed',mock='closed'),'close')
check(o['domJoin']==('entry-id-and-content' if o['domEntry'] else 'session-and-unique-content'),'DOM claim')
check(o['schema']=='one-chat-observation-v2' and o['pin']==head and o['ack']=='started' and o['final']=='final' and o['pid']>0 and o['epoch']==1,'wire')
check(o['stateDev']==storage['stateDev'] and o['evidenceDev']==storage['evidenceDev'] and
      bool(storage.get('fsid')) and storage.get('backing')=='tmpfs','same measured placement')
check(o['btrfsMagic']=='9123683e' and o['stateDev']!=o['evidenceDev'] and o['mainFile'].startswith(o['stateDev']+':'),'Btrfs main')
nonce=o['key'].removeprefix('agent:qa:dashboard:')
check(o['key']=='agent:qa:dashboard:'+nonce and re.fullmatch('[a-f0-9-]{36}',nonce),'session')
answer=('CC-CHAT-'+nonce).encode()
check(o['renderDigest']==sha(answer) and o['inputDigest']==sha(b'For this marker reply exactly: '+answer),'marker pair')
check(o['send']==dict(rpc=o['rpc'],run=o['run'],key=o['key'],session=o['session'],inputDigest=o['inputDigest']),'observed send')
png=read('answer.png'); pic=o['screenshot']
check(len(png)>=33 and png[:8]==b'\x89PNG\r\n\x1a\n' and png[8:16]==b'\x00\x00\x00\x0dIHDR','PNG header')
w,h=struct.unpack('>II',png[16:24]);check(w>0 and h>0 and
 pic==dict(name='answer.png',kind='assistant-chat-text',bytes=len(png),width=w,height=h,
           sha256=sha(png),textDigest=o['renderDigest']) and o['historyReconciliation']=='not-observed',
 'bound answer-element crop; not history reconciliation')
r=o['read'];c=r['control'];z=r['terminal']
check(r['mainFile']==o['mainFile'] and r['attempt']==trial and r['phase']=='control' and r['session']==o['session'] and r['sessionKey']==o['key'] and r['kind']=='read' and r['coverage']=='observed' and r['gaps']==[],'snapshot')
check(c['rpcId']==o['rpc'] and c['run']==c['key']==o['run'] and c['inputKey']==o['run']+':user' and len(c['inputs'])==len(c['answers'])==1,'keyed pair')
u=c['inputs'][0];v=c['answers'][0]
check(u['matchesRpc'] is True and u['textDigest']==o['inputDigest'] and u['onBranch'] is True and u['seq']<v['seq'],'input')
check(v['onBranch'] is True and v['matchesExpected'] is True and v['storedRun']==o['run'] and v['textDigest']==o['renderDigest'] and all(i is None or i==v['event'] for i in (o['domEntry'],o['wireEntry'])),'answer')
check(v['event']!=u['event'] and u['storedRun'] in (None,o['run']) and c['inputObservation']==c['answerObservation']=='single','unique input and answer')
check(not any(row['run']==o['run'] for row in r['runFailures']), 'same-run failure')
rows=r['census']
check(len(rows)==2 and all(sum(z['event']==x['event'] and z['seq']==x['seq'] and z['onBranch'] is True and
      z['run']==x['storedRun'] and (z['key']==c['inputKey'] if i==0 else z['key']!=c['inputKey']) for z in rows)==1
      for i,x in enumerate((u,v))), 'unexplained message census')
held=r['custody'];pending=c['pending']
check(len(held)==len(pending)<=1 and all(z['run']==o['run'] and z['requestKey']==c['inputKey'] and
      z['inputDigest']==u['textDigest'] and z['pointer']==u['event'] and
      pending[i]==dict(state=z['state'],pointer=u['event']) for i,z in enumerate(held)),
      'unresolved or contradictory custody')
path=r['lineage']
check(bool(path) and path[-1]['event']==r['leaf'] and path[0]['parent'] is None,'path endpoints')
check(len({item['event'] for item in path})==len(path) and all(item['parent']==prev['event'] and item['seq']>prev['seq'] for prev,item in zip(path,path[1:])),'ordered active ancestry')
check(all(any(node['event']==item['event'] and node['seq']==item['seq'] for node in path) for item in (u,v)),'active input and reply')
check(z['lastRun']==o['run'] and z['activeRun'] is None and z['entryEnded']==z['ended']!=None and z['status']==z['windowStatus']==z['nodeStatus']=='done' and z['controlMatched'] is True,'durable terminal')
# No positive result on a provider-only failure, even when an independent read is possible.
if (chat['exit']==2 and t['status']=='incomplete' and t['failedPhase']=='provider-and-wire-close-cut' and
    t['reason'] in ('provider-input-block','provider-input-witness','provider-input-value','provider-input-runtime','provider-input-digest')):
 raise SystemExit("Unconfirmed: durable input, answer and terminal agree; provider input not verified.")
check(chat['exit']==0 and t['status']=='observed' and t['reason']==t['failedPhase']==None,'healthy exit and verdict')
p=o['provider']
check(p.get('scope')=='debug-ledger-window-only' and p['before']==0 and
      p['after']==p['cursor']==p['entries']==p['authoredTurns']==p['markerOccurrences']==1 and p['kind']=='agent-initial' and
      p['model']=='gpt-5.6-luna' and p['session']==o['session'] and p['outcome']=='success' and
      p['toolDeclarations']==0 and p['promptDigest']==o['send']['inputDigest'] and
      p['inputEvent']==u['event'] and p['inputSeq']==u['seq'] and
      ((p['inputParts']==1 and p['runtimeWitness'] is None) or
       (p['inputParts']==2 and p['runtimeWitness'] in path)) and
      p['transportPromptDigest']==p['expectedTransportDigest'] and
      isinstance(p['transportPromptDigest'],str) and re.fullmatch(r'[0-9a-f]{64}',p['transportPromptDigest']), 'observed ledger turn, not total provider calls')
print("Healthy single-chat receipts agree:",scope['run'],head,trial,sha(ob),pic['sha256'])
print("One observed mock ledger entry; final DOM match only. No history reconciliation, host disposal or fault-recovery claim.")


# All samples are from the disposable trial alone. They describe different
# instants; neither free counters nor their deltas qualify a failed write.
prev_end=0
for cut in ("initial","before","after"):
 sample=js("allocation-"+cut)
 check(sample["cut"]==cut and sample["attempt"]==trial and sample["revision"]==head and
       sample["fsid"]==storage["fsid"] and sample["stateDev"]==storage["stateDev"] and
       sample["loop"]==storage["loop"] and prev_end<sample["begin"]<=sample["end"],
       "Btrfs placement or observation order")
 prev_end=sample["end"]
 for group,kind in (("data",1),("metadata",4)):
  g=sample["groups"][group]
  check(all(type(g[k]) is int and g[k]>=0 for k in
        ("flags","total_bytes","bytes_used","bytes_reserved","bytes_pinned",
         "bytes_may_use","bytes_readonly","disk_total","disk_used")) and
        (g["flags"]&7)==kind and g["total_bytes"]>0, "separate Btrfs space groups")
post=js("store-after-close")
check(post["attempt"]==trial and post["fsid"]==storage["fsid"] and
      post["mainFile"]==r["mainFile"]==o["mainFile"] and post["observationSha256"]==sha(ob) and
      type(post["bytes"]) is int and post["bytes"]>0,"post-close database identity")
check(js("mount-release")==dict(attempt=trial,unmounted=True,joined=True,detached=True),
      "Btrfs release")

# Append evidence only after ALL healthy gates above. An offline re-read stays read-only.
def retain_known_cuts():
 import shutil,subprocess,tempfile,uuid
 env=os.environ
 repo=pathlib.Path(env['GITHUB_WORKSPACE']).resolve(strict=True)
 here=repo/'scripts/qa/chaos-claw'
 check(pathlib.Path(__file__).resolve(strict=True)==here/'healthy-readback.py' and
       env.get('RUNNER_ENVIRONMENT')=='github-hosted' and env.get('GITHUB_EVENT_NAME')=='workflow_dispatch' and
       env.get('GITHUB_REPOSITORY')=='openclaw/openclaw' and
       A==pathlib.Path(env['RUNNER_TEMP'])/'cc-healthy','trusted hosted readback scope')
 job=read('job').decode('ascii').splitlines()
 check(job==[str(scope['run']),env['GITHUB_RUN_ATTEMPT'],head,env['GITHUB_REF']] and
       job[0]==env['GITHUB_RUN_ID'] and job[2]==env['GITHUB_SHA'],'run, attempt, commit and ref')
 facts={}; missing=[]
 def witness(logical, ok, why, *locators):
  if not ok:
   missing.append(logical)
   return
  facts[logical]={'why':why,'sources':list(locators)}
 def obs(pointer):return 'observation.json#'+pointer
 # This is a support for a documented observation, not a model of necessary physical writes.
 state=storage.get('stateDev'); fsid=storage.get('fsid')
 try: canonical_uuid=isinstance(fsid,str) and str(uuid.UUID(fsid))==fsid and uuid.UUID(fsid).int!=0
 except ValueError: canonical_uuid=False
 witness('volume/state-btrfs',canonical_uuid and storage.get('backing')=='tmpfs' and
         type(storage.get('bytes')) is int and storage['bytes']>0 and isinstance(storage.get('loop'),str) and
         re.fullmatch(r'/dev/loop[0-9]+',storage.get('loop','')) and
         o['btrfsMagic']=='9123683e' and o['stateDev']==state!=o['evidenceDev'],
         'Supervisor identified the mounted volume; the guest observed the Btrfs type and state device.',
         'storage.json#/fsid','storage.json#/stateDev','storage.json#/loop','storage.json#/backing',
         obs('/btrfsMagic'),obs('/stateDev'))
 witness('store/sqlite-main',re.fullmatch(r'[0-9]+:[1-9][0-9]*',r['mainFile']) and
         r['mainFile']==o['mainFile'] and r['mainFile'].partition(':')[0]==state,
         'Fresh read selected the same main inode on the observed state device.',
         obs('/mainFile'),obs('/read/mainFile'),obs('/read/connection'),'storage.json#/stateDev',
         'store-after-close.json#/mainFile','store-after-close.json#/fsid')
 by_id={n['event']:i for i,n in enumerate(path)}
 lo=by_id[u['event']]; hi=by_id[v['event']]
 witness('turn/keyed-input',c['inputKey']==o['run']+':user' and u['matchesRpc'] is True and
         u['textDigest']==o['send']['inputDigest'] and p['inputEvent']==u['event'] and
         p['inputSeq']==u['seq']==path[lo]['seq'] and u['onBranch'] is True,
         'The exact RPC input, mock ledger and keyed active user row agree.',
         obs('/send'),obs('/provider/inputEvent'),obs('/provider/inputSeq'),
         obs('/read/control/inputKey'),obs('/read/control/inputs/0'),obs(f'/read/lineage/{lo}'))
 witness('turn/visible-answer',o['domJoin']=='entry-id-and-content' and
         o['domEntry']==v['event']==r['leaf'] and v['seq']==path[hi]['seq'] and
         v['storedRun']==o['send']['run'] and v['textDigest']==o['renderDigest'] and
         v['onBranch'] is True and z['lastRun']==v['storedRun'] and z['status']=='done',
         'Visible DOM entry and content identify the same run-stamped durable answer at the leaf.',
         obs('/domEntry'),obs('/renderDigest'),obs('/read/control/answers/0'),
         obs('/read/leaf'),obs('/read/terminal'),obs(f'/read/lineage/{hi}'))
 # Use the observed path slice, not a case-specific list of nodes or sequential event numbers.
 # Interior names describe path position, NOT a message type or a claim of cross-run identity.
 def role(i): return 'input' if i==lo else 'answer' if i==hi else 'interior-'+str(i-lo)
 if not lo<hi: missing.append('active-input-to-answer-path')
 for i in range(lo+1,hi+1):
  a,b=path[i-1],path[i]
  witness('edge/'+role(i-1)+'>'+role(i),b['parent']==a['event'] and
          type(a['seq']) is int and type(b['seq']) is int and a['seq']<b['seq'] and
          all(isinstance(n.get('eventDigest'),str) and re.fullmatch('[0-9a-f]{64}',n['eventDigest']) for n in (a,b)),
          'The next active row names the preceding row as its parent.',
          obs(f'/read/lineage/{i-1}'),obs(f'/read/lineage/{i}'))
 if len(facts)>10: missing.append('planner-atom-bound')
 # A missing join must not silently shrink the family to a stronger-looking support.
 family=[] if missing else [sorted(facts)]
 planner=here/'lineage-planner.ts'
 pin='0c880d68b2b96dd5d143df6f167de2e80a1a804c943b084797370b3ebfc74501'
 check(planner.resolve(strict=True)==planner and sha(planner.read_bytes())==pin,'trusted planner bytes')
 node=shutil.which('node');check(node and os.path.isabs(node),'trusted setup-node runtime')
 # Static operator code only. No module paths, JS, or candidate actions from OUT.
 glue="""import {readFileSync} from 'node:fs';
 if(process.version!=='v24.24.0') throw Error('node pin');
 const {structuralCuts}=await import(process.argv[1]);
 process.stdout.write(JSON.stringify(structuralCuts(JSON.parse(readFileSync(0,'utf8')),false)));"""
 result=subprocess.run([node,'--input-type=module','-e',glue,planner.as_uri()],cwd=repo,env={},
                       input=json.dumps(family).encode(),stdout=subprocess.PIPE,check=True,timeout=5)
 projection=parse(result.stdout)
 report={'schema':'sr01-healthy-known-cuts-v1','fact':'mounted-chat/durable-visible-answer-on-state',
         'run':job[0],'runAttempt':job[1],'commit':head,'trial':trial,'plannerSha256':pin,
         'membersSha256':member_hashes,'witnesses':facts,'knownSupports':family,'structure':projection,
         'cutReason':'Each cut intersects every recorded support; no member may be dropped. Unseen alternatives remain unknown.',
         'missingJoins':missing,'admittedMenu':[],
         'limits':['One snapshot and final DOM sample, not history reconciliation or physical causation.',
                   'Post-close identity and volume counters do not prove continuous inode identity or reservation causation.',
                   'No separate intervention admission or independently matched write target, syscall or metadata allocator receipt.']}
 # Publish complete bytes once; do not overwrite an earlier projection or healthy receipt.
 rawfd,tmpname=tempfile.mkstemp(dir=A,prefix='.known-cuts-')
 tmp=pathlib.Path(tmpname)
 try:
  with os.fdopen(rawfd,'wb') as f:
   f.write((json.dumps(report,sort_keys=True,allow_nan=False)+'\n').encode());f.flush();os.fsync(f.fileno())
  os.link(tmp,A/'healthy-known-cuts.json')
 finally: tmp.unlink()
 fd=os.open(A,os.O_RDONLY|os.O_DIRECTORY)
 try: os.fsync(fd)
 finally: os.close(fd)

 check(family and projection["scope"]=="known-only" and
       sorted(projection["cuts"])==[[member] for member in family[0]],"incomplete or miscomputed known-path cuts")

if os.environ.get('GITHUB_ACTIONS')=='true':
 retain_known_cuts()
