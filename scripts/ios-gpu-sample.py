#!/usr/bin/env python3
"""Host-only scoped GPU observer: python3 ios-gpu-sample.py launchdSimPID tmpDir newJSONL simulatorUDID

at is Unix UTC seconds; mono is the host monotonic clock. TH_STATE_RUNNING
includes runnable; no snapshot proves run-queue delay or continuous residency.
Stack chunks are weighted call trees, not ordered traces. Thread and sample IDs
are joinable ONLY when idKind is kernel-thread-id. No target is ever signaled.
"""
import ctypes as C
import errno
import json
import os
import pathlib
import plistlib
import re
import resource
import signal
import subprocess as sp
import sys
import tempfile
import time

DURATION, DISCOVER, POLL, MAX_TARGETS = 245, .35, .10, 4
MAX_LOG, MAX_RAW, MAX_THREADS = 48 << 20, 8 << 20, 256
CHUNK_LIMIT = 30  # includes attaching and writing the symbolicated one-second sample
STATES = {1: 'running-or-runnable', 2: 'stopped', 3: 'waiting', 4: 'uninterruptible', 5: 'halted'}
GPU_ID = re.compile(r'com\.apple\.webkit\.(?:gpu|graphics)(?:\.(?:development|simulator|simulatortrampoline))?', re.I)
GPU_EXE = {'gpu', 'graphics', 'webkit.gpu', 'gpuprocess', 'graphicsprocess', 'graphicsprocessextension', 'gpuprocessextension'}
STOP = False


class LogLimit(Exception): pass


class Sink:
    def __init__(self, stream): self.stream, self.size = stream, 0

    def __call__(self, event, **fields):
        row = json.dumps(dict(event=event, at=time.time(), mono=time.monotonic(), **fields), separators=(',', ':')) + '\n'
        if self.size + len(row) > MAX_LOG and event != 'end': raise LogLimit()
        self.stream.write(row)
        self.stream.flush()
        self.size += len(row)


class Identity(C.Structure):
    _fields_ = [('sec', C.c_uint64), ('usec', C.c_uint64), ('ppid', C.c_int), ('name', C.c_char * 64), ('comm', C.c_char * 64)]

    def birth(self): return (self.sec, self.usec)


class Row(C.Structure):
    _fields_ = [('id', C.c_uint64), ('user', C.c_uint64), ('system', C.c_uint64), ('state', C.c_int)]


