"""Scoped kernel evidence derived from the original ARM64 trial collector."""
import datetime
import json
from pathlib import Path
import re
import subprocess
import sys


def journal_command(boot):
    # journalctl expects the compact boot ID and names its kernel filter --dmesg.
    return ['journalctl', '--dmesg', '--boot=' + boot.replace('-', ''),
            '--output=json', '--no-pager']


def classify_cgroup(value, owned):
    if value is None:
        return 'missing'
    if value == owned:
        return 'outer'
    for name in ('service', 'controller'):
        if value == owned + '/' + name or value.startswith(owned + '/' + name + '/'):
            return name
    return 'other-owned' if value.startswith(owned + '/') else 'outside'


def last_identity(receipt, pid, mono_us):
    for frame in reversed(receipt['frames']):
        if frame['monoMs'] * 1000 > mono_us:
            continue
        if mono_us - frame['monoMs'] * 1000 > 1000000:
            return None
        for host, inner, birth in frame.get('pidIdentities', []):
            if host == pid:
                leaders = [row for row in frame['leaders'] if row[0] == inner and row[1] == birth]
                classification = next((row for row in receipt.get('firstCommandObservations', [])
                                       if row[:3] == [host, inner, birth] and row[3] * 1000 <= mono_us), None)
                return {'hostPid': host, 'namespacePid': inner, 'startTick': birth,
                        'roleCode': leaders[0][3] if len(leaders) == 1 else None,
                        'wasObservedListener': frame['listenerPid'] == inner,
                        'observedMonotonicUs': round(frame['monoMs'] * 1000),
                        'commandObservation': classification,
                        'relation': 'last sampled identity; kernel did not emit startTick'}
    return None


def collect_rows(items, scope, receipt):
    boot = scope['bootId'].replace('-', '')
    owned = scope['cgroup'].removeprefix('/sys/fs/cgroup')
    victims, rows = {}, []
    for item in items:
        assert item.get('_BOOT_ID') == boot
        message = item.get('MESSAGE', '')
        if not isinstance(message, str):
            continue
        if 'oom-kill:' in message:
            fields = dict(re.findall(r'(?:^|,)(constraint|oom_memcg|task_memcg)=([^,\s]+)',
                                     message.removeprefix('oom-kill:')))
            trigger = classify_cgroup(fields.get('oom_memcg'), owned)
            victim = classify_cgroup(fields.get('task_memcg'), owned)
            if trigger not in ('outer', 'service', 'controller', 'other-owned') and victim not in ('outer', 'service', 'controller', 'other-owned'):
                continue
            match = re.search(r'task=([^,\s]+),pid=(\d+)', message)
            if match:
                comm, pid = match.groups()
                mono = int(item['__MONOTONIC_TIMESTAMP'])
                victims[int(pid)] = {'pid': int(pid),
                    'commClass': comm if comm in ('node', 'bun', 'python3', 'tini') else 'other',
                    'oomMonotonicUs': mono,
                    'constraintClass': {'CONSTRAINT_MEMCG': 'memcg', 'CONSTRAINT_NONE': 'global'}.get(fields.get('constraint'), 'other'),
                    'triggerCgroupClass': trigger, 'victimCgroupClass': victim,
                    'lastObservedIdentity': last_identity(receipt, int(pid), mono)}
        match = re.search(r'Killed process (\d+) \(([^)]+)\).*?anon-rss:(\d+)kB, file-rss:(\d+)kB, shmem-rss:(\d+)kB', message)
        if match and int(match[1]) in victims:
            row = dict(victims[int(match[1])])
            row.update(anonRssKiB=int(match[3]), fileRssKiB=int(match[4]), shmemRssKiB=int(match[5]),
                       killedMonotonicUs=int(item['__MONOTONIC_TIMESTAMP']))
            rows.append(row)
    return {'status': 'readable', 'sameBoot': True, 'matchedOomVictims': list(victims.values()),
            'kernelRecordedVictimRss': rows, 'rawLogsRetained': False}


def collect(value):
    scope, receipt = value['scope'], value['receipt']
    boot = Path('/proc/sys/kernel/random/boot_id').read_text().strip()
    assert scope['bootId'] == boot
    assert re.fullmatch('[a-f0-9]{64}', scope['containerId'])
    owned = scope['cgroup'].removeprefix('/sys/fs/cgroup')
    assert owned.startswith('/') and not owned.endswith('/') and scope['containerId'] in owned.split('/')[-1]
    start, end = float(scope['startEpoch']), float(scope['endEpoch'])
    assert 0 < end - start < 400
    # An empty interval alone cannot prove that this host exposes its kernel journal.
    probe = subprocess.run(journal_command(boot) + ['--lines=1'],
                           capture_output=True, timeout=5)
    assert probe.returncode == 0 and 0 < len(probe.stdout) < 131072
    assert json.loads(probe.stdout.splitlines()[-1]).get('_BOOT_ID') == boot.replace('-', '')
    def stamp(value):
        return datetime.datetime.fromtimestamp(value, datetime.timezone.utc).strftime('%Y-%m-%d %H:%M:%S.%f UTC')
    proc = subprocess.Popen(journal_command(boot) + ['--since=' + stamp(start), '--until=' + stamp(end)],
                            stdout=subprocess.PIPE, stderr=subprocess.DEVNULL)
    def items():
        total = 0
        while raw := proc.stdout.readline(131073):
            total += len(raw)
            assert len(raw) <= 131072 and total <= 8 * 2**20
            yield json.loads(raw)
    try:
        result = collect_rows(items(), scope, receipt)
        assert proc.wait(timeout=5) == 0
        result['workloadSeconds'] = round(end - start, 6)
        return result
    finally:
        if proc.poll() is None:
            proc.terminate()
            proc.wait(timeout=5)


if __name__ == '__main__':
    try:
        raw = sys.stdin.buffer.read(16 * 2**20 + 1)
        assert len(raw) <= 16 * 2**20
        result = collect(json.loads(raw))
    except Exception as error:
        result = {'status': 'unavailable', 'errorClass': type(error).__name__, 'rawLogsRetained': False}
    print(json.dumps(result, separators=(',', ':')))
