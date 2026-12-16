"""Harmless exact-Node signal and recursive exclusion qualification."""
import json
import os
from pathlib import Path
import selectors
import signal
import subprocess
import sys
import tempfile
import time

from prechat_report import NODE_OPTIONS, sanitize_report

PROGRAM = r'''
const {Worker}=require('node:worker_threads');
const nested="const {parentPort}=require('node:worker_threads');parentPort.postMessage(1);setInterval(()=>{},1000);";
const direct="const {Worker,SHARE_ENV,parentPort}=require('node:worker_threads');const w=new Worker("+JSON.stringify(nested)+",{eval:true,name:'state-read',execArgv:[],env:SHARE_ENV});w.once('message',()=>parentPort.postMessage(1));";
const worker=new Worker(direct,{eval:true,name:'sqlite-store',execArgv:[],env:{...process.env}});
worker.once('message',()=>process.stdout.write('ready\n'));
'''


def probe(node, root):
    assert subprocess.check_output([node, '--version'], text=True).strip() == 'v24.22.1'
    with tempfile.TemporaryDirectory(prefix='report-probe-', dir=root) as directory:
        report = Path(directory) / 'gateway.json'
        child = subprocess.Popen([node, '--report-on-signal', '--report-signal=SIGWINCH',
                                  '--report-compact', '--report-directory=' + directory,
                                  '--report-filename=gateway.json', '-e', PROGRAM],
                                 env={'PATH': os.environ['PATH'], 'NODE_OPTIONS': NODE_OPTIONS,
                                      'SYNTHETIC_ENV': 'public-fixture-marker'},
                                 stdin=subprocess.DEVNULL, stdout=subprocess.PIPE,
                                 stderr=subprocess.DEVNULL, umask=0o077, start_new_session=True)
        fd = None
        try:
            with selectors.DefaultSelector() as selector:
                selector.register(child.stdout, selectors.EVENT_READ)
                assert selector.select(10) and child.stdout.readline() == b'ready\n'
            if sys.platform == 'linux':
                fd = os.pidfd_open(child.pid)
                signal.pidfd_send_signal(fd, signal.SIGWINCH)
            else:
                # Exact owned child on macOS; Linux execution must exercise pidfd.
                child.send_signal(signal.SIGWINCH)
            deadline = time.monotonic() + 10
            while time.monotonic() < deadline:
                try:
                    assert report.stat().st_size <= 8 * 2**20
                    raw = report.read_bytes()
                    parsed = json.loads(raw)
                    break
                except (FileNotFoundError, json.JSONDecodeError):
                    time.sleep(.02)
            else:
                raise TimeoutError('native-report')
            numeric = sanitize_report(parsed, child.pid)
            assert numeric['isolateCount'] == 3
            assert all(row[3] > 0 for row in numeric['rows'])
            assert any(row[1] > 0 for row in numeric['rows'])
            # Node hardcodes pretty formatting for nested GetNodeReport streams.
            assert raw.startswith(b'{"header":{')
            return {'node24': True, 'recursiveIsolates': 3, 'exclusions': True,
                    'signal': 'SIGWINCH', 'pidfd': fd is not None, 'outerCompact': True}
        finally:
            if fd is not None:
                os.close(fd)
            if child.poll() is None:
                child.terminate()
                try:
                    child.wait(timeout=3)
                except subprocess.TimeoutExpired:
                    child.kill()
                    child.wait(timeout=3)
            child.stdout.close()
            report.unlink(missing_ok=True)


if __name__ == '__main__':
    try:
        print(json.dumps(probe(sys.argv[1], sys.argv[2])))
    except BaseException:
        print('[report-probe] FAILED (exit 1)', file=sys.stderr)
        raise SystemExit(1)