class Native:
    def __init__(self, tmp):
        lib = tmp / 'threads.dylib'
        cmd = ['/usr/bin/xcrun', '--sdk', 'macosx', 'clang', '-O2', '-dynamiclib', '-o', str(lib),
               str(pathlib.Path(__file__).with_name('ios-gpu-threads.c')), '-lproc', '-framework', 'Security', '-framework', 'CoreFoundation']
        sp.run(cmd, stdout=sp.DEVNULL, stderr=sp.DEVNULL, check=True, timeout=30)
        self.bridge = C.CDLL(str(lib))
        self.bridge.identity.argtypes = [C.c_int, C.POINTER(Identity)]
        self.bridge.observe.argtypes = [C.c_int, C.c_int, C.POINTER(Row), C.c_int, C.POINTER(C.c_int)]
        self.bridge.signing_id.argtypes = [C.c_int, C.c_void_p, C.c_int]
        self.bridge.known_thread.argtypes = [C.c_int, C.c_uint64, C.POINTER(Row)]
        self.bridge.inspect_open.argtypes = [C.c_int, C.POINTER(C.c_uint32)]
        self.bridge.inspect_close.argtypes = [C.c_uint32]; self.bridge.inspect_close.restype = None
        self.bridge.observe_inspect.argtypes = [C.c_uint32, C.POINTER(Row), C.c_int, C.POINTER(C.c_int)]
        self.lib = C.CDLL('/usr/lib/libproc.dylib')
        self.lib.proc_pidpath.argtypes = [C.c_int, C.c_void_p, C.c_uint32]
        # Optional read-only system accessor. If unavailable, use ancestry only.
        self.responsible = getattr(C.CDLL(None), 'responsibility_get_pid_responsible_for_pid', None)
        if self.responsible: self.responsible.argtypes = [C.c_int]
        self.stable = int(bool(self.bridge.thread_ids_supported()))
        if self.stable:
            # Verify the flavor returns kernel TIDs, not user-space handles.
            own = C.c_uint64()
            kr = C.CDLL(None).pthread_threadid_np(None, C.byref(own))
            if kr or own.value not in {r.id for r in self.threads(os.getpid(), 1)[1]}: self.stable = 0

    def ident(self, pid):
        i = Identity()
        code = self.bridge.identity(pid, C.byref(i))
        return (i if code == 0 else None), -code

    def path(self, pid):
        buf = C.create_string_buffer(4096)
        return os.fsdecode(buf.value) if self.lib.proc_pidpath(pid, buf, len(buf)) > 0 else ''

    def threads(self, pid, stable, port=0):
        buf, gaps = (Row * MAX_THREADS)(), (C.c_int * 3)()
        n = (self.bridge.observe_inspect(port, buf, MAX_THREADS, gaps) if port else
             self.bridge.observe(pid, stable, buf, MAX_THREADS, gaps))
        return n, list(buf[:max(0, n)]), list(gaps)

    def units(self):
        # Avoid guessing whether this kernel exports ns or Mach absolute units.
        # Directly measure a single busy thread against POSIX thread CPU ns.
        if not hasattr(time, 'thread_time_ns'): return None
        tid = C.c_uint64()
        syslib = C.CDLL(None)
        if syslib.pthread_threadid_np(None, C.byref(tid)) != 0: return None
        if not self.stable:
            syslib.pthread_self.restype = C.c_void_p
            tid.value = syslib.pthread_self()
        def get():
            return next((r.user + r.system for r in self.threads(os.getpid(), self.stable)[1] if r.id == tid.value), None)
        a, t0 = get(), time.thread_time_ns()
        while time.thread_time_ns() - t0 < 35000000: pass
        b, t1 = get(), time.thread_time_ns()
        return round((t1-t0)/(b-a), 5) if a is not None and b is not None and b > a else None


def table():
    # Only PID, PPID and executable; no 'command', 'args', 'e' or environment.
    cmd = ['/bin/ps', '-axww', '-o', 'pid=,ppid=,comm=']
    raw = sp.run(cmd, stdout=sp.PIPE, stderr=sp.DEVNULL, check=True, timeout=2).stdout
    data = {}
    for line in raw.splitlines():
        v = line.split(None, 2)
        if len(v) == 3 and v[0].isdigit() and v[1].isdigit():
            data[int(v[0])] = (int(v[1]), os.fsdecode(v[2]))
    return data


def descendant(pid, root, data):
    for _ in range(64):
        if pid == root: return True
        if pid <= 1 or pid not in data: return False
        pid = data[pid][0]
    return False


def gpu_kind(value):
    """Recognize actual executable or containing bundle, never a bare trampoline."""
    name = os.path.basename(value)
    if GPU_ID.fullmatch(name) or name.lower() == 'webkit.gpu': return 'webkit-gpu-executable'
    if '/WebKit.framework/' in value and name.lower() in GPU_EXE: return 'webkit-gpu-executable'
    p = pathlib.PurePosixPath(value)
    for part in reversed(p.parts[:-1]):
        stem, suffix = os.path.splitext(part)
        if suffix.lower() not in ('.appex', '.xpc'): continue
        if GPU_ID.fullmatch(stem): return 'webkit-gpu-bundle'
        if (stem.lower() in GPU_EXE and ('/WebKit.framework/' in value or
                ('/System/Library/ExtensionKit/Extensions/' in value and stem.lower() in ('graphicsprocessextension', 'gpuprocessextension')))):
            return 'system-graphics-extension'
        # Check the installed runtime rather than assuming every GPU.appex or
        # SimulatorTrampoline belongs to WebKit. Only read a system bundle plist.
        if '/System/Library/' in value and ('gpu' in value.lower() or 'graphics' in value.lower() or name == 'SimulatorTrampoline'):
            bundle = pathlib.Path(value[:value.rfind('/' + part + '/') + len(part) + 1])
            for info in (bundle/'Info.plist', bundle/'Contents'/'Info.plist'):
                try:
                    if info.stat().st_size > 262144: continue
                    with info.open('rb') as f: bid = plistlib.load(f).get('CFBundleIdentifier', '')
                    if isinstance(bid, str) and GPU_ID.fullmatch(bid): return 'runtime-gpu-bundle-id'
                except (OSError, ValueError, TypeError, plistlib.InvalidFileException): pass
    return None


