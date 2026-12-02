#!/usr/bin/env python3
"""Disposable host (not device) observer. Never upload scheduler-private/.

start TMP UDID PID: attach to one simulator workload PID, no prompt/elevation. TERM -> SIGINT to our recorder.
Watch TMP/scheduler-status.jsonl for ready (Darwin notification) or error.
export TMP GPU_JSONL NEW_RESULT: scheduling-only JSON Lines; final summary
is authoritative about gaps, caps and exit status. Keep the private capture
on the ephemeral host until export finishes. Recorder logs contain local tool diagnostics.
"""
import ctypes
import datetime as dt
import json
import math
import os
from pathlib import Path
import re
import resource
import selectors
import shutil
import signal
import stat
import tempfile
import subprocess as sp
import sys
import time
import uuid
import xml.etree.ElementTree as ET
from collections import Counter, OrderedDict, deque

MIB = 1 << 20
TRACE_BUDGET = 1536 * MIB
FREE_FLOOR = 16 * 1024 * MIB
RECORD_SEC, SAVE_SEC, EXPORT_SEC = 12, 300, 90
PID_CAP, FIRST, LAST = 16, 256, 1792
SCHEMAS = ('thread-state', 'thread-states', 'thread-state-interval', 'thread-state-transition')
XCRUN = '/usr/bin/xcrun'


class Gap(Exception):
    """Only codes constructed here may enter public output."""


def emit(f, event, **fields):
    print(json.dumps(dict(event=event, **fields), separators=(',', ':'), allow_nan=False), file=f, flush=True)


