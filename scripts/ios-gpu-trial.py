import datetime, json, os, pathlib, re, shutil, signal, subprocess, sys, time

def emit(kind, **kw): print(json.dumps(dict(at=time.time(),event=kind,**kw)),flush=True)
def halt(p):
    if p.poll() is not None: return
    p.terminate()
    try: p.wait(90)
    except subprocess.TimeoutExpired:
        os.killpg(p.pid,signal.SIGKILL); p.wait();emit('observer-timeout',pid=p.pid)

def observe(udid,folder,threads,live):
    done=False
    def stop(*args):
        nonlocal done
        done=True
    signal.signal(signal.SIGTERM,stop);signal.signal(signal.SIGINT,stop)
    ps=subprocess.run(['ps','-ax','-o','pid=,comm='],capture_output=True,text=True,check=True,timeout=5)
    pids=[int(s.split(None,1)[0]) for s in ps.stdout.splitlines() if s.strip() and s.split(None,1)[-1].rsplit('/',1)[-1]=='launchd_sim']
    if len(pids)!=1:emit('sim-launchd-not-unique',count=len(pids));return 2
    parent=pids[0];emit('scope',udid=udid,launchd=parent)
    processes={};scr=pathlib.Path(__file__).parent
    try:
        for name,args in [('scheduler',['start',folder]),('sample',[str(parent),folder,threads])]:
            with open(pathlib.Path(folder)/(name+'.stderr'),'wb') as out:
                p=subprocess.Popen(['python3',scr/('ios-gpu-'+name+'.py'),*args],stdout=out,stderr=subprocess.STDOUT,start_new_session=True)
            processes[name] = p
        begun=time.monotonic()
        while not done and time.monotonic()-begun<240:
            if os.path.isfile(live):
                with open(live,'rb') as f:
                    f.seek(max(0,os.path.getsize(live)-262144)); buf=f.read()
                if re.search(rb"testReleaseChatScreenshot\]' (passed|failed) \(",buf): break
            time.sleep(.4)
        emit('observation-ended',seconds=round(time.monotonic()-begun,2))
    finally:
        for name, p in reversed(processes.items()):
            if name == 'scheduler' and os.path.isfile(live):
                # xctrace owns the recording time limit and saves the document on exit.
                # The scheduler worker enforces its own startup, disk and finalization limits.
                p.wait()
            else:
                halt(p)
        emit('observer-exits',codes=[p.returncode for p in processes.values()])
    return 0

def match(log,mermaid,bundle,udid,destination):
    text=pathlib.Path(log).read_text(errors='replace') if os.path.isfile(log) else ''
    m=re.search(r"Test Case '[^\n]* testReleaseChatScreenshot\]' started\.(.*?Test Case '[^\n]* testReleaseChatScreenshot\]' (passed|failed) \()",text,re.S)
    app_pids=set(map(int,re.findall(r'pid[:= ]+(\d+)',m[1]))) if m else set()
    rs=[]
    if os.path.isfile(mermaid):
        for l in pathlib.Path(mermaid).read_text(errors='replace').splitlines():
            try:rs.append(json.loads(l))
            except ValueError:pass
    ids=sorted(app_pids & {r.get('pid') for r in rs});hits=set();sources=[]
    pat=re.compile(rb'(20\d\d-\d\d-\d\d \d\d:\d\d:\d\d\.\d+[+-]\d{4}) OpenClaw\[(\d+):[^\n]{0,150}?GPUProcessProxy::didBecomeUnresponsive: GPUProcess with PID (\d+) became unresponsive')
    for obj in pathlib.Path(bundle).glob('Data/data.*'):
        if obj.stat().st_size>40000000:continue
        b=obj.read_bytes()
        if b.startswith(bytes.fromhex('28b52ffd')):
            if not shutil.which('zstd'): continue
            p=subprocess.run(['zstd','-dq'],input=b,stdout=subprocess.PIPE,stderr=subprocess.DEVNULL,timeout=12);b=p.stdout
        if any(('OpenClaw['+str(pid)+':').encode() in b for pid in ids): sources.append('chat-xcresult')
        hits.update((a.decode(),int(b),int(c)) for a,b,c in pat.findall(b))
    if not any(app in ids for _,app,_ in hits):
        try:
            p=subprocess.run(['xcrun','simctl','spawn',udid,'log','show','--last','6m','--style','ndjson','--predicate','process == "OpenClaw" AND eventMessage CONTAINS "GPUProcessProxy::didBecomeUnresponsive"'],capture_output=True,text=True,timeout=18)
            for line in p.stdout.splitlines():
                try: row=json.loads(line)
                except ValueError:continue
                h=re.search(r'GPUProcess with PID (\d+) became unresponsive',row.get('eventMessage',''))
                if h and row.get('processID'): hits.add((row['timestamp'],int(row['processID']),int(h[1])));sources.append('sim-log')
        except subprocess.TimeoutExpired:pass
    evidence=[]
    for at,app,gpu in sorted(hits):
        try:
            # Python 3.9 requires a colon in the offset written as ±HHMM by XCTest.
            stamp=datetime.datetime.fromisoformat(re.sub(r'([+-]\d\d)(\d\d)$', r'\1:\2', at).replace('Z', '+00:00'))
            if stamp.tzinfo is None: continue
            kill=stamp.timestamp()
        except (ValueError,TypeError):continue
        for r in rs:
            if app not in ids or r.get('pid')!=app or r.get('event')!='javascript-returned':continue
            watchdog=next((w.get('at') for w in rs if w.get('pid')==app and w.get('job')==r.get('job') and w.get('event')=='watchdog-expired'),None)
            if watchdog and r['at']<=kill<=watchdog:evidence.append(dict(app=app,pid=gpu,js=r['at'],kill=kill,watchdog=watchdog))
    out=dict(chat=m[2] if m else 'unknown',chatPids=ids,events=sorted(hits),matched=evidence,consoleSources=sorted(set(sources)))
    pathlib.Path(destination).write_text(json.dumps(out)+chr(10));emit('trial',**out)
    return 0 if evidence else 1

if __name__=='__main__':sys.exit((observe if sys.argv[1]=='observe' else match)(*sys.argv[2:]))