def name_form(value):
    # Only known executable spellings, never arbitrary command/path bytes.
    name = os.path.basename(value).lower()
    if name in GPU_EXE or name in ('simulatortrampoline', 'com.apple.webkit.gpu', 'com.apple.webkit.graphics'): return name
    return 'qualified-webkit-gpu' if GPU_ID.fullmatch(name) else 'other'


def maybe_gpu(path):
    low = path.lower()
    return any(s in low for s in ('webkit', 'gpu', 'graphics', 'simulatortrampoline'))


HEADER = re.compile(r'^\s*Process:\s*.*?\[(\d+)\]\s*$')
THREAD = re.compile(r'^\s*(\d+)\s+Thread_(0x[0-9A-Fa-f]+|\d+)\b(.*)$')
FRAME = re.compile(r'^([ +!:|.\t]*)(\d+)\s+(.+?)\s+\(in [^)]*\)')


def symbol(text):
    # Only function identities. Never keep source paths, arguments, literals,
    # unresolved addresses, offsets, library paths, or arbitrary thread names.
    if any(c in text for c in '/\\"\'@=') or re.search(r'0x[0-9a-f]+', text, re.I): return '?'
    objc = re.fullmatch(r'([+-]\[[A-Za-z_][\w.]* [\w:]+\])', text, re.ASCII)
    if objc: return objc[1][:144]
    text = text.removeprefix('invocation function for block in ').removeprefix('non-virtual thunk to ')
    m = re.match(r'([a-zA-Z_$][\w$.:~]*)(?:$|[<( ])', text, re.ASCII)
    return m[1][:144] if m else '?'


def stack_tree(raw, expected_pid):
    seen_pid = False
    active = False
    nodes = []
    truncated = False
    cur = None
    for line in raw.splitlines():
        if not active:
            h = HEADER.match(line)
            if h: seen_pid = int(h[1]) == expected_pid
            if line.strip() == 'Call graph:' and seen_pid: active = True
            continue
        if line and not line[0].isspace(): break  # summaries, Binary Images, etc.
        t = THREAD.match(line)
        if t:
            cur = None
            if len(nodes) >= 64: truncated = True; continue
            tid = int(t[2], 16 if t[2].startswith('0x') else 10)
            cur = dict(tid=tid, count=int(t[1]), main='com.apple.main-thread' in t[3], frames=[])
            nodes.append(cur)
            continue
        m = FRAME.match(line)
        if cur is not None and m:
            if len(cur['frames']) >= 112: truncated = True; continue
            cur['frames'].append([len(m[1]), int(m[2]), symbol(m[3])])
    return [x for x in nodes if x['frames']], truncated


def file_cap(): resource.setrlimit(resource.RLIMIT_FSIZE, (MAX_RAW, MAX_RAW))


