# Operator-side evidence readback, not a launcher. Never run guest code here.
import hashlib,json,os,pathlib,re,stat,struct,sys
import time
mode=sys.argv[2:] if len(sys.argv)>=2 else ['invalid']
want_writer=mode in (['--live','--writer'],['--require-live','--writer'])
if want_writer: mode=mode[:-1]
if mode not in ([],['--live'],['--require-live']): raise SystemExit("usage: healthy-readback.py OUT [--live|--require-live]")
live=mode==['--live']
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
storage=js("storage")
ob=read("observation.json");o=parse(ob)
check(o['attempt']==trial and o['pin']==head and
      o['wireCounts']==dict(sends=1,ordinary=1,selected=1,replies=1,terminals=1,gaps=0),'attempt and one send')
check(not (A/"read-incomplete.json").exists(),"incomplete snapshot retained")
if live:
 check(os.environ.get('GITHUB_ACTIONS')=='true' and
       not any((A/n).exists() for n in ('terminal.json','chat.json','cleanup.json','allocation-after.json',
                                        'store-after-close.json','mount-release.json','live-joined.json')),
       'not an active hosted checkpoint')
else:
 chat=js("chat");cleanup=js("cleanup");t=js("terminal")
 check(type(chat.get("exit")) is int and chat["unloaded"] is True,"independent chat exit/service")
 check(cleanup.get("attempt")==trial and all(cleanup.get(k) is True for k in ("joined","detached","removed")),"supervisor cleanup")
 check(t["attempt"]==trial and t["observationSha256"]==sha(ob),"attempt and observation bytes")
 # Supervisor also checks stdout against these exact terminal bytes after child exit.
 check(t['schema']=='one-chat-terminal-v2' and t['pin']==head and 0<t['workMs']<=160000 and 0<=t['cleanupMs']<=45000 and 0<t['elapsedMs']<=205000,'terminal')
 check(t['clickState']=='returned' and t['wireCounts']==o['wireCounts'],'single send and final')
 check(t['cleanup']==dict(gateway='confirmed-stopped',browser='closed',mock='closed'),'close')
 if want_writer:
  check('writerPeerFailure' in t and t['writerPeerFailure'] is None,'writer peer loss during selected capture')
  child=t['writerChild'];c=child.get('close')
  check(child.get('registered') is True and type(child.get('pid')) is int and child['pid']==o['pid'] and
        child.get('attachment')=='attached' and 'nativeError' in child and child['nativeError'] is None and
        child.get('stopResult')==dict(process='confirmed-stopped',errors=0) and type(c) is dict and
        set(c)=={'code','signal'} and ((type(c['code']) is int and c['signal'] is None) or
        (c['code'] is None and type(c['signal']) is str and re.fullmatch(r'SIG[A-Z0-9]+',c['signal']))),
        'registered gateway lacks a clean owned stop and observed close')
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
if (not live and chat['exit']==2 and t['status']=='incomplete' and t['failedPhase']=='provider-and-wire-close-cut' and
    t['reason'] in ('provider-input-block','provider-input-witness','provider-input-value','provider-input-runtime','provider-input-digest')):
 raise SystemExit("Unconfirmed: durable input, answer and terminal agree; provider input not verified.")
if not live: check(chat['exit']==0 and t['status']=='observed' and t['reason']==t['failedPhase']==None,'healthy exit and verdict')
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
if not live:
 print("Healthy single-chat receipts agree:",scope['run'],head,trial,sha(ob),pic['sha256'])
 print("One observed mock ledger entry; final DOM match only. No history reconciliation, host disposal or fault-recovery claim.")


