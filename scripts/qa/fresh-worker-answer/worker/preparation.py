import os,sys,ctypes,json,hashlib,time,signal,subprocess as sp,selectors,re
from pathlib import Path
from .stream_receipt import Logs


def prepare_frozen(root, c, pnpm):
    from .contract import ARGV, IMAGE, PIN, REPO_DIGEST, need
    w=c/'private'
    digest=lambda p:hashlib.sha256(p.read_bytes()).hexdigest()
    def get(*args): return sp.check_output(args,text=True,stderr=sp.DEVNULL,timeout=5).strip()
    def save(file,obj):
     with (c/file).open('x') as f: json.dump(obj,f,indent=2); f.write('\n')
    need(__debug__ and sys.executable=='/usr/bin/python3' and root==Path.cwd()==root.resolve(), 'unqualified prep interpreter or cwd')
    need(get('/usr/bin/node','--version')=='v26.12.1','unqualified Node executable')
    assert get('git','rev-parse','HEAD')==PIN
    assert get('env','GIT_OPTIONAL_LOCKS=0','git','status','-sb')==json.loads((c/'stage.json').read_bytes())['status']
    assert digest(Path(get('git','rev-parse','--git-path','index')))==json.loads((c/'stage.json').read_bytes())['rawIndexAfter']
    sp.run(['sha256sum','--quiet','-c',str(Path(__file__).with_name('source.sha256'))],check=True)
    assert os.getuid()!=0 and get('uname','-s')=='Linux'
    assert w.parent.resolve()==c and all(x.stat().st_dev==root.stat().st_dev and x.resolve()==x for x in w.iterdir())
    assert not json.loads((c/'before-state.json').read_text())['existing']
    ii=json.loads(get('podman','--remote=false','image','inspect',IMAGE))[0]
    assert 'sha256:'+ii['Id'].removeprefix('sha256:')==IMAGE and REPO_DIGEST in ii['RepoDigests'] and ii['Os']=='linux' and ii['Architecture']=='amd64'
    sec=json.loads(get('podman','--remote=false','info','--format','{{json .Host.Security}}')); assert sec['rootless']
    selector=json.loads((c/'stage.json').read_bytes())['fixture']; assert selector==ARGV[-1]
    srcs=['scripts/lib/vitest-isolated-build.mts','scripts/lib/vitest-build-prerequisites.mts','scripts/lib/vitest-process-env.mts','scripts/lib/vitest-runtime-selection.mts','test/vitest/vitest.ui-paths.mjs','test/vitest/vitest.startup-corpus-paths.mjs','test/vitest/vitest.pattern-file.ts','scripts/lib/vitest-cli-mode.mts','scripts/lib/vitest-isolated.mts','scripts/lib/vitest-isolated-entry.mts']
    pins=Path(__file__).with_name('candidate.sha256')
    from .coordinator import CANDIDATE_MANIFEST
    need(digest(pins)==CANDIDATE_MANIFEST,"candidate manifest changed")
    candidate={n:h for h,n in (line.split("  ",1) for line in pins.read_text().splitlines())}
    for f in srcs:
        if f in candidate:
            need(digest(root/f)==candidate[f] and get('git','rev-parse',':'+f)==get('git','hash-object',f),"changed planner source")
        else:
            need(get('git','rev-parse','HEAD:'+f)==get('git','hash-object',f),"base planner source drift")
    inventory=(root/srcs[1]).read_text().split('export function includesRuntimeConfig')[0]+(root/srcs[5]).read_text()
    assert Path(selector).name not in inventory
    bin=pnpm.resolve(strict=True); bh=digest(bin)
    assert bh=='8cca52dc2aab0081ac153a3c7ad36224cd72b6d7cfea413746b7b97f6a3d8942'
    (w/'bin').mkdir(); (w/'bin/pnpm').symlink_to(bin)
    env={k:v for k,v in os.environ.items() if k.lower() in {'http_proxy','https_proxy','all_proxy','no_proxy','node_extra_ca_certs','ssl_cert_file','ssl_cert_dir','node_use_env_proxy','curl_ca_bundle','requests_ca_bundle'}}
    env.update(PATH=str(w/'bin')+':/usr/bin:/bin',HOME=str(w/'home'),TMPDIR=str(w/'tmp'),XDG_CACHE_HOME=str(w/'cache'),XDG_CONFIG_HOME=str(w/'config'),XDG_DATA_HOME=str(w/'data'),XDG_STATE_HOME=str(w/'state'),PNPM_HOME=str(w/'pnpm'),GIT_OPTIONAL_LOCKS='0',CI='1',LANG='C.UTF-8',LC_ALL='C.UTF-8',npm_execpath=str(bin),PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD='1',COREPACK_ENABLE_NETWORK='0')
    assert sp.check_output([str(bin),'--version'],env=env,text=True).strip()=='12.15.0'
    assert ctypes.CDLL(None,use_errno=True).prctl(36,1,0,0,0)==0
    def kids():
     return [int(x) for x in Path('/proc/thread-self/children').read_text().split()]
    assert not kids()
    save('admission.json',dict(head=PIN,uid=os.getuid(),node=get('/usr/bin/node','--version'),
     pnpm={'native':True,'version':'12.15.0','sha256':bh},imageId=IMAGE,repoDigest=REPO_DIGEST,
     sources={f:digest(root/f) for f in srcs},rootless=True,sameDevice=True,commandNotYetRun=ARGV))
    args=[str(bin),'install','--frozen-lockfile','--store-dir',str(w/'store')]
    start=time.monotonic(); save('prep-start.json',dict(utc=time.strftime('%FT%TZ',time.gmtime()),command=['<verified native pnpm 12.15.0>',*args[1:-1],'<private same-filesystem store>'],deadlineSeconds=900))
    logs=Logs(c,"prep")
    p=sp.Popen(args,env=env,stdin=sp.DEVNULL,stdout=sp.PIPE,stderr=sp.PIPE,start_new_session=True)
    s=selectors.DefaultSelector(); counters={}; buffers={}; info=[]; codes=set()
    for stream,file in [('stdout',p.stdout),('stderr',p.stderr)]:
     s.register(file,selectors.EVENT_READ,stream); counters[stream]=0; buffers[stream]=b''
    def classify(line):
     t=line.decode('utf-8','replace')
     for code in re.findall(r'\b(?:ERR_PNPM_[A-Z0-9_]+|EAI_AGAIN|ECONNRESET|ECONNREFUSED|ENOTFOUND|ETIMEDOUT|CERT_[A-Z0-9_]+|UNABLE_TO_[A-Z0-9_]+|SELF_SIGNED_CERT_IN_CHAIN|EACCES|ENOSPC|EXDEV|ENOENT|E404|E403|E401|E502|E503|E504)\b',t): codes.add(code)
     for pattern,kind in [('too (?:young|new)|minimum.?release.?age|released less than','release-age'),('integrity check|integrity mismatch','integrity'),('Proxy Authentication Required','proxy authentication'),('unable to verify|certificate|tls handshake','TLS'),('lockfile is up to date','lockfile up to date'),('resolution step is skipped','resolution skipped'),('fetch|tarball','fetch'),('network','network'),('deprecated','deprecation'),('blocked by|request blocked|access denied','access denied'),('not found in the cache','not in cache'),('will retry','retry reported by pnpm'),('not match|outdated lockfile','mismatch'),('unsupported|unknown option','unsupported setting'),('same filesystem|different (?:file)?systems?|different devices','same-device'),('forbidden','forbidden')]:
      if re.search(pattern,t,re.I) and kind not in info: info.append(kind)
     for v in re.findall(r'(?:HTTP(?:/\d(?:\.\d)?)?\s+|(?:status(?: code)?)[\s:=]+|\s-\s)([45]\d\d)\b',t,re.I):
      codes.add('HTTP '+v)
    deadline=False; terminal=None
    while True:
     t=time.monotonic()-start
     if t>=900: deadline=True; break
     if not s.get_map() and p.poll() is not None: break
     for key,_ in s.select(min(1,max(0,900-t))):
      x=os.read(key.fileobj.fileno(),65536); k=key.data
      if not x:
       classify(buffers[k]); s.unregister(key.fileobj);key.fileobj.close();continue
      logs.push(k,x); counters[k]+=len(x); lines=re.split(b'[\n\r]',buffers[k]+x)
      buffers[k]=lines.pop()[-65536:]
      for line in lines: classify(line)
     if not s.get_map() and p.poll() is None: time.sleep(.1)
    terminal=p.poll()
    if deadline:
     try: os.killpg(p.pid,signal.SIGTERM)
     except ProcessLookupError: pass
     try: terminal=p.wait(timeout=5)
     except sp.TimeoutExpired:
      try: os.killpg(p.pid,signal.SIGKILL)
      except ProcessLookupError: pass
      try: terminal=p.wait(timeout=5)
      except sp.TimeoutExpired: terminal=None
    else: terminal=p.wait()
    def reap():
     if terminal is None: return
     while True:
      try:
       if os.waitpid(-1,os.WNOHANG)[0]==0: break
      except ChildProcessError: break
    reap(); residualBefore=kids()
    for sig in (signal.SIGTERM,signal.SIGKILL):
     if not kids(): break
     until=time.monotonic()+5
     while kids() and time.monotonic()<until:
      for pid in kids():
       try: os.kill(pid,sig)
       except ProcessLookupError: pass
      time.sleep(.1);reap()
    alive=True
    try: os.killpg(p.pid,0)
    except ProcessLookupError: alive=False
    result=dict(terminalExit=terminal,deadlineReached=deadline,elapsedSeconds=round(time.monotonic()-start,3),bytesByStream=counters,diagnosticCodes=sorted(codes),sanitizedObservations=info,subreaper=True,residualAdoptedCount=len(residualBefore),remainingChildren=kids(),processGroupAbsent=not alive)
    logs.close()
    save('prep-terminal.json',result); print(json.dumps(result),flush=True)
    return 124 if deadline else terminal if isinstance(terminal,int) and terminal>=0 else 128-terminal if isinstance(terminal,int) else 2