class Chunk:
    def __init__(self, dest, pid, seq):
        self.mono = time.monotonic()
        self.started_at = self.ended_at = self.last_acquiring_at = None
        self.pid, self.seq, self.tids = pid, seq, []
        self.raw = dest / ('sample-%d-%d' % (pid, seq))
        self.err = tempfile.TemporaryFile(dir=dest)
        try:
            self.child = sp.Popen(['/usr/bin/sample', str(pid), '1', '10', '-file', str(self.raw)],
                                  env=dict(os.environ, LC_ALL='C'), stdin=sp.DEVNULL, stdout=sp.DEVNULL,
                                  stderr=self.err, preexec_fn=file_cap)
        except BaseException:
            self.err.close(); raise

    def finish(self, emit, reason=None, discard=False):
        if self.err.closed: return True  # a capped sink may have interrupted a prior flush
        p = self.child
        running = p.poll() is None
        # sample announces acquisition separately from symbol processing. Poll
        # without moving the child's file offset or counting save time as GPU time.
        before_read = time.time()
        err = os.pread(self.err.fileno(), 4096, 0).lower()
        if b'sampling completed' in err:
            # A delayed poll can first see completion well after the kill.
            # Only claim time through the last read that still saw acquisition.
            self.ended_at = self.last_acquiring_at
        elif b'sampling process ' in err:
            if self.started_at is None: self.started_at = time.time()
            self.last_acquiring_at = before_read
        if running and reason is None and time.monotonic() - self.mono < CHUNK_LIMIT: return False
        try:
            if running:
                reason = reason or 'chunk-time-limit'
                p.terminate()
                try: p.wait(.4)
                except sp.TimeoutExpired: p.kill(); p.wait()
            try:
                with self.raw.open('rb') as f: raw = f.read(MAX_RAW).decode('utf-8', 'replace')
            except OSError: raw = ''
            stacks, capped = stack_tree(raw, self.pid) if not discard else ([], False)
            self.tids = [t['tid'] for t in stacks]
            if stacks and p.returncode and not reason: reason = 'sample-nonzero-partial'
            if stacks and not reason and not (self.started_at and self.ended_at and self.started_at < self.ended_at):
                reason = 'sample-time-unavailable'
            if not stacks:
                if not reason:
                    if any(w in err for w in (b'permission', b'not permitted', b'cannot get task', b'may not examine', b'task_for_pid', b'not allowed')): reason = 'sample-access-denied'
                    elif any(w in err for w in (b'no such process', b'no longer', b'cannot find', b'process has exited')): reason = 'sample-target-gone'
                    else: reason = 'no-verified-call-tree'
            emit('sample', pid=self.pid, seq=self.seq, startedAt=self.started_at, endedAt=self.ended_at, exit=p.returncode,
                 gap=reason, capped=capped or len(raw) >= MAX_RAW, threads=stacks)
            return True
        finally:
            if p.poll() is not None:
                self.err.close(); self.raw.unlink(missing_ok=True)