# All samples are from the disposable trial alone. They describe different
# instants; neither free counters nor their deltas qualify a failed write.
prev_end=0
for cut in (("initial","before") if live else ("initial","before","after")):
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
if not live:
 post=js("store-after-close")
 check(post["attempt"]==trial and post["fsid"]==storage["fsid"] and
       post["mainFile"]==r["mainFile"]==o["mainFile"] and post["observationSha256"]==sha(ob) and
       type(post["bytes"]) is int and post["bytes"]>0,"post-close database identity")
 check(js("mount-release")==dict(attempt=trial,unmounted=True,joined=True,detached=True),
       "Btrfs release")

def ns(s):
 check(isinstance(s,str) and re.fullmatch(r'[1-9][0-9]{0,19}',s),'monotonic ns')
 return int(s)
def check_answer_writer(held,opening,ready):
 import uuid
 def uid(value):
  try:return type(value) is str and str(uuid.UUID(value))==value
  except ValueError:return False
 def nonneg(value):return type(value) is int and value>=0
 def line_hash(value):return sha(json.dumps(value,separators=(',',':'),ensure_ascii=True,allow_nan=False).encode('ascii'))
 arm=js('writer-arm'); packet=o['answerWriter']; rows=packet['rows']
 check(arm['schema']=='healthy-answer-arm-v1' and packet['schema']=='healthy-answer-seal-v1' and
       packet['scope']=='retrospective' and packet['complete'] is True and
       packet['armSha256']==member_hashes['writer-arm.json'] and arm['attempt']==trial and arm['pin']==head and
       arm['session']==o['session'] and arm['key']==o['key'] and arm['answerDigest']==o['renderDigest'] and
       arm['mainFile']==held['mainFile']==r['mainFile'] and held['fsid']==storage['fsid'] and
       arm['pid']==packet['pid']==held['pid']==o['pid'] and
       arm['processBirth']==packet['processBirth']==held['startTicks']==opening['startTicks'],
       'independent later supervisor and arm binding')
 check(isinstance(rows,list) and nonneg(packet['count']) and 1<=len(rows)==packet['count']<=32 and
       line_hash(rows)==packet['rowsSha256'] and nonneg(arm['count']) and 2<=arm['count']<len(rows) and
       line_hash(rows[:arm['count']])==arm['prefix'] and
       nonneg(arm['firstCount']) and arm['firstCount']<0x40000000 and nonneg(arm['finalWord']) and arm['finalWord']==0 and
       ns(arm['armQueryNs'])<=ns(arm['cutNs'])<=ns(arm['armedNs'])<ns(packet['sendStartNs'])<ns(arm['armDeadlineNs']) and
       0<ns(arm['armDeadlineNs'])-ns(arm['armQueryNs'])<=160_000_000_000,'pre-send prefix and bounded credit drain')
 check(all(nonneg(x['seq']) and x['seq']==i and x['attempt']==trial and uid(x['source']) and ns(x['monoNs'])>0
           for i,x in enumerate(rows)), 'writer sequence')
 ready_rows=[x for x in rows if x['kind']=='ready']
 check(rows[0]['kind']=='ready' and rows[0]['role']=='gateway' and
       all(x['kind'] in ('ready','endpoint-target') and ns(x['monoNs'])<=ns(arm['armedNs']) for x in rows[:arm['count']]) and
       len({x['source'] for x in ready_rows})==len(ready_rows) and
       sum(x['role']=='gateway' for x in ready_rows)==1,'unique pre-send endpoint prefix')
 warm=rows[:arm['count']]
 routes=[x for x in warm if x['kind']=='endpoint-target']
 check(len(routes)==1,'missing or competing pre-send creation route')
 route=routes[0]
 check(nonneg(arm['routeSlot']) and nonneg(arm['readySlot']) and
       nonneg(route['readySlot']) and 0<route['readySlot']<route['seq'] and
       route['seq']==arm['routeSlot'] and route['readySlot']==arm['readySlot'] and
       route['operation']=='creation-replace' and route['session']==arm['session'] and
       route['key']==arm['key'] and route['mainFile']==arm['mainFile'] and
       nonneg(route['actor']) and nonneg(route['request']), 'creation receipt for exact key, session and file')
 selected=warm[route['readySlot']]
 check(selected['kind']=='ready' and selected['role'] in ('thread','shared-host') and
       selected['source']==route['source']==arm['source'] and selected['seq']==route['readySlot'] and
       ns(selected['monoNs'])<=ns(route['monoNs'])<=ns(arm['armedNs']), 'creation receipt and ready slot disagree')
 chain=[x for x in rows[arm['count']:] if x['kind']!='ready']
 check([x['kind'] for x in chain]==['candidate','granted','fresh','native-commit','installed','end'],
       'missing, unconfirmed or competing selected write')
 dec,grant,fresh,native,install,end=chain
 check(all(all(x[k]==dec[k] for k in ('attempt','source','actor','request','readySlot','turn','command',
       'session','key','run','event','mainFile','digest','messageDigest')) for x in chain) and
       nonneg(dec['actor']) and nonneg(dec['request']) and nonneg(dec['readySlot']) and
       0<dec['readySlot']<arm['count'] and dec['turn']=='C' and uid(dec['command']) and
       dec['session']==arm['session'] and dec['key']==arm['key'] and dec['run']==o['send']['run'] and
       dec['event']==v['event']==opening['domEntry']==ready['opening']['read']['leaf'] and
       dec['mainFile']==arm['mainFile'] and dec['digest']==v['textDigest']==o['renderDigest'] and
       re.fullmatch('[a-f0-9]{64}',dec['messageDigest']), 'one decoded real answer')
 src=rows[dec['readySlot']];host=rows[0]
 check(src['kind']=='ready' and src['role'] in ('thread','shared-host') and src['source']==arm['source']==dec['source'] and arm['readySlot']==dec['readySlot'] and
       src['source']!=host['source'] and src['pid']==host['pid']==held['pid'] and
       src['processBirth']==host['processBirth']==held['startTicks'] and src['tid']!=src['pid'] and
       nonneg(src['nodeThreadId']) and src['nodeThreadId']>0 and nonneg(src['tid']) and src['tid']>0 and
       ns(src['taskBirth']) and uid(src['boot']) and
       all(src[k]==host[k]==held[k] for k in ('pidNs','mountNs','boot')), 'actual ready writer isolate and process birth')
 early=js('store-before-send')
 check(early['armSha256']==packet['verifiedArmSha256']==packet['armSha256'] and
       early['attempt']==trial and early['revision']==head and early['fsid']==held['fsid'] and
       early['mainFile']==arm['mainFile'] and early['startTicks']==src['processBirth'] and
       all(early[k]==src[k]==arm[k]==held[k] for k in ('pid','tid','taskBirth','boot','pidNs','mountNs')) and
       early['source']==arm['source']==src['source'] and arm['nodeThreadId']==src['nodeThreadId'] and
       all(early[k]==arm[k] for k in ('readySlot','routeSlot','prefix')) and
       nonneg(early['writeHandles']) and early['writeHandles']>0 and
       nonneg(early['begin']) and nonneg(early['end']) and
       ns(arm['armedNs'])<=early['begin']<=early['end']<=ns(packet['verifiedNs'])
       <=ns(packet['sendStartNs'])<ns(arm['armDeadlineNs']), 'pre-click supervisor writer receipt')
 if not live:
  check(t['verifiedWriterArm']==dict(sha256=early['armSha256'],verifiedNs=packet['verifiedNs']),
        'terminal writer verification differs')
 check('transaction' not in dec and 'generation' not in dec and uid(grant['transaction']) and
       uid(grant['generation']) and grant['openedRole']=='main' and
       all(x['transaction']==grant['transaction'] and x['generation']==grant['generation'] for x in chain[1:]) and
       type(fresh['appended']) is int and fresh['appended']==1 and
       nonneg(install['nativeSlot']) and install['nativeSlot']==native['seq'] and
       type(end['installed']) is int and end['installed']==1 and type(end['bad']) is int and end['bad']==0 and
       type(end['executeReturned']) is int and end['executeReturned']==1 and end['outcome']=='committed' and
       ns(packet['sendStartNs'])<=ns(dec['monoNs'])<=ns(grant['monoNs'])<=ns(fresh['monoNs'])<=ns(native['loNs'])
       <=ns(native['hiNs'])<=ns(native['monoNs'])<=ns(install['monoNs'])<=ns(end['monoNs']),
       'post-grant pre-write, appended:true, outer COMMIT and actual actor installation')
 rr=packet['read']; ix=next((n for n in path if n['event']==dec['event'] and n['seq']==v['seq']),None)
 check(ix and rr['session']==dec['session'] and rr['run']==dec['run'] and rr['mainFile']==held['mainFile'] and
       rr['event']==rr['leaf']==r['leaf']==dec['event'] and rr['seq']==v['seq'] and rr['digest']==dec['digest'] and
       rr['messageDigest']==dec['messageDigest'] and rr['eventDigest']==ix['eventDigest'] and
       ns(end['monoNs'])<=ns(rr['begin'])<=ns(rr['end'])<=ns(opening['read']['begin']) and
       ns(rr['end'])<=held['begin'], 'fresh exact-key read and independent later writable inode observation')
 return {'writerSource':src['source'],'readySlot':src['seq'],'routeSlot':route['seq'],
         'creationActor':route['actor'],'creationRequest':route['request'],'actor':dec['actor'],'request':dec['request'],
         'command':dec['command'],'event':dec['event'],'transaction':grant['transaction'],'generation':grant['generation'],
         'armSha256':packet['armSha256'],'slotsSha256':packet['rowsSha256'],'grantNs':grant['monoNs'],
         'commitEndNs':native['hiNs'],'laterOpenSampleBeginNs':str(held['begin']),'pendingAtLiveCut':'not-established'}

