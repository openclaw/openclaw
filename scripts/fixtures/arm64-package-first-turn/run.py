import hashlib
import json
import os
from pathlib import Path
import platform
import re
import shutil
import signal
import subprocess
import sys
import tempfile
import threading
import uuid

from evaluate import evaluate
from prechat_report import evaluate_prechat, terminate_into_cleanup

SOURCE = Path(__file__).resolve().parent
REPOSITORY = SOURCE.parents[2]
DIAGNOSTIC = sys.argv[3:] == ["--prechat-report"]
assert len(sys.argv) == (4 if DIAGNOSTIC else 3)
artifact, output = map(Path, sys.argv[1:3])
assert artifact.is_absolute() and artifact.is_file()
assert output.is_absolute() and not output.exists()
output.mkdir(mode=0o755)
expected = json.loads((SOURCE / 'candidate.json').read_text())
work = None
environment = None
containers = []
image_id = None
owner = str(uuid.uuid4())
phase = 'admission'
status = 1
report = {'schema': 1, 'syntheticOnly': True, 'issueAcceptance': False, 'package': expected}


def invoke(args, seconds=30):
    return subprocess.run(args, env=environment, capture_output=True, timeout=seconds, check=True)


def listed(name=None):
    args = ['docker', 'container', 'ls', '--all', '--no-trunc']
    if name:
        args += ['--filter', 'name=' + name]
    raw = invoke(args + ['--format', '{{.ID}} {{.Names}}'], 20).stdout
    assert len(raw) < 1048576
    rows = []
    for line in raw.decode().splitlines():
        identifier, names = line.split(' ', 1)
        assert re.fullmatch('[0-9a-f]{64}', identifier)
        rows.append((identifier, names.split(',')))
    return rows


def run_child(args, seconds, cpu=None):
    child = subprocess.Popen(args, env=environment, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                             start_new_session=True, preexec_fn=(lambda: os.sched_setaffinity(0, {cpu})) if cpu is not None else None)
    byte_counts = [0, 0]
    def drain(stream, index):
        with stream:
            while chunk := stream.read(65536):
                byte_counts[index] += len(chunk)
    readers = [threading.Thread(target=drain, args=(stream, index), daemon=True)
               for index, stream in enumerate((child.stdout, child.stderr))]
    for reader in readers:
        reader.start()
    try:
        if cpu is not None:
            report['samplerAffinity'] = sorted(os.sched_getaffinity(child.pid))
            assert report['samplerAffinity'] == [cpu]
        child.wait(timeout=seconds)
    except BaseException:
        try:
            os.killpg(child.pid, signal.SIGTERM)
        except ProcessLookupError:
            pass
        try:
            child.wait(timeout=10)
        except subprocess.TimeoutExpired:
            try:
                os.killpg(child.pid, signal.SIGKILL)
            except ProcessLookupError:
                pass
            child.wait(timeout=10)
        raise
    finally:
        for reader in readers:
            reader.join(timeout=2)
        report.setdefault('children', []).append({'phase': phase, 'exit': child.returncode, 'outputBytes': byte_counts, 'drained': all(not reader.is_alive() for reader in readers)})
    assert all(not reader.is_alive() for reader in readers)
    return child.returncode


if DIAGNOSTIC:
    signal.signal(signal.SIGTERM, terminate_into_cleanup)