def observe(root, tmp, emit, udid):
    native = Native(tmp)
    anchor, err = native.ident(root)
    if anchor is None or b'launchd_sim' not in (anchor.name, anchor.comm) and os.path.basename(native.path(root)) != 'launchd_sim':
        emit('gap', reason='launchd-sim-identity-unverified', errno=err); return 2
    emit('ready', root=root, responsibleLookup=bool(native.responsible), pollMs=int(POLL*1000), discoverMs=int(DISCOVER*1000),
         libprocIdKind='kernel-thread-id' if native.stable else 'process-local-serial',
         libprocApproxNsPerCpuUnit=native.units(), durationLimit=DURATION,
         threadRow=['tid', 'state', 'deltaUser', 'deltaSystem'], frameRow=['indent', 'weight', 'symbol'])
    tracked, chunks, once, checked_signing = {}, {}, set(), {}
    recorder = None
    next_scan = 0
    end = time.monotonic() + DURATION
    seq = 0
    found = 0
    reason = 'time-limit'
    def notice(key, **kw):
        if key not in once: once.add(key); emit('gap', reason=key, **kw)
    try:
        while not STOP and time.monotonic() < end:
            now = time.monotonic()
            live, err = native.ident(root)
            if live is None or live.birth() != anchor.birth(): reason = 'launchd-sim-lost'; break
            if now >= next_scan:
                next_scan = now + DISCOVER
                try: data = table()
                except (OSError, sp.SubprocessError):
                    notice('discovery-ps-failed'); data = {}
                checked_signing = {p: birth for p, birth in checked_signing.items() if p in data}
                for pid, (ppid, cmd) in data.items():
                    if pid in tracked or not maybe_gpu(cmd): continue
                    i, err = native.ident(pid)
                    if i is None:
                        if descendant(ppid, root, data): notice('candidate-identity-unreadable', errno=err)
                        continue
                    inherited = descendant(i.ppid, root, data)
                    if not inherited:
                        r = native.responsible(pid) if native.responsible else 0
                        if not descendant(r, root, data): continue
                    values = (cmd, native.path(pid), os.fsdecode(i.name), os.fsdecode(i.comm))
                    kind = next((k for v in values if (k := gpu_kind(v))), None)
                    if not kind and any(os.path.basename(v).lower() in GPU_EXE | {'simulatortrampoline'} for v in values):
                        if checked_signing.get(pid) != i.birth():
                            checked_signing[pid] = i.birth()
                            bid = C.create_string_buffer(256)
                            if native.bridge.signing_id(pid, bid, len(bid)) and GPU_ID.fullmatch(os.fsdecode(bid.value)):
                                kind = 'signed-webkit-gpu'
                        if not kind: notice('ambiguous-scoped-gpu-or-trampoline')
                    if not kind: continue
                    if len(tracked) >= MAX_TARGETS: notice('active-target-cap'); continue
                    port = C.c_uint32()
                    kr = 0 if native.stable else native.bridge.inspect_open(pid, C.byref(port))
                    if kr: emit('gap', reason='inspect-port-unavailable', pid=pid, machError=kr, fallback='libproc')
                    tracked[pid] = dict(birth=i.birth(), prev={}, aliases={}, serial=0, stable=native.stable,
                                        port=port.value if not kr else 0, stamp=None, nextChunk=0,
                                        sampleTids=[], knownPrev={}, knownStamp=None)
                    found += 1
                    emit('gpu', pid=pid, executableKind=kind, psForm=name_form(cmd), pathForm=name_form(values[1]),
                         bsdNameForm=name_form(values[2]), scope='launchd-ancestry' if inherited else 'responsible-ancestry')
            for pid, t in list(tracked.items()):
                i, err = native.ident(pid)
                if i is None or i.birth() != t['birth']:
                    emit('target-ended', pid=pid, why='identity-unreadable' if i is None else 'pid-reused', errno=err)
                    if pid in chunks and i is not None: chunks.pop(pid).finish(emit, 'pid-reused', discard=True)
                    if t['port']: native.bridge.inspect_close(t['port'])
                    del tracked[pid]; continue
                if recorder is None and len(tracked) == 1 and (tmp.parent/'chat-active').exists():
                    recorder = sp.Popen([sys.executable, pathlib.Path(__file__).with_name('ios-gpu-scheduler.py'),
                                         'start', tmp.parent, udid, str(pid)])
                if pid not in chunks and now >= t['nextChunk'] and len(chunks) < MAX_TARGETS:
                    try:
                        seq += 1; chunks[pid] = Chunk(tmp, pid, seq); chunks[pid].birth = t['birth']
                    except OSError as e:
                        t['nextChunk'] = now + 2; notice('sample-launch-failed', errno=e.errno)
                n, rows, gaps = native.threads(pid, t['stable'], t['port'])
                if t['port'] and n <= 0:
                    emit('gap', reason='mach-threads-unavailable', pid=pid, machError=-n if n < 0 else gaps[1], fallback='libproc')
                    native.bridge.inspect_close(t['port']); t['port'] = 0; t['prev'] = {}; t['stamp'] = None
                    n, rows, gaps = native.threads(pid, t['stable'])
                if t['stable'] and (n in (-errno.EINVAL, -errno.ENOTSUP) or (n == 0 and gaps[1] in (errno.EINVAL, errno.ENOTSUP))):
                    t['stable'] = 0; t['prev'] = {}; t['stamp'] = None
                    n, rows, gaps = native.threads(pid, 0)
                known_rows, known_errors = [], []
                if not (t['port'] or t['stable']):
                    for tid in t['sampleTids']:
                        r = Row(); rc = native.bridge.known_thread(pid, tid, C.byref(r))
                        if rc: known_errors.append(-rc)
                        else: known_rows.append(r)
                stamp = time.monotonic()
                ident, ident_err = native.ident(pid)
                if ident is None or ident.birth() != t['birth']:
                    emit('gap', reason='identity-lost-during-thread-read', pid=pid, errno=ident_err); continue
                fresh, data_rows, aliases = {}, [], {}
                for v in rows:
                    tid = v.id
                    if not (t['port'] or t['stable']):
                        if tid not in t['aliases']: t['serial'] += 1; t['aliases'][tid] = t['serial']
                        aliases[tid] = t['aliases'][tid]; tid = aliases[tid]
                    old = t['prev'].get(tid); fresh[tid] = (v.user, v.system)
                    delta = [v.user-old[0], v.system-old[1]] if old and v.user >= old[0] and v.system >= old[1] else [None, None]
                    data_rows.append([tid, STATES.get(v.state, 'unknown'), *delta])
                emit('threads', pid=pid, idKind='kernel-thread-id' if t['port'] or t['stable'] else 'process-local-serial',
                     cpuUnit='microseconds' if t['port'] else 'libproc-raw', errorDomain='mach' if t['port'] else 'errno',
                     intervalMs=None if t['stamp'] is None else round((stamp-t['stamp'])*1000, 2),
                     error=-n if n < 0 else 0, missing=gaps[0], firstError=gaps[1], capped=bool(gaps[2]), rows=data_rows)
                t['prev'], t['aliases'], t['stamp'] = fresh, aliases, stamp
                if known_rows or known_errors:
                    # Separate namespace: never infer a mapping from opaque pthread handles.
                    known, previous = [], t['knownPrev']
                    for r in known_rows:
                        old = previous.get(r.id)
                        delta = [r.user-old[0], r.system-old[1]] if old and r.user >= old[0] and r.system >= old[1] else [None, None]
                        known.append([r.id, STATES.get(r.state, 'unknown'), *delta])
                    emit('sample-known-threads', pid=pid, idKind='kernel-thread-id', cpuUnit='libproc-raw', rows=known,
                         intervalMs=None if t['knownStamp'] is None else round((stamp-t['knownStamp'])*1000, 2),
                         missing=len(known_errors), firstErrno=next(iter(known_errors), 0))
                    t['knownPrev'] = {r.id: (r.user,r.system) for r in known_rows}; t['knownStamp'] = stamp
            for pid, chunk in list(chunks.items()):
                current, _ = native.ident(pid)
                reused = current is not None and current.birth() != chunk.birth
                if chunk.finish(emit, 'pid-reused' if reused else None, discard=reused):
                    del chunks[pid]
                    if pid in tracked:
                        tracked[pid]['nextChunk'] = time.monotonic() + (.15 if chunk.tids else 1)
                        if chunk.tids: tracked[pid]['sampleTids'] = chunk.tids
            time.sleep(max(.002, POLL - (time.monotonic() - now)))
        if STOP: reason = 'signal'
    except LogLimit: reason = 'output-cap'
    except Exception:
        reason = 'observer-error'; raise
    finally:
        for t in tracked.values():
            if t['port']: native.bridge.inspect_close(t['port'])
        # Stop starting samples, but let in-flight reports finish under the
        # same per-chunk deadline. Poll all of them to timestamp acquisition.
        while chunks:
            for pid, c in list(chunks.items()):
                current, _ = native.ident(pid)
                reused = current is not None and current.birth() != c.birth
                cancel = 'pid-reused' if reused else (None if reason in ('signal', 'time-limit') else reason)
                try:
                    if c.finish(emit, cancel, discard=reused): del chunks[pid]
                except LogLimit: del chunks[pid]
            if chunks: time.sleep(POLL)
        if recorder is not None: recorder.wait()
        emit('end', reason=reason, targets=found, chunksStarted=seq, noConfirmedTarget=not found)
    return 0