def anchor():
    a = time.monotonic_ns()
    wall = time.time_ns()
    b = time.monotonic_ns()
    return dict(wallNs=wall, monotonicNs=(a+b)//2, readSpanNs=b-a)


def classify(raw):
    s = raw.lower()
    for code, terms in [('access-denied', (b'not permitted', b'permission', b'not authorized', b'not allowed', b'access denied', b'insufficient privilege', b'root privileges')),
                        ('template-unavailable', (b'unknown template', b'template not found', b'could not find template')),
                        ('document-missing-template', (b'document missing template',)),
                        ('target-pid-not-found', (b'cannot find process for provided pid',)),
                        ('option-unsupported', (b'unknown option', b'unrecognized option', b'invalid option')),
                        ('disk-full', (b'no space left',)), ('tool-unavailable', (b'unable to find utility',))]:
        if any(term in s for term in terms): return code
    return None


def finish(p, sig, grace):
    for s, wait in ((sig, grace), (signal.SIGTERM, 3), (signal.SIGKILL, 2)):
        if p.poll() is not None: return
        try: os.killpg(p.pid, s)
        except ProcessLookupError: pass
        try: p.wait(wait); return
        except sp.TimeoutExpired: pass
    raise Gap('child-unreaped')


def private_bytes(folder):
    total = 0
    for root, _, names in os.walk(folder):
        for name in names:
            try: total += os.lstat(os.path.join(root, name)).st_size
            except FileNotFoundError: pass
    return total


def cap_record_file():
    # Per-file ceiling on xctrace and its child processes, not on OS services.
    soft, hard = resource.getrlimit(resource.RLIMIT_FSIZE)
    limit = min([TRACE_BUDGET] + [v for v in (soft, hard) if v != resource.RLIM_INFINITY])
    resource.setrlimit(resource.RLIMIT_FSIZE, (limit, hard))


def require_xcode():
    if sys.platform != 'darwin' or not os.access(XCRUN, os.X_OK): raise Gap('macos-xcrun-required')


def raw_files(shared):
    return set(shared.glob('instruments*.ktrace'))


def observe_raw(group, candidates, owned, journal):
    if not candidates: return
    # Xcode can ignore TMPDIR. Only claim a new spool opened for writing by our recorder group.
    files = sp.run(['lsof','-nP','-g',str(group),'-Ffan'], capture_output=True, timeout=3)
    writable = False
    for line in files.stdout.splitlines():
        if line.startswith(b'f'): writable = False
        elif line.startswith(b'a'): writable = line[1:] in (b'u', b'w')
        elif writable and line.startswith(b'n'):
            path = Path(os.fsdecode(line[1:]))
            path = path.parent.resolve()/path.name
            if path not in candidates: continue
            try: info = path.lstat()
            except FileNotFoundError: continue
            if stat.S_ISREG(info.st_mode) and info.st_uid == os.getuid():
                with journal.open('a') as f: print(json.dumps([str(path), info.st_dev, info.st_ino]), file=f)
                owned[path] = info


def retire_raw(journal):
    if not journal.is_file(): return
    for line in journal.read_text().splitlines():
        name, dev, ino = json.loads(line); path = Path(name)
        try:
            info = path.lstat()
            if (info.st_dev, info.st_ino) != (dev, ino): raise Gap('raw-identity-changed')
            path.unlink()
        except FileNotFoundError: pass
    journal.unlink()


def target_check(udid, pid):
    # launchctl lists jobs, not every process. Do not replace the verified PID with a label lookup.
    try:
        jobs = sp.run([XCRUN,'simctl','spawn',udid,'launchctl','list'],capture_output=True,timeout=5)
        result = dict(listExit=jobs.returncode, listed=None)
        if jobs.returncode:
            result['listError'] = jobs.stderr[:1024].decode('utf-8','replace')
        else:
            needle = str(pid).encode(); rows = (line.split(None,2) for line in jobs.stdout.splitlines())
            row = next((r for r in rows if len(r)==3 and r[0]==needle), None)
            result['listed'] = row is not None
            if row: result['jobLabel'] = row[2][:512].decode('utf-8','replace')
    except (OSError,sp.TimeoutExpired) as e:
        result = dict(listExit=None, listed=None, listError=type(e).__name__)
    try: os.kill(pid,0); exists = True
    except PermissionError: exists = True
    except ProcessLookupError: exists = False
    return dict(result, hostPidExists=exists)


def start(tmp, udid, pid, seconds=RECORD_SEC):
    stop = []
    def request_stop(sig, _frame): stop.append(sig)
    signal.signal(signal.SIGTERM, request_stop)
    signal.signal(signal.SIGINT, request_stop)
    with (tmp/'scheduler-status.jsonl').open('x') as log:
        def status(event, **fields): emit(log, event, **anchor(), **fields)
        token, lib, p = ctypes.c_int(-1), None, None
        before = set(); owned = {}
        try:
            require_xcode()
            private = tmp/'scheduler-private'
            private.mkdir(mode=0o700)
            shared = Path(sp.check_output(['/usr/bin/getconf','DARWIN_USER_TEMP_DIR'], text=True, timeout=3).strip()).resolve(strict=True)
            before = raw_files(shared)
            volumes = {path: shutil.disk_usage(path).free for path in (shared, private)}
            if min(volumes.values()) < FREE_FLOOR + TRACE_BUDGET: raise Gap('free-space-floor')
            # notify_check reports one initial change; consume it before launch.
            lib = ctypes.CDLL(None)
            name = 'org.openclaw.disposable.scheduler.' + uuid.uuid4().hex
            if lib.notify_register_check(name.encode(), ctypes.byref(token)): raise Gap('notify-register-failed')
            changed = ctypes.c_int()
            def notified():
                if lib.notify_check(token, ctypes.byref(changed)): raise Gap('notify-check-failed')
                return bool(changed.value)
            notified()
            trace = private/'host.trace'
            instrument = os.environ['OPENCLAW_THREAD_INSTRUMENT']
            args = [XCRUN,'xctrace','record','--instrument',instrument,'--device',udid,'--attach',str(pid),'--no-prompt',
                    '--notify-tracing-started',name,'--time-limit',f'{seconds}s','--output',str(trace)]
            status('starting', device=udid, targetPid=pid, instrument=instrument, timeLimitSec=seconds, saveLimitSec=SAVE_SEC, softPrivateBytes=TRACE_BUDGET, freeFloorBytes=FREE_FLOOR,
                   monotonicIsMachAbsolute='mach_absolute_time' in time.get_clock_info('monotonic').implementation)
            # xctrace stages large intermediates, not just the visible .trace.
            with (private/'record.stdout').open('x+b') as stdout, (private/'record.stderr').open('x+b') as stderr:
                check = target_check(udid, pid)
                status('pre-attach', device=udid, targetPid=pid, **check)
                if not check['hostPidExists']: raise Gap('target-pid-exited-before-attach')
                if stop or (Path(os.environ['OPENCLAW_GPU_TRACE_DIR'])/'STOP').exists(): raise Gap('signal')
                p = sp.Popen(args, cwd=private, env=xctrace_env(private), start_new_session=True,
                             stdin=sp.DEVNULL, stdout=stdout, stderr=stderr, preexec_fn=cap_record_file)
                born = time.monotonic(); disk_check = born; ready = saving = False; reason = 'recorder-exit'
                deadline = born + 35; diagnostic = None
                try:
                    while True:
                        now = time.monotonic()
                        if not saving and any(b'saving output file' in os.pread(f.fileno(),8192,max(0,os.fstat(f.fileno()).st_size-8192)).lower()
                                              for f in (stdout,stderr)):
                            saving = True; deadline = now + SAVE_SEC
                            status('saving', saveLimitSec=SAVE_SEC)
                            print(f'Instruments is saving the trace (up to {SAVE_SEC}s); resource guards remain active.', flush=True)
                        if not ready and (saving or notified()):
                            ready = True
                            if not saving: deadline = now + seconds + SAVE_SEC
                            status('ready', source='xctrace-saving' if saving else 'darwin-notification')
                        if p.poll() is not None: break
                        stopping = stop or (Path(os.environ['OPENCLAW_GPU_TRACE_DIR'])/'STOP').exists()
                        if stopping or now >= disk_check:
                            disk_check = now+.5
                            new = raw_files(shared) - before
                            observe_raw(p.pid, new - owned.keys(), owned, Path(os.environ['OPENCLAW_GPU_TRACE_DIR'])/'raw-files.jsonl')
                            if any((free := shutil.disk_usage(path).free) < FREE_FLOOR or initial-free >= TRACE_BUDGET
                                   for path, initial in volumes.items()) or private_bytes(private) + sum(
                                   f.stat().st_size for f in owned if f.exists()) >= TRACE_BUDGET:
                                reason = 'storage-limit'; break
                        if stopping: reason = 'signal'; break
                        if now >= deadline: reason = 'finalize-timeout' if ready else 'ready-timeout'; break
                        time.sleep(.25)
                finally:
                    finish(p, signal.SIGTERM if reason in ('signal','storage-limit') else signal.SIGINT, 2)
                    # Read after reap: even an immediate exit or a final write during shutdown is recorded.
                    for name, f in (('stdout',stdout),('stderr',stderr)):
                        size = os.fstat(f.fileno()).st_size; omitted = max(0,size-4096)
                        raw = os.pread(f.fileno(),4096 if not omitted else 2048,0)
                        if omitted: raw += b'\n[...]\n' + os.pread(f.fileno(),2048,size-2048)
                        status('xctrace-'+name, text=raw.decode('utf-8','replace'), bytes=size, omittedBytes=omitted)
                        diagnostic = classify(raw) or diagnostic
                if not diagnostic and p.returncode:
                    diagnostic = f'xctrace-exit:{p.returncode}' if reason=='recorder-exit' else reason
            status('stopped', reason=reason, code=p.returncode, ready=ready, tracePresent=trace.exists(),
                   privateBytes=private_bytes(private), diagnostic=diagnostic)
            if not ready or not trace.exists() or p.returncode != 0 or reason != 'recorder-exit':
                raise Gap(diagnostic or (reason if reason != 'recorder-exit' else 'recorder-not-finalized'))
            return 0
        except (Gap,OSError,AttributeError,sp.SubprocessError) as e:
            status('error', code=str(e) if isinstance(e,Gap) else type(e).__name__, errno=getattr(e,'errno',None))
            return 2
        finally:
            if lib is not None and token.value >= 0: lib.notify_cancel(token)
            if p is not None:
                remaining = raw_files(shared) - before - owned.keys()
                status('raw-cleanup', observed=len(owned), unattributed=[f.name for f in sorted(remaining)])
                if remaining:
                    status('error', code='unattributed-raw-file'); raise Gap('unattributed-raw-file')


def xctrace_env(private):
    return dict(os.environ, TMPDIR=str(private)+'/', TMP=str(private), TEMP=str(private))


def run_stream(args, consume, limit, deadline, private):
    """Concurrent bounded binary pipes. stdout is never a file. No raw stderr."""
    p = sp.Popen([XCRUN,'xctrace',*args], cwd=private, env=xctrace_env(private), start_new_session=True,
                 stdin=sp.DEVNULL, stdout=sp.PIPE, stderr=sp.PIPE)
    seen = 0; diagnostic = None
    try:
        with selectors.DefaultSelector() as sel:
            for f in (p.stdout,p.stderr): sel.register(f, selectors.EVENT_READ)
            while sel.get_map():
                if time.monotonic() >= deadline: raise Gap('export-time-limit')
                for key, _ in sel.select(.25):
                    b = os.read(key.fd, 65536)
                    if not b: sel.unregister(key.fd); continue
                    if key.fileobj is p.stderr and args[0]!='help': diagnostic = classify(b) or diagnostic; continue
                    seen += len(b)
                    if seen > limit: raise Gap('export-byte-limit')
                    consume(b)
        try: code = p.wait(max(.01, deadline-time.monotonic()))
        except sp.TimeoutExpired: raise Gap('export-time-limit')
        if code: raise Gap((diagnostic or 'xctrace-exit')+':'+str(code))
    finally:
        finish(p, signal.SIGTERM, 2); p.stdout.close(); p.stderr.close()


def wall_ns(s):
    if not s: return None
    try:
        t = dt.datetime.fromisoformat(re.sub(r'([+-]\d\d)(\d\d)$', r'\1:\2', s.strip()).replace('Z','+00:00'))
        if t.tzinfo is not None:
            delta = t-dt.datetime(1970,1,1,tzinfo=dt.timezone.utc)
            return ((delta.days*86400+delta.seconds)*1000000+delta.microseconds)*1000
    except (ValueError,OverflowError): pass
    return None


def number(s):
    if s and len(s)<=20 and re.fullmatch(r'[0-9]+',s): return int(s)
    return None


def windows(path):
    """Use sampler-confirmed lifetimes when present, not a reused PID span."""
    targets = {}; closed = set(); samples = {}
    if path.stat().st_size > 52*MIB: raise Gap('sampler-file-cap')
    with path.open('rb') as f:
        for line in f:
            if len(line)>MIB: raise Gap('sampler-line-cap')
            try: row = json.loads(line)
            except ValueError: raise Gap('invalid-sampler-jsonl')
            if not isinstance(row,dict): raise Gap('invalid-sampler-row')
            pid = row.get('pid'); stamp=row.get('at'); event=row.get('event')
            if type(pid) is not int or not 0<pid<=2147483647: continue
            spans = targets.setdefault(pid, [])
            if len(targets)>PID_CAP: raise Gap('sampler-pid-cap')
            # A chunk acquired while this PID was alive may finish saving
            # after target-ended. Its acquisition interval belongs to that PID.
            if event == 'sample' and row.get('threads') and not row.get('gap'):
                start, end = row.get('startedAt'), row.get('endedAt')
                if start is not None and end is not None and start < end:
                    samples.setdefault(pid, []).append((start, end))
            if event=='target-ended': closed.add(pid); continue
            if pid in closed and event!='gpu': continue
            if event=='gpu': closed.discard(pid)
            if type(stamp) not in (int,float) or not 0<stamp<1e11 or not math.isfinite(stamp): continue
            t=round(stamp*1e9)
            if event=='gpu' or not spans: spans.append([t,t])
            elif event not in ('sample','gap'): spans[-1][1]=max(spans[-1][1],t)
            if len(spans)>16: raise Gap('sampler-incarnation-cap')
    if not targets: raise Gap('no-observed-gpu-pids')
    return targets, samples


def toc(xml, out):
    doc=ET.fromstring(xml)
    err=doc.find('.//error')
    if err is not None: raise Gap(classify(' '.join(err.itertext()).encode()) or 'toc-xctrace-error')
    runs=doc.findall('run')
    if len(runs)!=1 or number(runs[0].get('number')) is None: raise Gap('ambiguous-or-missing-run')
    run=runs[0]; tables=[n.get('schema','') for n in run.findall('./data/table')]
    candidates=sorted(set(t for t in tables if re.fullmatch('[a-z][a-z0-9-]{0,79}',t)
                          and any(w in t for w in ('thread','sched','context-switch','on-core'))))
    emit(out,'toc',tableCount=len(tables),schedulerRelatedSchemas=candidates[:48])
    for name in SCHEMAS:
        if tables.count(name)>1: raise Gap('ambiguous-scheduler-tables')
        if name in tables:
            return run.get('number'),name,wall_ns(run.findtext('./info/summary/start-date') or run.findtext('./summary/start-date'))
    raise Gap('no-supported-scheduler-table')


STATES = {'running':'running','runnable':'runnable','ready':'runnable','preempted':'preempted',
          'blocked':'waiting','waiting':'waiting','sleeping':'waiting','uninterruptible':'uninterruptible',
          'interrupted':'interrupted','suspended':'suspended','stopped':'stopped','terminated':'terminated','idle':'idle'}
TIME_TYPES=('start-time','event-time','sample-time')


class ExportRows:
    def __init__(self, targets, origin, mono_offset=None):
        self.mono_offset=mono_offset
        self.targets=targets; self.origin=origin; self.refs=OrderedDict(); self.ident={}
        self.xml=ET.XMLPullParser(events=('start','end')); self.stack=[]; self.cols=None; self.index={}
        self.rows=0; self.gaps=Counter(); self.kept={pid:([],deque(maxlen=LAST),Counter(),Counter()) for pid in targets}

    def datum(self, e):
        tag=e.tag
        if tag not in (*TIME_TYPES,'duration','thread-state','thread','tid','pid','process','core','priority','uint32','int32'):
            return None
        ids=self.ident if tag in ('thread','process','tid','pid','thread-state') else self.refs
        ref=e.get('ref')
        if ref is not None: return ids.get((tag,ref))
        s=(e.text or '').strip(); v=None
        if tag=='thread-state': v=STATES.get(s.lower()) or STATES.get(e.get('fmt','').lower()) or 'other'
        elif tag=='thread' or tag=='process':
            fields={child.tag:self.datum(child) for child in e if child.tag in ('pid','tid','process')}
            if tag=='thread':
                pid=fields.get('process')
                if pid is None: pid=fields.get('pid')
                if pid is None:
                    m=re.search(r',\s*pid:\s*([0-9]+)\s*\)\s*$',e.get('fmt','')); pid=number(m[1]) if m else None
                v=(pid,fields.get('tid'))
            else:
                v=fields.get('pid')
                if v is None:
                    m=re.search(r'\(([0-9]+)\)\s*$',e.get('fmt','')); v=number(m[1]) if m else None
        else: v=number(s)
        key=e.get('id')
        if key and v is not None:
            ids[tag,key]=v
            if ids is self.refs and len(ids)>131072: ids.popitem(last=False)
            elif ids is self.ident and len(ids)>131072: raise Gap('identity-cache-cap')
        return v

    def schema(self,e):
        if self.cols is not None: raise Gap('multiple-export-schemas')
        self.cols=[(c.findtext('mnemonic') or '',c.findtext('engineering-type') or '') for c in e.findall('col')]
        for key,types in dict(thread=('thread',),process=('process',),pid=('pid',),tid=('tid',),
                              start=TIME_TYPES,duration=('duration',),state=('thread-state',),core=('core',)).items():
            hits=[i for i,(m,t) in enumerate(self.cols) if t in types]
            if len(hits)>1: hits=[i for i in hits if self.cols[i][0] in (*types,key)]
            if len(hits)==1: self.index[key]=hits[0]
        if not {'start','state'}<=self.index.keys() or not {'thread','pid','process'} & self.index.keys():
            raise Gap('unsupported-scheduler-columns')

    def row(self,e):
        self.rows+=1
        if self.cols is None or len(e)!=len(self.cols): raise Gap('scheduler-row-shape')
        cells=[self.datum(c) for c in e]
        def get(k): return cells[self.index[k]] if k in self.index else None
        thread=get('thread') or (None,None)
        pid=next((p for p in (thread[0],get('process'),get('pid')) if p is not None),None)
        if pid is None: self.gaps['unresolvedRowPid']+=1; return
        if pid not in self.targets: return
        if any(v is not None and v!=pid for v in (get('process'),get('pid'))): self.gaps['conflictingPid']+=1; return
        start=get('start'); dur=get('duration'); state=get('state')
        if start is None or state is None or ('duration' in self.index and dur is None): self.gaps['unresolvedTargetDatum']+=1; return
        epoch=self.origin+start if self.origin is not None else None
        if self.targets[pid] and epoch is not None and not any(a<=epoch+(dur or 0) and epoch<=b for a,b in self.targets[pid]): return
        if state=='other': self.gaps['unrecognizedTargetState']+=1
        if thread[1] is None and get('tid') is None: self.gaps['unresolvedTargetTid']+=1
        a,z,counts,times=self.kept[pid]; counts[state]+=1
        if dur is not None: times[state]+=dur
        row=dict(pid=pid,tid=thread[1] or get('tid'),traceNs=start,state=state)
        if dur is not None: row['durationNs']=dur
        if epoch is not None:
            row['wallNs']=epoch
            if self.mono_offset is not None: row['monotonicNsEstimate']=epoch+self.mono_offset
        if get('core') is not None: row['core']=get('core')
        (a if len(a)<FIRST else z).append(row)

    def feed(self,b):
        self.xml.feed(b)
        for kind,e in self.xml.read_events():
            if kind=='start': self.stack.append(e); continue
            if e.tag=='schema': self.schema(e)
            elif e.tag=='row':
                self.row(e); self.stack[-2].remove(e); e.clear()
            elif e.tag=='error': raise Gap(classify(' '.join(e.itertext()).encode()) or 'table-xctrace-error')
            elif e.tag=='warning': self.gaps['xctraceWarnings']+=1
            self.stack.pop()


def smoke_intervals(pid, rows):
    by_thread = {}
    for row in rows:
        tid, state, duration = row['tid'], row['state'], row.get('durationNs', 0)
        if not tid or duration <= 0 or state not in ('runnable', 'waiting', 'uninterruptible'): continue
        spans = by_thread.setdefault(tid, {})
        spans['runnableNs' if state == 'runnable' else 'blockedNs'] = duration
        if 'runnableNs' in spans and 'blockedNs' in spans: return dict(pid=pid, tid=tid, **spans)
    raise Gap('smoke-missing-runnable-or-blocked-interval')


def export(tmp,sampler,result,match=None):
    with result.open('x') as out:
        data=None; reason=None; phase='capture-status'; origin=None; targets={}; capture_ok=False
        samples = {}; hits = []; candidates = []; covered = None; smoke_states = None
        try:
            status=tmp/'scheduler-status.jsonl'; facts=[]
            if status.exists() and status.stat().st_size < 65536:
                facts=[json.loads(l) for l in status.read_text().splitlines()]
            facts=[r for r in facts if isinstance(r,dict)]
            clock=[{k:r[k] for k in ('event','wallNs','monotonicNs','readSpanNs')} for r in facts
                   if r.get('event') in ('starting','ready','stopped') and all(type(r.get(k)) is int for k in ('wallNs','monotonicNs','readSpanNs'))]
            known={'access-denied','template-unavailable','option-unsupported','disk-full','tool-unavailable','free-space-floor',
                   'target-pid-not-found','target-pid-exited-before-attach','notify-check-failed','notify-register-failed','macos-xcrun-required','ready-timeout','storage-limit',
                   'finalize-timeout','recorder-not-finalized','signal','child-unreaped','OSError','AttributeError','FileExistsError','PermissionError'}
            errors=[r.get('code') for r in facts if r.get('event')=='error']
            stopped=next((r for r in facts if r.get('event')=='stopped'),{})
            emit(out,'capture',ready=any(r.get('event')=='ready' for r in facts),
                 recorderExit=stopped.get('code') if type(stopped.get('code')) is int else None,
                 error=(errors[-1] if isinstance(errors[-1],str) and errors[-1] in known else 'recorder-error') if errors else None)
            capture_ok=any(r.get('event')=='stopped' and r.get('ready') and r.get('code')==0 for r in facts) and not any(r.get('event')=='error' for r in facts)
            offsets=[r['monotonicNs']-r['wallNs'] for r in clock]
            spread=max(offsets)-min(offsets) if offsets else None
            mono_offset=(offsets[len(offsets)//2] if len(offsets)>=2 and spread<=50000000 else None)
            emit(out,'clock', anchors=clock, monotonicIsMachAbsolute=any(r.get('monotonicIsMachAbsolute') is True for r in facts),
                 offsetSpreadNs=spread,wallToMonotonicOffsetNs=mono_offset,
                 correlation='wallNs = TOC start-date + traceNs; monotonic estimate assumes stable wall clock. Precision is limited by TOC date and clock sampling.')
            phase='sampler'
            pid = next((r['targetPid'] for r in facts if r.get('event')=='starting' and 'targetPid' in r), None)
            targets,samples = windows(sampler) if sampler else ({pid:[]}, {})
            if pid is not None:
                if pid not in targets: raise Gap('recorded-target-not-observed')
                targets = {pid:targets[pid]}; samples = {pid:samples[pid]} if pid in samples else {}
            if match:
                hits=json.loads(match.read_text()).get('matched',[])
                if hits:
                    candidates = [h for h in hits if any(max(a, h['js']) < min(b, h['kill'])
                                  for a, b in samples.get(h['pid'], ()))]
                    # Export all stack-covered candidates in one pass. If no
                    # stack qualifies, keep scheduler evidence for inspection.
                    spans = {}
                    for h in candidates or hits:
                        if h['pid'] in targets:
                            spans.setdefault(h['pid'], []).append([round(h['js']*1e9), round(h['kill']*1e9)])
                    if not spans: raise Gap('killed-gpu-not-observed')
                    targets = spans
            if not capture_ok: raise Gap('recorder-incomplete')
            phase='toc'; require_xcode(); trace=tmp/'scheduler-private'/'host.trace'
            if not trace.exists(): raise Gap('private-trace-missing')
            deadline=time.monotonic()+EXPORT_SEC; args=['export','--input',str(trace)]; buf=bytearray()
            run_stream(args+['--toc'],buf.extend,16*MIB,deadline,trace.parent)
            run,name,origin=toc(buf,out); del buf
            emit(out,'source',schema=name,run=int(run),runStartWallNs=origin,observedWallNs=targets,
                 scope='intervals overlapping sampler observations; PID-only if no clock/span',
                 eventLimitPerPid=FIRST+LAST)
            phase='scheduler-table'; data=ExportRows(targets,origin,mono_offset)
            xpath='/trace-toc/run[@number="%s"]/data/table[@schema="%s"]' % (run,name)
            bounds=[]
            if origin is not None and all(targets.values()):
                # The CLI added trace-relative range flags in newer Xcodes.
                # Older versions still stream just the selected scheduler table.
                help_text=bytearray()
                try: run_stream(['help','export'],help_text.extend,256*1024,deadline,trace.parent)
                except Gap as e:
                    # Some releases print usage and exit nonzero on help. The
                    # documented table export does not require range support.
                    if not str(e).startswith('xctrace-exit:'): raise
                if all(s in help_text for s in (b'--time-start',b'--time-end')):
                    lo=min(a for spans in targets.values() for a,_ in spans)-origin
                    hi=max(b for spans in targets.values() for _,b in spans)-origin
                    if hi<0: raise Gap('sampler-before-trace')
                    bounds=['--time-start',f'{max(0,lo-1000000000)}ns','--time-end',f'{hi+1000000000}ns']
            emit(out,'export-window', limits=bounds[1::2], source='xctrace range flags' if bounds else 'whole scheduler table streamed')
            run_stream(args+['--xpath',xpath]+bounds,data.feed,896*MIB,deadline,trace.parent)
            data.xml.close()
            if data.cols is None: raise Gap('missing-scheduler-schema')
            if not any(v[2] for v in data.kept.values()): raise Gap('no-matching-scheduler-rows')
            if not hits and not all(v[2] for v in data.kept.values()): raise Gap('some-observed-pids-without-rows')
            if origin is None: raise Gap('run-start-date-missing')
            if data.gaps: raise Gap('row-resolution-gaps')
            if sampler is None:
                first, last, _, _ = data.kept[pid]
                smoke_states = smoke_intervals(pid, (*first, *last))
            for h in candidates:
                lo, hi = round(h['js']*1e9), round(h['kill']*1e9)
                first, last, _, _ = data.kept[h['pid']]
                # A retained interval overlaps, or a transition lies inside,
                # this particular window. Rows from another kill do not count.
                if any(r['tid'] is not None and r['wallNs'] < hi and
                       (r['wallNs'] >= lo or r['wallNs'] + r.get('durationNs', 0) > lo)
                       for r in (*first, *last)):
                    covered = h
                    break
        except (Gap,OSError,ValueError,ET.ParseError) as e:
            reason=str(e) if isinstance(e,Gap) else type(e).__name__
        if data:
            if data.cols is not None:
                emit(out,'schema',columnCount=len(data.cols),resolvedRoles=list(data.index),
                     engineeringTypes=[t for _,t in data.cols[:48] if re.fullmatch('[a-z][a-z0-9-]{0,63}',t)])
            for pid,(first,last,counts,times) in data.kept.items():
                for row in (*first,*last): emit(out,'scheduler',**row)
                emit(out,'pid-summary',pid=pid,rowCounts=dict(counts),sumThreadDurationNs=dict(times),
                     omittedRows=sum(counts.values())-len(first)-len(last))
        emit(out,'summary',status='partial-or-unavailable' if reason else 'ok',phase=phase,reason=reason,
             rowsScanned=data.rows if data else 0,gaps=dict(data.gaps) if data else {},captureOk=capture_ok,
             hasStacks=bool(samples),coveredMatch=covered,**({'smokeIntervals':smoke_states} if sampler is None else {}))
        return 2 if reason else 0


def smoke(out):
    # Exercise the actual recorder, TOC, XPath, clock and PID/TID parser before the expensive lane.
    simctl = [XCRUN,'simctl']; udid = None; target = recorder = None
    def interrupt(*_): raise KeyboardInterrupt
    signal.signal(signal.SIGTERM, interrupt)
    with tempfile.TemporaryDirectory(prefix='gpu-smoke-') as folder:
        tmp = Path(folder); exe = tmp/'probe'
        try:
            sp.run([XCRUN,'--sdk','iphonesimulator','clang','-target','arm64-apple-ios27.2-simulator',
                    '-x','c','-','-o',str(exe)], check=True, timeout=30, text=True,
                   input='#include <stdio.h>\n#include <unistd.h>\nint main(int argc,char **argv){printf("%d\\n",getpid());fflush(stdout);alarm(600);while(!access(argv[1],F_OK))usleep(10000);}')
            created = sp.check_output(simctl+['create','OpenClaw GPU export probe','com.apple.CoreSimulator.SimDeviceType.iPhone-18-Pro-Max',
                                              'com.apple.CoreSimulator.SimRuntime.iOS-27-2'],text=True,timeout=30).strip()
            uuid.UUID(created); udid = created
            sp.run(simctl+['bootstatus',udid,'-b'],check=True,timeout=180)
            alive = tmp/'alive'; alive.touch()
            target = sp.Popen(simctl+['spawn',udid,str(exe),str(alive)],stdout=sp.PIPE,start_new_session=True)
            with selectors.DefaultSelector() as sel:
                sel.register(target.stdout,selectors.EVENT_READ)
                if not sel.select(15): raise Gap('smoke-target-timeout')
                pid = number(target.stdout.readline(32).decode().strip())
            if not pid or pid<=1: raise Gap('smoke-target-not-started')
            recorder = sp.Popen([sys.executable,__file__,'smoke-record',str(tmp),udid,str(pid)])
            if recorder.wait()!=0: raise Gap('smoke-record-failed')
            result = out/'smoke-sched.log'; code = export(tmp,None,result)
            print(result.read_text().splitlines()[-1],flush=True)
            if code: raise Gap('smoke-export-failed')
        finally:
            if recorder is not None and recorder.poll() is None:
                recorder.terminate(); recorder.wait(40)
            if target is not None:
                alive.unlink(missing_ok=True)
                try: target.wait(3)
                except sp.TimeoutExpired: finish(target,signal.SIGTERM,3)
            if (tmp/'scheduler-status.jsonl').exists(): shutil.copyfile(tmp/'scheduler-status.jsonl',out/'smoke-recorder.log')
            try: retire_raw(out/'raw-files.jsonl')
            finally:
                if udid:
                    try: sp.run(simctl+['shutdown',udid],timeout=45)
                    finally: sp.run(simctl+['delete',udid],check=True,timeout=30)
    print('SCHEDULER_EXPORT_OK',flush=True)
    return 0


if __name__=='__main__':
    os.umask(0o077)
    try:
        cmd=sys.argv[1:2]; args=sys.argv[2:]
        if cmd==['retire'] and len(args)==1: retire_raw(Path(args[0]).resolve()); sys.exit(0)
        if cmd==['smoke'] and len(args)==1: sys.exit(smoke(Path(args[0]).resolve()))
        if cmd in (['start'], ['smoke-record']) and len(args)==3 and args[2].isdigit() and int(args[2])>1:
            uuid.UUID(args[1])
            sys.exit(start(Path(args[0]).resolve(),args[1],int(args[2]),2 if cmd==['smoke-record'] else RECORD_SEC))
        if cmd==['export'] and len(args) in (3,4):
            def interrupted(*_): raise KeyboardInterrupt
            signal.signal(signal.SIGTERM,interrupted)
            try: sys.exit(export(*(Path(s).resolve() for s in args)))
            finally: retire_raw(Path(os.environ['OPENCLAW_GPU_TRACE_DIR'])/'raw-files.jsonl')
        sys.exit('usage: ios-gpu-scheduler.py start TMP UDID PID | export TMP GPU_JSONL NEW_RESULT')
    except (Gap,OSError) as e:
        emit(sys.stderr,'error',code=str(e) if isinstance(e,Gap) else type(e).__name__,errno=getattr(e,'errno',None));sys.exit(2)
