#!/usr/bin/env python3
import argparse
import ast
import datetime
import json
import os
from pathlib import Path
import re
import signal
import subprocess
import sys
from urllib.parse import urlsplit

HERE = Path(__file__).resolve().parent
CHECKOUT = HERE.parents[1]
SPEC = json.loads((HERE / 'experiment.json').read_text())
CANCELLING = False


def parse_meminfo(text):
    match = re.search(r'^MemTotal:\s+(\d+)\s+kB$', text, re.MULTILINE)
    if not match:
        raise RuntimeError('Cannot read MemTotal from destination /proc/meminfo')
    return int(match.group(1)) * 1024


def memory_bytes():
    physical = parse_meminfo(Path('/proc/meminfo').read_text())
    limits = [physical]
    for file in (Path('/sys/fs/cgroup/memory.max'), Path('/sys/fs/cgroup/memory/memory.limit_in_bytes')):
        if file.exists():
            value = file.read_text().strip()
            if value.isdigit() and int(value) > 0:
                limits.append(int(value))
    return {'physicalBytes': physical, 'effectiveBytes': min(limits), 'source': 'destination /proc/meminfo and cgroup limits; no lease telemetry'}


def run(argv, cwd, env, log, seconds):
    print('START ' + log.name, flush=True)
    with log.open('ab') as stream:
        child = subprocess.Popen(argv, cwd=cwd, env=env, stdin=subprocess.DEVNULL,
                                 stdout=stream, stderr=subprocess.STDOUT, start_new_session=True)
        try:
            code = child.wait(timeout=seconds)
        except (subprocess.TimeoutExpired, KeyboardInterrupt):
            os.killpg(child.pid, signal.SIGTERM)
            try:
                child.wait(timeout=30)
            except subprocess.TimeoutExpired:
                os.killpg(child.pid, signal.SIGKILL)
                child.wait()
            raise
    if code:
        raise RuntimeError(f'{log.name} exited {code}; inspect {log}')
    print('END ' + log.name + ' exit=0', flush=True)


def stop(signum, frame):
    global CANCELLING
    if not CANCELLING:
        CANCELLING = True
        raise KeyboardInterrupt


def environment(root, repo):
    env = dict(os.environ)
    env.update(KNOWLEDGE_EVAL_REMOTE='1', KNOWLEDGE_EVAL_SCRATCH_BUILD='1',
               KNOWLEDGE_EVAL_ROOT=str(root), KNOWLEDGE_EVAL_REPO=str(repo),
               WARM_EVAL_ROOT=str(root / 'warm-runtime'), KNOWLEDGE_EVAL_PORT='23900',
               KNOWLEDGE_EVAL_MODEL_CATALOG=str(HERE / 'verified-model-catalog.json'),
               KNOWLEDGE_EVAL_PRICES=str(HERE / 'verified-route-prices.json'),
               KNOWLEDGE_EVAL_UPSTREAM=env.get('OPENAI_BASE_URL', 'https://api.openai.com/v1'),
               TOOL_BUDGET_CHECK_ROOT=str(root / 'offline-checks'), NODE_USE_ENV_PROXY='1',
               TOOL_BUDGET_GRACE_MS='20000')
    if not env.get('TMPDIR'):
        scratch = root / 'tmp'
        scratch.mkdir(mode=0o700)
        env['TMPDIR'] = str(scratch)
    return env


def check():
    root = CHECKOUT / '.openclaw/tmp' / ('tool-budget-check-' + str(os.getpid()))
    root.mkdir(parents=True, mode=0o700)
    (root / 'controller').mkdir()
    env = environment(root, CHECKOUT)
    env.pop('OPENAI_API_KEY', None)
    for file in HERE.rglob('*.py'):
        ast.parse(file.read_text())
    for file in HERE.rglob('*.mjs'):
        subprocess.run(['node', '--check', str(file)], check=True)
    assert parse_meminfo('MemTotal:       16777216 kB\nMemFree: 100 kB\n') == 16 * 1024**3
    try:
        parse_meminfo('MemFree: 100 kB\n')
    except RuntimeError:
        pass
    else:
        raise AssertionError('Missing physical memory must not pass')
    subprocess.run(['node', str(HERE / 'warm-eval/static-check.mjs')], env=env, check=True)
    subprocess.run(['node', str(HERE / 'knowledge-eval/accounting-check.mjs')], env=env, check=True)
    print('CHECK OK: syntax, fixture hashes, grading, accounting and RAM parser; no models, builds, Gateways or leases')


