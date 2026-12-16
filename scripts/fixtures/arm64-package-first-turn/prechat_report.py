"""External, single-shot diagnostic capture. No product imports or raw output."""
import json
import os
from pathlib import Path
import select
import signal
import stat
import time

MAX_BYTES = 8 * 2**20
TIMEOUT_SECONDS = 10
NODE_OPTIONS = '--report-exclude-env --report-exclude-network'
HEAP_KEYS = ('totalCommittedMemory', 'usedMemory', 'totalMemory', 'memoryLimit',
             'externalMemory', 'mallocedMemory')
# Names come from worker-diagnostic-script.ts at the pinned package source.
# Node threadId is an isolate identity, never an OS TID. Unknown names stay 0.
ROLE_NAMES = ('main', 'postgres-bridge', 'client-cred', 'stall-observer',
              'dir-watch-host', 'dir-watch-par', 'skills-discover', 'gw-state-own-hb',
              'handoff-pg', 'handoff-runtime', 'node-ws-git', 'node-ws-manif',
              'agent-execution', 'agent-schema', 'state-owner', 'state-lease-hb',
              'state-ownership', 'state-read', 'pkg-activation', 'pkg-integrity',
              'model-cat-creds', 'model-cat-read', 'cron-read-only', 'realtime-audio',
              'realtime-socket', 'sess-tx-archive', 'sess-tx-reports', 'sess-transcript',
              'sess-tx-facts', 'sess-tx-pub', 'sess-tx-recon', 'sqlite-ro-loc',
              'sqlite-ro-res', 'codex-stdio', 'update-cand-pg', 'native-worker',
              'ws-quiesce-get', 'ws-quiesce-free', 'ws-quiesce-keep', 'logbook-store',
              'team-reports', 'workboard-store', 'sqlite-store')
ROLES = {'Worker thread subreport [' + name + ']': i + 1
         for i, name in enumerate(ROLE_NAMES) if name != 'main'}


def terminate_into_cleanup(signum, frame):
    # A repeated TERM must not interrupt the bounded owner cleanup already running.
    signal.signal(signal.SIGTERM, signal.SIG_IGN)
    raise KeyboardInterrupt


def integer(value, minimum=0):
    if type(value) is not int or not minimum <= value < 2**53:
        raise ValueError('invalid-number')
    return value


def sanitize_report(report, namespace_pid):
    rows, seen = [], set()

    def visit(node, parent, depth):
        if depth > 16 or len(rows) >= 128 or type(node) is not dict:
            raise ValueError('report-shape')
        header = node['header']
        if (header['processId'] != namespace_pid or header['nodejsVersion'] != 'v24.22.1'
                or header['reportVersion'] != 5 or 'environmentVariables' in node
                or 'networkInterfaces' in header):
            raise ValueError('report-identity-or-privacy')
        tid = integer(header['threadId'])
        if tid in seen or (parent == -1 and tid != 0) or (parent != -1 and tid == 0):
            raise ValueError('thread-identity')
        if parent == -1 and (header['event'] != 'SIGWINCH' or header['trigger'] != 'Signal'):
            raise ValueError('report-trigger')
        seen.add(tid)
        role = 1 if parent == -1 else ROLES.get(header.get('event'), 0)
        rows.append([tid, parent, role, *[integer(node['javascriptHeap'][k]) for k in HEAP_KEYS]])
        workers = node['workers']
        if type(workers) is not list:
            raise ValueError('workers-shape')
        for child in workers:
            visit(child, tid, depth + 1)

    visit(report, -1, 0)
    return {'rows': rows, 'columns': ['threadId', 'parentThreadId', 'roleEnum', *HEAP_KEYS],
            'physicalHeapBytes': sum(row[3] for row in rows),
            'unknownRoles': sum(row[2] == 0 for row in rows), 'isolateCount': len(rows)}


def zero_oom(groups):
    return all(type(groups[g][e].get(k)) is int and groups[g][e][k] == 0
               for g in ('outer', 'service') for e in ('events', 'eventsLocal')
               for k in ('oom', 'oom_kill')) and all(
                   groups[g][e].get('oom_group_kill', 0) == 0
                   for g in ('outer', 'service') for e in ('events', 'eventsLocal'))


def identity(pid):
    root = Path('/proc') / str(pid)
    before = root.joinpath('stat').read_text().rsplit(')', 1)[1].split()
    status = dict(line.split(':', 1) for line in root.joinpath('status').read_text().splitlines())
    value = [pid, int(status['NSpid'].split()[-1]), int(before[19])]
    if root.joinpath('stat').read_text().rsplit(')', 1)[1].split()[19] != before[19]:
        raise ValueError('pid-reused')
    return value


def private_json(path, limit, uid):
    fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    try:
        info = os.fstat(fd)
        if (not stat.S_ISREG(info.st_mode) or info.st_nlink != 1 or info.st_uid != uid
                or stat.S_IMODE(info.st_mode) != 0o600 or info.st_size > limit):
            raise ValueError('private-file')
        raw = os.read(fd, limit + 1)
        if len(raw) > limit:
            raise ValueError('oversize')
        return json.loads(raw)
    finally:
        os.close(fd)


def listener_owners(service, network_pid):
    sockets = set()
    for name in ('tcp', 'tcp6'):
        for line in (Path('/proc') / str(network_pid) / 'net' / name).read_text().splitlines()[1:]:
            fields = line.split()
            if fields[1].split(':')[-1].upper() == '4965' and fields[3] == '0A':
                sockets.add('socket:[' + fields[9] + ']')
    owners = set()
    for value in (service / 'cgroup.procs').read_text().split():
        pid = int(value)
        try:
            for fd in (Path('/proc') / value / 'fd').iterdir():
                try:
                    if os.readlink(fd) in sockets:
                        owners.add(pid)
                except FileNotFoundError:
                    pass
        except FileNotFoundError:
            pass
    return owners


