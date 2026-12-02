"""Own the detached worker, its private scratch and its terminal log line."""
from contextlib import ExitStack
import os
from pathlib import Path
import shutil
import signal
import subprocess as sp
import sys
import tempfile
import time
import uuid

GIB = 1 << 30


def guard(out, mode, lock):
    stopping = False
    def stop(*_):
        nonlocal stopping
        stopping = True
    signal.signal(signal.SIGINT, stop); signal.signal(signal.SIGTERM, stop)
    worker = None; code = 1
    try:
        system_tmp = Path(sp.check_output(['getconf','DARWIN_USER_TEMP_DIR'],text=True,timeout=3).strip())
        paths = {out, system_tmp, Path.cwd(), Path(tempfile.gettempdir())}
        def reason(reserve):
            if stopping or (out/'STOP').exists(): return 'stop requested'
            if any(shutil.disk_usage(p).free < reserve*GIB for p in paths): return f'less than {reserve} GiB free disk'
            if sp.check_output(['sysctl','-n','kern.memorystatus_vm_pressure_level'],text=True,timeout=3).strip() != '1':
                return 'macOS memory pressure is not normal'
        with ExitStack() as cleanup:
            scratch = cleanup.enter_context(tempfile.TemporaryDirectory(prefix='raw-',dir=out))
            why = reason(24)
            if why: raise RuntimeError(why)
            env = dict(os.environ, OPENCLAW_GPU_TRACE_DIR=str(out), TMPDIR=scratch+'/', TMP=scratch, TEMP=scratch)
            # Instruments can use Darwin's per-user temp directory instead of TMPDIR.
            suffix = 'openclaw-gpu-' + uuid.uuid4().hex
            base_env = dict(env); base_env.pop('DIRHELPER_USER_DIR_SUFFIX',None)
            trace_env = dict(base_env,DIRHELPER_USER_DIR_SUFFIX=suffix)
            for key in ('DARWIN_USER_TEMP_DIR','DARWIN_USER_CACHE_DIR'):
                def directory(e):
                    return Path(sp.check_output(['getconf',key],env=e,text=True,timeout=3).strip()).resolve(strict=True)
                owned = directory(base_env)/suffix
                owned.mkdir(mode=0o700); cleanup.callback(shutil.rmtree,owned)
                if directory(trace_env) != owned: raise RuntimeError('Cannot isolate '+key)
                if key == 'DARWIN_USER_TEMP_DIR': env['OPENCLAW_TRACE_TMP'] = str(owned)
            env['OPENCLAW_TRACE_SUFFIX'] = suffix
            worker = sp.Popen(['/bin/bash','scripts/ios-gpu-handoff.sh','--worker',str(out),mode],env=env,start_new_session=True)
            try:
                while worker.poll() is None:
                    why = reason(16)
                    if why: raise RuntimeError(why)
                    time.sleep(1)
                code = worker.returncode
            finally:
                if worker.poll() is None:
                    (out/'STOP').touch(); os.killpg(worker.pid,signal.SIGTERM)
                    # Give the lane and recorder time to run their own ensure/finally blocks.
                    until = time.monotonic()+100
                    while time.monotonic()<until:
                        worker.poll()
                        try: os.killpg(worker.pid,0)
                        except ProcessLookupError: break
                        time.sleep(.25)
                    else: os.killpg(worker.pid,signal.SIGKILL)
                    worker.wait()
    except (OSError,RuntimeError,sp.SubprocessError) as error:
        print('GPU trace stopped:',error,flush=True); code = 1
    finally:
        if sp.call([sys.executable,'scripts/ios-gpu-scheduler.py','retire',str(out/'raw-files.jsonl')]): code=1
        if mode != '--smoke':
            with (out/'window.txt').open('w') as f: sp.call([sys.executable,'scripts/ios-gpu-window.py',str(out)],stdout=f)
        lock.rmdir()
        print(f'GPU_TRACE_DONE exit={code}',flush=True)
    return code


if __name__=='__main__': sys.exit(guard(Path(sys.argv[1]),sys.argv[2],Path(sys.argv[3])))