def main():
    parser = argparse.ArgumentParser(description='Run the fixed tool-budget matrix on this Linux machine. Default execution uses paid model requests.')
    parser.add_argument('--check', action='store_true', help='Offline syntax, fixture, grader, accounting and RAM-parser checks only')
    args = parser.parse_args()
    if args.check:
        check()
        return 0
    if sys.platform != 'linux':
        raise RuntimeError('The prepared Gateway/browser harness requires a Linux destination')
    if not os.environ.get('OPENAI_API_KEY'):
        raise RuntimeError('Provide OPENAI_API_KEY through the destination environment or protected egress; never put it in this repository')
    upstream = urlsplit(os.environ.get('OPENAI_BASE_URL', 'https://api.openai.com/v1'))
    if upstream.scheme != 'https' or not upstream.netloc or upstream.username or upstream.password or upstream.query or upstream.fragment:
        raise RuntimeError('OPENAI_BASE_URL must be an authorized HTTPS endpoint without credentials, query or fragment')
    version = subprocess.check_output(['node', '--version'], text=True).strip()
    number = tuple(map(int, version.lstrip('v').split('.')[:3]))
    if not (number[0] == 24 and number >= (24, 16, 0) or number >= (26, 1, 0)):
        raise RuntimeError('Use Node 24.16+ within 24.x, or 26.1+, as required by the pinned source')
    subprocess.run(['pnpm', '--version'], check=True)
    ram = memory_bytes()
    if ram['effectiveBytes'] < SPEC['minimumUsableMemoryBytes']:
        raise RuntimeError('Destination has less than 15 GiB usable RAM; provision at least 16 GiB')
    stamp = datetime.datetime.now(datetime.timezone.utc).strftime('%Y%m%dT%H%M%SZ')
    root = CHECKOUT / '.openclaw/tmp' / f'tool-budget-{stamp}-{os.getpid()}'
    root.mkdir(parents=True, mode=0o700)
    control = root / 'controller'
    control.mkdir()
    source = root / 'source'
    env = environment(root, source)
    setup = dict(env, KNOWLEDGE_EVAL_ALLOW_PAID='0')
    setup.pop('OPENAI_API_KEY', None)
    (control / 'destination-memory.json').write_text(json.dumps(ram, indent=2))
    print('RESULT DIRECTORY ' + str(root), flush=True)
    result = {'startedAt': stamp, 'baseCommit': SPEC['baseCommit'], 'expectedQuestions': SPEC['expectedMeasuredTrials'], 'complete': False}
    code = 1
    try:
        present = subprocess.run(['git', 'cat-file', '-e', SPEC['baseCommit'] + '^{commit}'], cwd=CHECKOUT, capture_output=True)
        if present.returncode:
            run(['git', 'fetch', 'origin', SPEC['baseCommit']], CHECKOUT, setup, control / 'fetch.log', 300)
        run(['git', 'worktree', 'add', '--detach', str(source), SPEC['baseCommit']], CHECKOUT, setup, control / 'worktree.log', 120)
        run(['pnpm', 'install', '--frozen-lockfile'], source, setup, control / 'install.log', 1800)
        chrome = os.environ.get('WARM_EVAL_CHROME')
        if not chrome:
            chrome = subprocess.check_output(['node', '-e', 'process.stdout.write(require("playwright-core").chromium.executablePath())'], cwd=source, env=setup, text=True)
            if not Path(chrome).is_file():
                run(['pnpm', 'exec', 'playwright', 'install', 'chromium'], source, setup, control / 'browser-install.log', 600)
        if not Path(chrome).is_file() or not os.access(chrome, os.X_OK):
            raise RuntimeError('WARM_EVAL_CHROME must identify an installed executable Chromium')
        env['WARM_EVAL_CHROME'] = chrome
        setup['WARM_EVAL_CHROME'] = chrome
        run(['node', str(HERE / 'controller.mjs'), 'prepare'], source, setup, control / 'prepare.log', 2700)
        run(['node', str(HERE / 'controller.mjs'), 'paid'], source, dict(env, KNOWLEDGE_EVAL_ALLOW_PAID='1'), control / 'matrix.log', 5400)
        result['complete'] = True
        code = 0
    except (Exception, KeyboardInterrupt) as error:
        result['error'] = type(error).__name__ + ': ' + str(error)
        print(result['error'], file=sys.stderr, flush=True)
    finally:
        result['endedAt'] = datetime.datetime.now(datetime.timezone.utc).isoformat()
        (control / 'run.json').write_text(json.dumps(result, indent=2))
        subprocess.run([sys.executable, str(HERE / 'report.py'), str(root)], cwd=CHECKOUT, check=False)
        print('END ' + json.dumps(result), flush=True)
        print('Preserved source worktree, isolated state and evidence at ' + str(root), flush=True)
    return code


if __name__ == '__main__':
    os.umask(0o077)
    for sig in (signal.SIGINT, signal.SIGTERM):
        signal.signal(sig, stop)
    try:
        raise SystemExit(main())
    except Exception as error:
        print(type(error).__name__ + ': ' + str(error), file=sys.stderr)
        raise SystemExit(1)
