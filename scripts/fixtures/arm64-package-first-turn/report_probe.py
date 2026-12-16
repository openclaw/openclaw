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

from prechat_report import CaptureError, NODE_OPTIONS, Reason, private_json, sanitize_report

PROGRAM = r'''
const {Worker}=require('node:worker_threads');
const nested="const {parentPort}=require('node:worker_threads');parentPort.postMessage(1);setInterval(()=>{},1000);";
const direct="const {Worker,SHARE_ENV,parentPort}=require('node:worker_threads');const w=new Worker("+JSON.stringify(nested)+",{eval:true,name:'state-read',execArgv:[],env:SHARE_ENV});w.once('message',()=>parentPort.postMessage(1));";
const worker=new Worker(direct,{eval:true,name:'shared-worker-h',execArgv:[],env:{...process.env}});
const empty="const {Worker,parentPort,workerData}=require('node:worker_threads');if(Object.keys(process.env).length!==0)throw Error('unexpected worker environment');const w=new Worker("+JSON.stringify(nested)+",{eval:true,name:'state-read',execArgv:[],env:{NODE_OPTIONS:workerData}});w.once('message',()=>parentPort.postMessage(1));";
const heartbeat=new Worker(empty,{eval:true,name:'state-lease-hb',execArgv:[],env:{},workerData:process.env.NODE_OPTIONS});
Promise.all([worker,heartbeat].map(w=>new Promise(resolve=>w.once('message',resolve)))).then(()=>process.stdout.write('ready\n'));
'''


def probe(node, root):
    assert subprocess.check_output([node, '--version'], text=True).strip() == 'v24.22.1'
    with tempfile.TemporaryDirectory(prefix='report-probe-', dir=root) as directory:
        report = Path(directory) / 'gateway.json'
        child = subprocess.Popen([node, '--report-on-signal', '--report-signal=SIGWINCH',
                                  '--report-compact', '--report-directory=' + directory,
                                  '--report-filename=gateway.json', '--max-old-space-size=256',
                                  '--max-semi-space-size=4', '-e', PROGRAM],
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
                    parsed = private_json(report, 8 * 2**20, os.getuid())
                    break
                except (FileNotFoundError, json.JSONDecodeError):
                    time.sleep(.02)
            else:
                raise TimeoutError('native-report')
            # This is a pure projector probe. Actual product Capture additionally
            # requires the owner-bound Docker inspect NetworkMode=none admission.
            numeric = sanitize_report(parsed, child.pid, allow_worker_omissions=True)
            assert numeric['reportedIsolateCount'] == 5 and numeric['isolateCount'] == 4
            assert numeric['coverage'] == 'partial' and numeric['omittedIsolates'] == 1
            assert numeric['omissionReasons'] == [[int(Reason.ENVIRONMENT), 1], [int(Reason.NETWORK), 1]]
            assert any(row[2] > 43 and row[-1] == 1 for row in numeric['rows'])
            assert all(row[3] > 0 for row in numeric['rows'])
            assert any(row[1] > 0 for row in numeric['rows'])
            private = [w for w in parsed['workers'] if 'environmentVariables' in w]
            assert len(private) == 1
            # Native reports read the process environment even for JS env:{}.
            assert private[0]['environmentVariables']['SYNTHETIC_ENV'] == 'public-fixture-marker'
            assert 'public-fixture-marker' not in json.dumps(numeric)
            assert all(key not in json.dumps(numeric) for key in ('environmentVariables', 'networkInterfaces'))
            parsed['environmentVariables'] = {}
            try:
                sanitize_report(parsed, child.pid, allow_worker_omissions=True)
            except CaptureError as error:
                assert error.reason == Reason.ENVIRONMENT
            else:
                raise AssertionError('unqualified main accepted')
            # Node hardcodes pretty formatting for nested GetNodeReport streams.
            with report.open('rb') as source:
                assert source.read(11) == b'{"header":{'
            return {'node24': True, 'recursiveIsolates': 5, 'includedIsolates': 4,
                    'omittedIsolates': 1, 'emptyEnvReproduced': True, 'mainRefusal': True,
                    'privateFile': True, 'rawExported': False, 'signal': 'SIGWINCH',
                    'pidfd': fd is not None, 'outerCompact': True, 'scriptMap': True}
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