def pss(pid):
    values = dict(line.split(':', 1) for line in
                  (Path('/proc') / str(pid) / 'smaps_rollup').read_text().splitlines()[1:])
    return {'monoUs': time.monotonic_ns() // 1000,
            **{k: int(values[k].split()[0]) for k in ('Rss', 'Pss', 'Pss_Anon', 'Pss_File', 'Pss_Shmem')}}


class Capture:
    def __init__(self, private, service, gateway, controller, cpu):
        self.private, self.service = private, service
        self.gateway, self.controller, self.cpu = gateway, controller, cpu
        self.fd = None
        self.started = None
        self.result = {'schema': 1, 'status': 'pending', 'signalSent': False,
                       'rawExported': False, 'pidfdBound': False}

    def bound(self):
        pid = self.gateway[0]
        if identity(pid) != self.gateway or os.sched_getaffinity(pid) != {self.cpu}:
            raise ValueError('gateway-identity')
        expected = '0::/' + str(self.service.relative_to('/sys/fs/cgroup'))
        if (Path('/proc') / str(pid) / 'cgroup').read_text().strip() != expected:
            raise ValueError('gateway-cgroup')
        if listener_owners(self.service, pid) != {pid}:
            raise ValueError('listener-identity')
        with (Path('/proc') / str(pid) / 'cmdline').open('rb') as f:
            args = f.read(16384).split(b'\0')
        target = b'/opt/consumer/lib/node_modules/openclaw/openclaw.mjs'
        if target not in args or args[args.index(target) + 1:args.index(target) + 3] != [b'gateway', b'run']:
            raise ValueError('gateway-command')
        if self.fd is not None and select.select([self.fd], [], [], 0)[0]:
            raise ValueError('gateway-exited')

    def begin(self, checkpoint, groups):
        if self.started is not None or self.result['status'] != 'pending':
            raise ValueError('duplicate-capture')
        if (set(checkpoint) != {'schema', 'controller', 'gateway', 'monoUs'}
                or checkpoint['schema'] != 1 or checkpoint['controller'] != self.controller[1:]
                or checkpoint['gateway'] != self.gateway[1:]
                or identity(self.controller[0]) != self.controller or not zero_oom(groups)):
            raise ValueError('checkpoint-identity-or-oom')
        integer(checkpoint['monoUs'], 1)
        self.bound()
        self.fd = os.pidfd_open(self.gateway[0], 0)
        self.bound()
        self.result.update({'gateway': self.gateway, 'controller': self.controller,
                            'checkpointMonoUs': checkpoint['monoUs'], 'pidfdBound': True,
                            'before': pss(self.gateway[0]), 'beforeGroups': groups})
        self.started = time.monotonic()
        # A stale file or dangling symlink must never be attributed to this signal.
        if os.path.lexists(self.private / 'gateway.json'):
            raise ValueError('preexisting-report')
        signal.pidfd_send_signal(self.fd, signal.SIGWINCH)
        self.result.update({'signalSent': True, 'signalMonoUs': time.monotonic_ns() // 1000,
                            'status': 'waiting'})

    def poll(self, groups):
        if self.result['status'] != 'waiting':
            return self.result['status'] == 'complete'
        if not zero_oom(groups):
            raise ValueError('report-oom')
        self.bound()
        if time.monotonic() - self.started > TIMEOUT_SECONDS:
            raise TimeoutError('report-timeout')
        try:
            report = private_json(self.private / 'gateway.json', MAX_BYTES, 1000)
        except (FileNotFoundError, json.JSONDecodeError):
            return False
        numeric = sanitize_report(report, self.gateway[1])
        self.bound()
        self.result.update({'status': 'complete', 'report': numeric,
                            'after': pss(self.gateway[0]), 'afterGroups': groups})
        return True

    def finish(self, failure=None):
        if failure:
            self.result['status'] = 'failed'
            self.result['failureClass'] = failure
        if self.fd is not None:
            os.close(self.fd)
            self.fd = None
        # Caller first quiesces the container, so the native writer cannot recreate it.
        path = self.private / 'gateway.json'
        path.unlink(missing_ok=True)
        self.result['rawRemoved'] = not path.exists()
        return self.result


def evaluate_prechat(receipt):
    from evaluate import evaluate
    normal = evaluate(receipt)
    resource_gates = ('host', 'container', 'samples', 'final', 'outerGeometry',
                      'outerSwap', 'outerOom', 'serviceGeometry', 'serviceSwap',
                      'serviceOom', 'outerPeak', 'singleCpu', 'oomGroup', 'unmodifiedProduct')
    capture = receipt.get('prechatReport', {})
    control = receipt.get('controllerResult') or {}
    final = receipt.get('final')
    checks = {key: normal['gates'][key] for key in resource_gates}
    checks.update({'capture': capture.get('status') == 'complete',
              'pidfd': capture.get('pidfdBound') is True,
              'rawRemoved': capture.get('rawRemoved') is True,
              'noChat': control.get('prechatReportComplete') is True and control.get('ack') is False,
              'zeroOom': final is not None and zero_oom(final),
              'host': receipt.get('hostFailure') is None})
    return {'diagnosticPass': all(checks.values()), 'syntheticPass': False,
            'issueAcceptance': False, 'checks': checks}