def stop(*_):
    global STOP
    STOP = True


def main(argv):
    if len(argv) != 5 or not argv[1].isdigit() or not 1 < int(argv[1]) <= 2147483647:
        print('usage: ios-gpu-sample.py launchdSimPID tmpDir newJSONL simulatorUDID', file=sys.stderr); return 2
    os.umask(0o077)
    signal.signal(signal.SIGTERM, stop); signal.signal(signal.SIGINT, stop)
    with open(argv[3], 'x', encoding='utf-8') as f:
        emit = Sink(f)
        if sys.platform != 'darwin': emit('gap', reason='requires-darwin'); return 2
        try:
            with tempfile.TemporaryDirectory(prefix='scoped-gpu-', dir=argv[2]) as tmp:
                return observe(int(argv[1]), pathlib.Path(tmp), emit, argv[4])
        except (sp.CalledProcessError, sp.TimeoutExpired) as e:
            # ps failures are already handled in the observer; setup uses xcrun.
            emit('gap', reason='native-sdk-build-failed', errorClass=type(e).__name__, exit=getattr(e, 'returncode', None)); return 2
        except Exception as e:
            # Never send a raw filesystem path or OS diagnostic to trial stderr.
            emit('gap', reason='observer-setup-or-read-failed', errorClass=type(e).__name__, errno=getattr(e, 'errno', None)); return 2


if __name__ == '__main__':
    try: sys.exit(main(sys.argv))
    except OSError as e:
        print('observer output unavailable (errno %s)' % e.errno, file=sys.stderr); sys.exit(2)
