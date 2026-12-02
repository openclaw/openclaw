"""Run with python3 test/scripts/test_ios_gpu_trace.py. xctrace supplies the XML boundary."""
import contextlib
import io
import json
import os
import runpy
import shutil
import signal
import subprocess
import sys
import tempfile
import time
import unittest
from pathlib import Path
from unittest.mock import Mock, patch


class GPUTraceExportTest(unittest.TestCase):
    def test_guard_uses_private_scratch_when_darwin_user_temp_stays_fixed(self):
        scripts = Path(__file__).resolve().parents[2]/'scripts'
        guard = runpy.run_path(str(scripts/'ios-gpu-guard.py'))['guard']
        with tempfile.TemporaryDirectory() as root:
            out = Path(root)/'out'; out.mkdir(); lock = out/'lock'; lock.mkdir()
            shared = Path(root)/'shared'; shared.mkdir(); existing = shared/'instrumentsOther.ktrace'; existing.touch()
            native = subprocess.Popen
            def launch(args, **kw):
                if args[0] == '/bin/bash':
                    scratch = Path(kw['env']['TMPDIR']); self.assertEqual(scratch.parent, out)
                    (scratch/'private.trace').touch(); args = [sys.executable, '-c', 'pass']
                return native(args, cwd=scripts.parent, **kw)
            def system(args, **kw):
                if args == ['getconf','DARWIN_USER_TEMP_DIR']: return str(shared)
                self.assertEqual(args, ['sysctl','-n','kern.memorystatus_vm_pressure_level']); return '1'
            with patch.object(signal,'signal'), patch.object(subprocess,'check_output',system), patch.object(subprocess,'Popen',launch), \
                 patch.object(shutil,'disk_usage',return_value=shutil.disk_usage(out)._replace(free=40<<30)):
                self.assertEqual(guard(out, '--smoke', lock), 0)
            self.assertEqual(list(shared.iterdir()), [existing]); self.assertEqual(list(out.iterdir()), [])

    def test_simulator_attach_logs_pid_check_and_tool_output_on_success_and_failure(self):
        start = runpy.run_path(str(Path(__file__).resolve().parents[2]/'scripts/ios-gpu-scheduler.py'))['start']
        udid = 'DEADBEEF-1234-4567-89AB-1234567890AB'; pid = os.getpid()
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder); native = subprocess.Popen
            def recorder(args, **kw):
                if args[1:]==['simctl','spawn',udid,'launchctl','list']:
                    listing = f'PID\tStatus\tLabel\n{pid}0\t0\tother\n-\t{pid}\tother.{pid}'
                    if not fail: listing += f'\n{pid}\t0\ttarget'
                    return native([sys.executable,'-c',f'print({listing!r})'], **kw)
                self.assertEqual(args[args.index('--device')+1], udid)
                self.assertEqual(args[args.index('--attach')+1], str(pid))
                self.assertEqual(args[args.index('--time-limit')+1], '2s')
                script = "import os,sys,time; os.mkdir(sys.argv[1]); print('Recording completed. Saving output file...',flush=True); time.sleep(.4)"
                if fail: script = "import sys; print('stdout detail'); sys.stderr.write('Cannot find process for provided pid'); sys.exit(21)"
                return native([sys.executable,'-c',script,args[args.index('--output')+1]], **kw)
            clock = Mock(wraps=time)
            clock.monotonic.side_effect = lambda: time.monotonic() + (96 if '"event":"saving"' in status.read_text() else 0)
            notify = Mock(); notify.notify_register_check.return_value = notify.notify_check.return_value = 0
            with patch.dict(start.__globals__,time=clock,require_xcode=lambda:None), patch.object(signal,'signal'), \
                 patch.dict(os.environ,OPENCLAW_THREAD_INSTRUMENT='Thread Activity',OPENCLAW_GPU_TRACE_DIR=folder), \
                 patch.object(start.__globals__['ctypes'],'CDLL',return_value=notify), \
                 patch.object(subprocess,'check_output',return_value=folder), patch.object(subprocess,'Popen',recorder), \
                 patch.object(shutil,'disk_usage',return_value=shutil.disk_usage(root)._replace(free=40<<30)):
                for fail in (False, True):
                    trial = root/str(fail); trial.mkdir(); status = trial/'scheduler-status.jsonl'
                    self.assertEqual(start(trial, udid, pid, 2), 2 if fail else 0)
                    events = {r['event']:r for r in map(json.loads,status.read_text().splitlines())}
                    check = events['pre-attach']; self.assertEqual((check['device'],check['targetPid'],check['listed']), (udid,pid,not fail))
                    self.assertEqual(events['xctrace-stderr']['text'], 'Cannot find process for provided pid' if fail else '')
                    if fail:
                        self.assertEqual(events['xctrace-stdout']['text'], 'stdout detail\n')
                        self.assertEqual(events['stopped']['diagnostic'], 'target-pid-not-found')
                    else: self.assertEqual(events['stopped']['reason'], 'recorder-exit')

    def test_smoke_requires_both_off_cpu_states_on_one_thread(self):
        api = runpy.run_path(str(Path(__file__).resolve().parents[2]/'scripts/ios-gpu-scheduler.py'))
        rows = [dict(tid=7, state='waiting', durationNs=40), dict(tid=8, state='runnable', durationNs=2),
                dict(tid=7, state='running', durationNs=9), dict(tid=7, state='runnable', durationNs=0)]
        with self.assertRaises(api['Gap']): api['smoke_intervals'](42, rows)
        rows[-1]['durationNs'] = 3
        self.assertEqual(api['smoke_intervals'](42, rows), dict(pid=42, tid=7, runnableNs=3, blockedNs=40))

    def test_only_the_recorders_new_writable_spool_is_removed_after_exit(self):
        api = runpy.run_path(str(Path(__file__).resolve().parents[2]/'scripts/ios-gpu-scheduler.py'))
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp).resolve(); ours = root/'instrumentsOwn.ktrace'; other = root/'instrumentsOther.ktrace'
            journal = root/'journal'; other.touch()
            child = subprocess.Popen([sys.executable,'-c',
                'import sys; f=open(sys.argv[1],"wb"); print("ready",flush=True); sys.stdin.read()',str(ours)],
                start_new_session=True, stdin=subprocess.PIPE, stdout=subprocess.PIPE)
            try:
                self.assertEqual(child.stdout.readline(),b'ready\n')
                api['observe_raw'](child.pid,{ours,other},{},journal)
            finally:
                child.communicate(timeout=5)
            self.assertTrue(ours.exists())
            api['retire_raw'](journal)
            self.assertFalse(ours.exists()); self.assertTrue(other.exists())

    def test_selects_the_window_with_both_a_stack_and_scheduler_interval(self):
        scripts = Path(__file__).resolve().parents[2] / 'scripts'
        export = runpy.run_path(str(scripts/'ios-gpu-scheduler.py'))['export']
        hits = [dict(pid=pid, app=40, js=start, kill=start+1) for pid, start in [(41, 101), (42, 103), (43, 105)]]
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            (root/'scheduler-private/host.trace').mkdir(parents=True)
            (root/'scheduler-status.jsonl').write_text('{"event":"stopped","ready":true,"code":0}\n')
            match = root/'gpu-01-match.log'
            sampled = root/'gpu-01-threads.log'
            scheduler = root/'gpu-01-sched.log'
            match.write_text(json.dumps({'matched': hits}))
            rows = [dict(event='gpu', pid=h['pid'], at=h['js']) for h in hits]
            for h in hits[1:]:
                rows.append(dict(event='target-ended', pid=h['pid'], at=h['kill']))
                rows.append(dict(event='sample', pid=h['pid'], seq=1, at=110, startedAt=h['js']+.1,
                                 endedAt=h['kill']-.1, threads=[{'tid': 7, 'frames': [[1, 1, 'main']]}]))
            sampled.write_text('\n'.join(map(json.dumps, rows)))

            def xctrace(args, consume, *_):
                if '--toc' in args:
                    consume(b'<trace-toc><run number="1"><summary><start-date>1970-01-01T00:01:40Z</start-date>'
                            b'</summary><data><table schema="thread-state"/></data></run></trace-toc>')
                elif '--xpath' in args:
                    columns = ''.join(f'<col><engineering-type>{col}</engineering-type></col>'
                                      for col in ('start-time', 'duration', 'pid', 'tid', 'thread-state'))
                    records = ''.join(f'<row><start-time>{ns}</start-time><duration>500000000</duration>'
                                      f'<pid>{pid}</pid><tid>7</tid><thread-state>running</thread-state></row>'
                                      for pid, ns in [(41, 1000000000), (43, 5000000000)])
                    consume(f'<table><schema>{columns}</schema>{records}</table>'.encode())

            with patch.dict(export.__globals__, require_xcode=lambda: None, run_stream=xctrace):
                status = export(root, sampled, scheduler, match)
            summary = json.loads(scheduler.read_text().splitlines()[-1])
            self.assertEqual((status, summary.get('coveredMatch')), (0, hits[2]))
            with contextlib.redirect_stdout(io.StringIO()) as output:
                runpy.run_path(str(scripts/'ios-gpu-window.py'))['show'](root)
            self.assertEqual([line.split()[2] for line in output.getvalue().splitlines()
                              if line.startswith('gpu-01 app=')], ['gpu=43'])


if __name__ == '__main__':
    unittest.main()