def equal_sample(sample,older):
 rr=sample['read']
 check(all(rr[k]==r[k] for k in ('kind','coverage','phase','session','sessionKey','attempt','mainFile',
       'leaf','lastSequence','control','lineage','census','custody','runFailures','gaps','clock')) and
       rr['request'] and rr['connection'] and rr['request']!=older['request'] and
       rr['connection']!=older['connection'] and ns(older['end'])<=ns(rr['begin'])<=ns(rr['end'])<=ns(sample['sampledNs']),
       'independent, matching live WAL snapshot')
 check(all(rr['terminal'][k]==z[k] for k in ('lastRun','activeRun','entryEnded','ended','status','windowStatus','nodeStatus','controlMatched'))
       and sample['wireCounts']==o['wireCounts'] and sample['cursor']==p['cursor'] and
       sample['domEntry']==o['domEntry']==v['event']==r['leaf'] and sample['renderDigest']==o['renderDigest'] and
       type(sample['bootSequence']) is int and sample['bootSequence']>=0 and ns(sample['startTicks'])>0,
       'live process, paired answer, census and terminal')

has_live=live or mode==['--require-live'] or ('liveCheckpoint' in t if not live else False) or (A/'live-ready.json').exists()
if has_live:
 ready=js('live-ready'); opening=ready['opening']; ready_sha=member_hashes['live-ready.json']
 check(ready['schema']=='cc-healthy-live-ready-v1' and ready['attempt']==trial and ready['pin']==head and
       ready['observationSha256']==sha(ob) and ready['clickState']=='returned' and ready['admittedMenu']==[] and
       all(ready[k]==o[k] for k in ('pid','session','key','run','rpc','mainFile')) and
       ready['startTicks']==opening['startTicks'] and type(ready['uid']) is int and ready['uid']>0 and
       re.fullmatch(r'[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}',ready['challenge']), 'bound live offer')
 equal_sample(opening,r)
 held_db=js('store-live')
 check(held_db['readySha256']==ready_sha and held_db['attempt']==trial and held_db['revision']==head and
       held_db['observationSha256']==sha(ob) and held_db['pid']==ready['pid'] and
       held_db['startTicks']==opening['startTicks'] and held_db['mainFile']==r['mainFile'] and
       held_db['fsid']==storage['fsid'] and type(held_db['writeHandles']) is int and held_db['writeHandles']>0,
       'independently sampled live gateway and writable file')
 check(type(held_db['begin']) is int and type(held_db['end']) is int and
       ns(opening['sampledNs'])<=held_db['begin']<=held_db['end']<ns(ready['untilNs']) and
       0<ns(ready['untilNs'])-ns(opening['sampledNs'])<=20_000_000_000,'live observation window')
 if want_writer or 'answerWriter' in o or (A/'writer-arm.json').exists():
  writer_join=check_answer_writer(held_db,opening,ready)
 if live: check(time.monotonic_ns()<ns(ready['untilNs']),'expired live checkpoint')
 else:
  done=js('live-joined'); live_report=js('healthy-live-known-cuts')
  check(done['schema']=='cc-healthy-live-joined-v1' and done['action']=='inspected-close' and done['admittedMenu']==[] and
        all(done[k]==ready[k] for k in ('attempt','pin','pid','session','key','run','challenge','observationSha256')) and
        done['readySha256']==ready_sha and done['reportSha256']==member_hashes['healthy-live-known-cuts.json'] and
        t.get('liveCheckpoint')==dict(readySha256=ready_sha,reportSha256=done['reportSha256'],
                                      joinedSha256=member_hashes['live-joined.json']),'live-to-close custody')
  if want_writer or 'answerWriter' in o or (A/'writer-arm.json').exists():
   import base64
   selection=js('healthy-nomination'); chosen=selection['result']['nomination']; nom_control=chosen['control']
   report_sha=member_hashes['healthy-live-known-cuts.json']; selection_sha=member_hashes['healthy-nomination.json']
   canon=lambda x:json.dumps(x,sort_keys=True,separators=(',',':'),ensure_ascii=True,allow_nan=False).encode('ascii')
   payload=canon(chosen)
   frame=('CC_HEALTHY_LIVE_DECISION_V2 '+ready_sha+' INSPECTED_CLOSE '+report_sha+' '+selection_sha+' '+
          storage['fsid']+' ').encode('ascii')+base64.urlsafe_b64encode(payload).rstrip(b'=')+b'\n'
   check(0<len(payload)<=2816 and len(frame)<=4096 and done['frameSha256']==sha(frame) and
         done['nominationSha256']==selection_sha and done['supervisorFsid']==held_db['fsid']==storage['fsid'] and
         canon(done['continuation'])==canon(dict(decision='INSPECTED_CLOSE',admittedMenu=[],nomination=chosen)) and
         canon(selection['result'])==canon(done['continuation']) and
         selection['pins']['reportSha256']==chosen['report']==report_sha and
         selection['pins']['readySha256']==chosen['ready']==ready_sha and
         selection['pins']['observationSha256']==chosen['observation']==sha(ob) and
         selection['pins']['trial']==trial and selection['pins']['revision']==head and
         nom_control['attempt']==trial and nom_control['revision']==head and nom_control['source']==writer_join['writerSource'] and
         nom_control['generation']==writer_join['generation'] and nom_control['command']==writer_join['command'] and
         nom_control['event']==writer_join['event']==opening['domEntry']==opening['read']['leaf'] and
         all(nom_control[k]==o[k] for k in ('pid','session','key','rpc','run','epoch','mainFile')) and
         nom_control['birth']==held_db['startTicks'] and nom_control['fsid']==storage['fsid'],
         'supervisor nomination was not bound to the original live C continuation')
  ending=done['ending']; equal_sample(ending,opening['read'])
  check(ending['read']['request']!=r['request'] and ending['read']['connection']!=r['connection'] and
        held_db['end']<=ns(ending['read']['begin']) and ns(ending['sampledNs'])<ns(ready['untilNs']) and
        all(ending[k]==opening[k] for k in ('startTicks','bootSequence')),'live receipt brackets')
  live_inputs=('scope.json','storage.json','observation.json','answer.png','allocation-initial.json',
               'allocation-before.json','live-ready.json','store-live.json','job')
  if want_writer or 'answerWriter' in o or (A/'writer-arm.json').exists(): live_inputs+=('writer-arm.json','store-before-send.json')
  for name in live_inputs: read(name)
  check(live_report['schema']=='sr01-live-healthy-known-cuts-v1' and live_report['readySha256']==ready_sha and
        live_report['observationSha256']==sha(ob) and live_report['admittedMenu']==[] and
        live_report['missingJoins']==[] and live_report['commit']==head and live_report['trial']==trial and
        live_report['membersSha256']=={name:member_hashes[name] for name in live_inputs},'live input custody')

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
  sources=list(locators)
  if live:
   for ref in locators:
    if ref.startswith('observation.json#/read/'):
     sources.append('live-ready.json#/opening/read/'+ref.split('#/read/',1)[1])
   if logical=='turn/visible-answer': sources.extend(('live-ready.json#/opening/domEntry','live-ready.json#/opening/renderDigest'))
   if logical=='turn/keyed-input': sources.append('live-ready.json#/opening/cursor')
  facts[logical]={'why':why,'sources':sources}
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
         *(('store-live.json#/mainFile','store-live.json#/fsid','store-live.json#/writeHandles') if live else
           ('store-after-close.json#/mainFile','store-after-close.json#/fsid')))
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
 if want_writer or 'answerWriter' in o or (A/'writer-arm.json').exists():
  report['healthyWriterJoin']=writer_join
  if not live: check(live_report.get('healthyWriterJoin')==writer_join,'writer join changed after close')
 if live:
  check(family and not missing and projection['scope']=='known-only' and
        sorted(projection['cuts'])==[[member] for member in family[0]],'live known-only complete')
  report.update(schema='sr01-live-healthy-known-cuts-v1',readySha256=ready_sha,observationSha256=sha(ob),
                phase='provisional-before-close',limits=[
                'Live samples and one matched writable main file only. No closure, retention, or continuous identity claim.',
                'No pressure, write, reservation, syscall attribution or intervention authority.'])
  check(time.monotonic_ns()<ns(ready['untilNs']),'expired before live retention')
 elif has_live:
  check(live_report['knownSupports']==family and live_report['structure']==projection and
        live_report['plannerSha256']==pin and [live_report['run'],live_report['runAttempt']]==job[:2],
        'live and final logical projection differ')
 # Publish complete bytes once; do not overwrite an earlier projection or healthy receipt.
 rawfd,tmpname=tempfile.mkstemp(dir=A,prefix='.known-cuts-')
 tmp=pathlib.Path(tmpname)
 try:
  with os.fdopen(rawfd,'wb') as f:
   f.write((json.dumps(report,sort_keys=True,allow_nan=False)+'\n').encode());f.flush();os.fsync(f.fileno())
  os.link(tmp,A/('healthy-live-known-cuts.json' if live else 'healthy-known-cuts.json'))
 finally: tmp.unlink()
 fd=os.open(A,os.O_RDONLY|os.O_DIRECTORY)
 try: os.fsync(fd)
 finally: os.close(fd)

 check(family and projection["scope"]=="known-only" and
       sorted(projection["cuts"])==[[member] for member in family[0]],"incomplete or miscomputed known-path cuts")

if os.environ.get('GITHUB_ACTIONS')=='true':
 retain_known_cuts()
 if live: check(time.monotonic_ns()<ns(ready['untilNs']),'expired after live retention')