try:
    assert platform.system() == 'Linux' and platform.machine() in ('aarch64', 'arm64')
    assert os.geteuid() == 0 and Path('/sys/fs/cgroup/cgroup.controllers').is_file()
    assert re.fullmatch('[0-9a-f]{40}', expected['commit'])
    assert 0 < artifact.stat().st_size < 250 * 2**20
    assert hashlib.sha256(artifact.read_bytes()).hexdigest() == expected['tgzSha256']
    assert shutil.disk_usage(output).free > 8 * 2**30
    memory = dict(line.split(':', 1) for line in Path('/proc/meminfo').read_text().splitlines())
    assert int(memory['MemAvailable'].split()[0]) * 1024 > 2 * 2**30
    work = Path(tempfile.mkdtemp(prefix='arm64-package-first-turn-',
                                 dir=REPOSITORY if DIAGNOSTIC else output.parent))
    config = work / 'docker-config'
    config.mkdir(mode=0o700)
    environment = {'PATH': '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin', 'DOCKER_CONFIG': str(config)}
    assert invoke(['docker', 'info', '--format', '{{.CgroupVersion}}']).stdout.strip() == b'2'
    cpu = min(os.sched_getaffinity(0))
    report['runtime'] = {'kernel': platform.release(), 'docker': invoke(['docker', 'version', '--format', '{{.Server.Version}}']).stdout.decode().strip(), 'hostCPUs': len(os.sched_getaffinity(0)), 'selectedCPU': cpu}
    context = work / 'install'
    context.mkdir()
    shutil.copyfile(artifact, context / 'candidate.tgz')
    for name in ('Dockerfile', 'candidate.json', 'attest-installed.mjs'):
        shutil.copyfile(SOURCE / name, context / name)
    shutil.copyfile(REPOSITORY / 'scripts/docker/verify-fs-safe-native.mjs', context / 'verify-fs-safe-native.mjs')
    phase = 'package-install'
    tag = 'openclaw-first-turn:' + owner
    build = run_child(['docker', 'build', '--platform', 'linux/arm64', '--label', 'openclaw.arm-cost=' + owner,
                       '--label', 'org.opencontainers.image.revision=' + expected['commit'], '-t', tag, str(context)], 1500)
    assert build == 0
    image = json.loads(invoke(['docker', 'image', 'inspect', tag]).stdout)[0]
    image_id = image['Id']
    assert image['Architecture'] == 'arm64' and image['Os'] == 'linux'
    assert image['Config']['Labels']['openclaw.arm-cost'] == owner
    report['imageId'] = image_id
    packet = work / 'packet'
    packet.mkdir(mode=0o777)
    packet.chmod(0o777)
    (packet / 'proof').mkdir(mode=0o777)
    (packet / 'proof').chmod(0o777)
    if DIAGNOSTIC:
        private = work / 'native-report'
        private.mkdir(mode=0o700)
        os.chown(private, 1000, 1000)
    phase = 'fixture-build'
    name = 'arm64-package-prepare-' + owner
    containers.append(name)
    prepare_args = ['docker', 'run', '--rm', '--pull=never', '--name', name, '--label', 'openclaw.arm-cost=' + owner,
            '--network=none', '--read-only', '--no-healthcheck', '--cap-drop=ALL', '--security-opt=no-new-privileges',
            '--cpus=1', '--cpuset-cpus=' + str(cpu), '--memory=1g', '--memory-swap=1g', '--pids-limit=128',
            '--user=1000:1000', '--tmpfs', '/tmp:rw,nosuid,nodev,size=1g,mode=1777',
            '--mount', 'type=bind,src=' + str(REPOSITORY) + ',dst=/source,readonly',
            '--mount', 'type=bind,src=' + str(packet) + ',dst=/out', image_id,
            'node', '/source/scripts/fixtures/arm64-package-first-turn/prepare.mjs', '/out']
    if DIAGNOSTIC:
        probe_name = 'arm64-report-probe-' + owner
        containers.append(probe_name)
        probe_args = prepare_args[:prepare_args.index(image_id) + 1]
        probe_args[probe_args.index(name)] = probe_name
        probe_args += ['python3', '-B', '/source/scripts/fixtures/arm64-package-first-turn/report_probe.py', 'node', '/tmp']
        report['nativeReportProbe'] = json.loads(invoke(probe_args, 30).stdout)
        assert report['nativeReportProbe']['pidfd'] is True
        prepare_args.append('--prechat-report')
    invoke(prepare_args, 120)
    report['preparation'] = json.loads((packet / 'preparation.json').read_text())
    (packet / 'owner.json').write_text(json.dumps({'owner': owner, 'source': expected['commit']}))
    (packet / 'runtime-build.json').write_text(json.dumps({'tag': tag, 'image': image_id}))
    containers.append('arm-strict-' + owner[:8] + '-' + packet.name)
    phase = 'measurement'
    host_exit = run_child(['python3', '-B', str(SOURCE / 'host.py'), str(packet), owner, 'default-ui', str(cpu)] + (['--prechat-report'] if DIAGNOSTIC else []), 360, cpu)
    result_path = packet / 'arm-picker-default-ui-result.json'
    assert result_path.stat().st_size < 16 * 2**20
    receipt = json.loads(result_path.read_text())
    report['evaluation'] = evaluate_prechat(receipt) if DIAGNOSTIC else evaluate(receipt)
    report['hostExit'] = host_exit
    report['receipt'] = receipt
    status = 0 if host_exit == 0 and report['evaluation']['diagnosticPass' if DIAGNOSTIC else 'syntheticPass'] else 1
    phase = 'complete'
except BaseException as error:
    report['errorClass'] = type(error).__name__
    status = 1
finally:
    cleanup = True
    if environment is not None:
        for name in containers:
            try:
                matches = [identifier for identifier, names in listed(name) if name in names]
                if not matches:
                    continue
                assert len(matches) == 1
                identifier = matches[0]
                value = json.loads(invoke(['docker', 'container', 'inspect', identifier]).stdout)[0]
                assert value['Id'] == identifier and value['Config']['Labels']['openclaw.arm-cost'] == owner
                if value['State']['Running']:
                    invoke(['docker', 'stop', '--time', '5', identifier], 20)
                invoke(['docker', 'rm', identifier], 20)
                assert all(found != identifier and name not in names for found, names in listed())
            except BaseException:
                cleanup = False
        if image_id is not None and cleanup:
            try:
                image = json.loads(invoke(['docker', 'image', 'inspect', image_id]).stdout)[0]
                assert image['Config']['Labels']['openclaw.arm-cost'] == owner
                invoke(['docker', 'image', 'rm', tag], 30)
            except BaseException:
                cleanup = False
    # Delete the raw-only path even when native container cleanup fails. A writer
    # that still holds the unlinked inode cannot expose it through the artifact path.
    if DIAGNOSTIC and work is not None:
        raw = work / 'native-report' / 'gateway.json'
        try:
            raw.unlink(missing_ok=True)
            report['rawReportRemoved'] = not raw.exists()
        except OSError:
            report['rawReportRemoved'] = False
            cleanup = False
    if work is not None and cleanup:
        shutil.rmtree(work)
    report['phase'] = phase
    report['cleanup'] = cleanup
    data = (json.dumps(report, separators=(',', ':')) + '\n').encode()
    assert len(data) < 20 * 2**20
    (output / 'measurement.json').write_bytes(data)
    summary = {'phase': phase, 'status': status, 'cleanup': cleanup, 'bytes': len(data), 'sha256': hashlib.sha256(data).hexdigest(), 'evaluation': report.get('evaluation')}
    (output / 'summary.json').write_text(json.dumps(summary, indent=2) + '\n')
    print(json.dumps(summary))
exit_code = status if cleanup else 1
if exit_code:
    print('[arm64-package-first-turn] FAILED (exit 1)', file=sys.stderr)
raise SystemExit(exit_code)
