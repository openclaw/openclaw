"""Run with python3 test/scripts/test_ios_gpu_trace.py. xctrace supplies the XML boundary."""
import contextlib
import io
import json
import runpy
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch


class GPUTraceExportTest(unittest.TestCase):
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
