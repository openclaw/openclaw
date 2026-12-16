import copy
import json
import os
from pathlib import Path
import sys
import signal
import subprocess
import selectors
import tempfile
import unittest
from unittest.mock import patch

import prechat_report as report
from worker_script_map import SCRIPT_MAP, classify_script
from evaluate_test import complete_receipt


def node(tid=0, children=None):
    return {'header': {'processId': 42, 'nodejsVersion': 'v24.22.1', 'reportVersion': 5,
                       'threadId': tid, 'event': 'SIGWINCH' if not tid else 'Worker thread subreport [state-read]',
                       'trigger': 'Signal', 'commandLine': ['never-export'], 'host': 'never-export'},
            'javascriptHeap': {k: 100 + tid for k in report.HEAP_KEYS}, 'workers': children or [],
            'nativeStack': ['never-export'], 'sharedObjects': ['never-export']}


def groups():
    return {g: {e: {'oom': 0, 'oom_kill': 0} for e in ('events', 'eventsLocal')}
            for g in ('outer', 'service')}


class ReportTests(unittest.TestCase):
    def test_frozen_truncated_script_name_and_collision(self):
        scripts = {row['id']: row['path'] for row in SCRIPT_MAP['scripts']}
        role, script, match = classify_script('Worker thread subreport [shared-worker-h]')
        self.assertEqual(match, 1)
        self.assertEqual(scripts[script], 'dist/infra/shared-worker-host.worker.js')
        self.assertGreater(role, 43)
        role, script, match = classify_script('Worker thread subreport [native-worker]')
        self.assertEqual((role, script, match), (36, 0, 2))
        self.assertEqual(classify_script('Worker thread subreport [nonpublic-value]'), (0, 0, 0))
        self.assertEqual(classify_script([]), (0, 0, 0))
        self.assertEqual(classify_script('Worker thread subreport [memory-files]'), (0, 0, 0))
        self.assertEqual(classify_script('Worker thread subreport [shared-worker-h]', installed_scripts=set()),
                         (131, 0, 0))
        # A colliding name never becomes unique just because one candidate is absent.
        self.assertEqual(classify_script('Worker thread subreport [native-worker]', installed_scripts={131}),
                         (36, 0, 2))

    def test_script_mapping_only_enriches_included_rows(self):
        child = node(1)
        child['header']['event'] = 'Worker thread subreport [shared-worker-h]'
        root = node(children=[child])
        value = report.sanitize_report(root, 42, allow_worker_omissions=True)
        self.assertEqual(value['rows'][1][-1], 1)
        self.assertEqual(value['scriptMatchCounts'], [0, 2, 0])
        child['environmentVariables'] = {'nonpublic-value': 'never-export'}
        value = report.sanitize_report(root, 42, allow_worker_omissions=True)
        self.assertEqual(len(value['rows']), 1)
        self.assertEqual(value['scriptMatchCounts'], [0, 1, 0])
        self.assertNotIn('shared-worker-h', json.dumps(value))
        self.assertNotIn('nonpublic-value', json.dumps(value))

    def test_term_enters_finally_in_owned_child(self):
        with tempfile.TemporaryDirectory(dir=SCRATCH) as root:
            marker = Path(root) / 'finally'
            program = ("import signal,time,pathlib,sys; from prechat_report import terminate_into_cleanup;"
                       "signal.signal(signal.SIGTERM,terminate_into_cleanup)\n"
                       "try:\n print('ready',flush=True); time.sleep(10)\n"
                       "finally:\n pathlib.Path(sys.argv[1]).write_text('cleaned')\n")
            child = subprocess.Popen([sys.executable, '-B', '-c', program, str(marker.resolve())],
                                     cwd=Path(__file__).parent, stdout=subprocess.PIPE,
                                     stderr=subprocess.DEVNULL)
            try:
                with selectors.DefaultSelector() as selector:
                    selector.register(child.stdout, selectors.EVENT_READ)
                    self.assertTrue(selector.select(3))
                    self.assertEqual(child.stdout.readline(), b'ready\n')
                child.send_signal(signal.SIGTERM)
                self.assertNotEqual(child.wait(timeout=3), 0)
                self.assertEqual(marker.read_text(), 'cleaned')
            finally:
                if child.poll() is None:
                    child.kill()
                    child.wait(timeout=3)
                child.stdout.close()

    def test_recursive_physical_sum_and_private_fields_absent(self):
        value = report.sanitize_report(node(children=[node(1, [node(2)])]), 42)
        self.assertEqual(value['observedCommittedBytes'], 303)
        self.assertEqual(value['coverage'], 'full')
        self.assertEqual([r[:2] for r in value['rows']], [[0, -1], [1, 0], [2, 1]])
        self.assertNotIn('never-export', json.dumps(value))
        self.assertTrue(all(type(v) is int for row in value['rows'] for v in row))

    def test_unknown_name_is_zero(self):
        child = node(1)
        child['header']['event'] = 'Worker thread subreport [private-input]'
        value = report.sanitize_report(node(children=[child]), 42)
        self.assertEqual(value['unknownRoles'], 1)
        self.assertNotIn('private-input', json.dumps(value))

    def test_recursive_exclusions_required(self):
        for placement in ('environmentVariables', 'networkInterfaces'):
            child = node(2)
            (child if placement == 'environmentVariables' else child['header'])[placement] = {}
            with self.assertRaises(ValueError):
                report.sanitize_report(node(children=[node(1, [child])]), 42)

    def test_numbers_and_identity(self):
        for bad in (-1, True, float('nan'), 2**53, '1'):
            value = node()
            value['javascriptHeap']['totalCommittedMemory'] = bad
            with self.assertRaises(ValueError):
                report.sanitize_report(value, 42)
        for key, value in [('processId', 7), ('threadId', 1), ('nodejsVersion', 'v24.0.0'),
                           ('reportVersion', 4), ('event', 'SIGUSR2'), ('trigger', 'API')]:
            raw = node()
            raw['header'][key] = value
            with self.assertRaises(ValueError):
                report.sanitize_report(raw, 42)

    def test_recursion_and_duplicate_bound(self):
        for value in [node(children=[node(1), node(1)]), node(children=[node(i) for i in range(1, 130)])]:
            with self.assertRaises(ValueError):
                report.sanitize_report(value, 42)
        value = node(17)
        for i in reversed(range(17)):
            value = node(i, [value])
        with self.assertRaises(ValueError):
            report.sanitize_report(value, 42)

    def test_private_file_and_cleanup(self):
        with tempfile.TemporaryDirectory(dir=SCRATCH) as root:
            path = Path(root) / 'gateway.json'
            path.write_text('{}')
            path.chmod(0o600)
            self.assertEqual(report.private_json(path, 1024, os.getuid()), {})
            with self.assertRaises(ValueError):
                report.private_json(path, 1, os.getuid())
            path.chmod(0o644)
            with self.assertRaises(ValueError):
                report.private_json(path, 1024, os.getuid())
            capture = report.Capture(Path(root), Path('/unused'), [10, 42, 5], [11, 43, 6], 0)
            self.assertTrue(capture.finish('TimeoutError')['rawRemoved'])
            self.assertFalse(path.exists())
            path.symlink_to('/unreadable-target')
            with self.assertRaises(OSError):
                report.private_json(path, 1024, os.getuid())

    def capture(self):
        c = report.Capture(Path('/unused'), Path('/unused'), [10, 42, 5], [11, 43, 6], 0,
                           network_none=True)
        c.bound = lambda: None
        return c

    def test_one_signal_only_after_bound_checkpoint(self):
        c = self.capture()
        checkpoint = {'schema': 1, 'controller': [43, 6], 'gateway': [42, 5], 'monoUs': 1}
        with patch.object(report, 'identity', return_value=[11, 43, 6]), \
                patch.object(report.os, 'pidfd_open', create=True, return_value=99), \
                patch.object(report.signal, 'pidfd_send_signal', create=True) as send, \
                patch.object(report, 'pss', return_value={}):
            c.begin(checkpoint, groups())
            send.assert_called_once_with(99, report.signal.SIGWINCH)
            with self.assertRaises(ValueError):
                c.begin(checkpoint, groups())
            send.assert_called_once()

    def test_bad_checkpoint_or_oom_never_signals(self):
        base = {'schema': 1, 'controller': [43, 6], 'gateway': [42, 5], 'monoUs': 1}
        cases = [(dict(base, gateway=[42, 9]), groups()), (base, groups())]
        cases[1][1]['service']['events']['oom'] = 1
        with patch.object(report, 'identity', return_value=[11, 43, 6]), \
                patch.object(report.os, 'pidfd_open', create=True) as opened:
            for checkpoint, memory in cases:
                with self.assertRaises(ValueError):
                    self.capture().begin(checkpoint, memory)
            opened.assert_not_called()

    def test_preexisting_report_or_dangling_symlink_never_signals(self):
        checkpoint = {'schema': 1, 'controller': [43, 6], 'gateway': [42, 5], 'monoUs': 1}
        with tempfile.TemporaryDirectory(dir=SCRATCH) as root:
            path = Path(root) / 'gateway.json'
            for symlink in (False, True):
                if symlink:
                    path.symlink_to('missing-target')
                else:
                    path.write_text('{}')
                c = self.capture()
                c.private = Path(root)
                with patch.object(report, 'identity', return_value=[11, 43, 6]), \
                        patch.object(report.os, 'pidfd_open', create=True, return_value=99), \
                        patch.object(report.signal, 'pidfd_send_signal', create=True) as send, \
                        patch.object(report, 'pss', return_value={}):
                    with self.assertRaisesRegex(ValueError, 'STALE_PATH'):
                        c.begin(checkpoint, groups())
                    send.assert_not_called()
                path.unlink()

    def test_failure_receipt_uses_only_fixed_enums(self):
        for error, reason in [
                (report.CaptureError(report.Reason.ENVIRONMENT), report.Reason.ENVIRONMENT),
                (TimeoutError('never-export'), report.Reason.TIMEOUT),
                (OSError('never-export'), report.Reason.OS_ERROR),
                (ValueError('never-export'), report.Reason.UNKNOWN)]:
            c = self.capture()
            c.stage = report.Stage.SANITIZE
            c.record_failure(error)
            self.assertEqual(c.result['failure'], {'stage': 9, 'reason': int(reason)})
            self.assertNotIn('never-export', json.dumps(c.result))

    def test_precise_recursive_privacy_and_shape_reasons(self):
        for field, reason in [('environmentVariables', report.Reason.ENVIRONMENT),
                              ('networkInterfaces', report.Reason.NETWORK)]:
            child = node(1)
            target = child if field == 'environmentVariables' else child['header']
            target[field] = {'never-export': 'never-export'}
            with self.assertRaises(report.CaptureError) as caught:
                report.sanitize_report(node(children=[child]), 42)
            self.assertEqual(caught.exception.reason, reason)
            self.assertNotIn('never-export', str(caught.exception))
        for value in [{}, {'header': []}, node(children=[None])]:
            with self.assertRaises(report.CaptureError) as caught:
                report.sanitize_report(value, 42)
            self.assertEqual(caught.exception.reason, report.Reason.SHAPE)

    def test_precise_file_reasons_and_no_raw_echo(self):
        with tempfile.TemporaryDirectory(dir=SCRATCH) as root:
            path = Path(root) / 'gateway.json'
            path.write_text('{"never-export": 1}')
            path.chmod(0o644)
            with self.assertRaises(report.CaptureError) as caught:
                report.private_json(path, 1024, os.getuid())
            self.assertEqual(caught.exception.reason, report.Reason.FILE_MODE)
            path.chmod(0o600)
            with self.assertRaises(report.CaptureError) as caught:
                report.private_json(path, 1, os.getuid())
            self.assertEqual(caught.exception.reason, report.Reason.FILE_SIZE)
            with self.assertRaises(report.CaptureError) as caught:
                report.private_json(path, 1024, os.getuid() + 1)
            self.assertEqual(caught.exception.reason, report.Reason.FILE_OWNER)

    def test_poll_failure_is_bound_to_current_stage(self):
        c = self.capture()
        c.result['status'] = 'waiting'
        c.started = report.time.monotonic()
        main = node()
        main['environmentVariables'] = {'never-export': 'never-export'}
        with patch.object(report, 'private_json', return_value=main):
            try:
                c.poll(groups())
            except report.CaptureError as error:
                c.record_failure(error)
            else:
                self.fail('privacy mismatch passed')
        self.assertEqual(c.result['failure'], {'stage': 9, 'reason': 6})
        self.assertNotIn('report', c.result)
        self.assertNotIn('never-export', json.dumps(c.result))

    def test_partial_omits_private_worker_but_keeps_clean_descendants_and_siblings(self):
        child = node(1, [node(2)])
        child['environmentVariables'] = {'never-export': 'never-export'}
        child['header']['networkInterfaces'] = [{'never-export': 'never-export'}]
        value = report.sanitize_report(node(children=[child, node(3)]), 42,
                                       allow_worker_omissions=True)
        self.assertEqual([row[0] for row in value['rows']], [0, 2, 3])
        self.assertEqual(value['rows'][1][1], 1)
        self.assertEqual(value['observedCommittedBytes'], 305)
        self.assertEqual(value['coverage'], 'partial')
        self.assertEqual(value['omittedIsolates'], 1)
        self.assertEqual(value['reportedIsolateCount'], 4)
        self.assertEqual(value['omissionReasons'], [[6, 1], [7, 1]])
        self.assertNotIn('never-export', json.dumps(value))
        for field in ('environmentVariables', 'networkInterfaces'):
            self.assertNotIn(field, json.dumps(value))

    def test_partial_still_rejects_main_and_invalid_omitted_worker(self):
        for field in ('environmentVariables', 'networkInterfaces'):
            main = node()
            target = main if field == 'environmentVariables' else main['header']
            target[field] = {}
            with self.assertRaises(report.CaptureError):
                report.sanitize_report(main, 42, allow_worker_omissions=True)
        child = node(1)
        child['environmentVariables'] = {}
        for key, bad in [('processId', 99), ('nodejsVersion', 'v24.0.0'), ('threadId', 0)]:
            broken = copy.deepcopy(child)
            broken['header'][key] = bad
            with self.assertRaises(report.CaptureError):
                report.sanitize_report(node(children=[broken]), 42, allow_worker_omissions=True)
        child['javascriptHeap']['totalCommittedMemory'] = -1
        with self.assertRaises(report.CaptureError):
            report.sanitize_report(node(children=[child]), 42, allow_worker_omissions=True)

    def test_omitted_workers_still_count_towards_bound(self):
        children = [node(i) for i in range(1, 130)]
        for child in children:
            child['environmentVariables'] = {}
        with self.assertRaises(report.CaptureError) as caught:
            report.sanitize_report(node(children=children), 42, allow_worker_omissions=True)
        self.assertEqual(caught.exception.reason, report.Reason.SHAPE)

    def test_capture_requires_inspected_network_isolation_before_signal(self):
        c = self.capture()
        c.network_none = False
        with patch.object(report.os, 'pidfd_open', create=True) as opened:
            with self.assertRaises(report.CaptureError) as caught:
                c.begin({}, groups())
            self.assertEqual(caught.exception.reason, report.Reason.NETWORK_ISOLATION)
            opened.assert_not_called()

    def test_missing_oom_counter_is_not_zero(self):
        values = groups()
        del values['service']['eventsLocal']['oom']
        self.assertFalse(report.zero_oom(values))

    def test_missing_partial_timeout_and_oom(self):
        c = self.capture()
        c.result['status'] = 'waiting'
        c.started = report.time.monotonic()
        for error in [FileNotFoundError(), json.JSONDecodeError('partial', '', 0)]:
            with patch.object(report, 'private_json', side_effect=error):
                self.assertFalse(c.poll(groups()))
        c.started -= 11
        with self.assertRaises(TimeoutError):
            c.poll(groups())
        values = groups()
        values['service']['eventsLocal']['oom_kill'] = 1
        with self.assertRaises(ValueError):
            c.poll(values)

    def test_signal_target_requires_identity_cgroup_and_listener(self):
        c = report.Capture(Path('/unused'), Path('/sys/fs/cgroup/test/service'), [10, 42, 5], [11, 43, 6], 0)
        with patch.object(report, 'identity', return_value=[10, 42, 999]):
            with self.assertRaises(ValueError):
                c.bound()

        with patch.object(report, 'identity', return_value=[10, 42, 5]), \
                patch.object(report.os, 'sched_getaffinity', create=True, return_value={0}), \
                patch.object(Path, 'read_text', return_value='0::/other'):
            with self.assertRaises(ValueError):
                c.bound()
        with patch.object(report, 'identity', return_value=[10, 42, 5]), \
                patch.object(report.os, 'sched_getaffinity', create=True, return_value={0}), \
                patch.object(Path, 'read_text', return_value='0::/test/service'), \
                patch.object(report, 'listener_owners', return_value={10, 12}):
            with self.assertRaises(ValueError):
                c.bound()

    def test_diagnostic_evaluation_retains_geometry_and_failure_gates(self):
        value = complete_receipt()
        value['controllerResult'].update(prechatReportComplete=True, ack=False)
        value['prechatReport'] = {'status': 'complete', 'pidfdBound': True, 'rawRemoved': True}
        result = report.evaluate_prechat(value)
        self.assertTrue(result['diagnosticPass'])
        self.assertFalse(result['syntheticPass'])
        self.assertFalse(result['issueAcceptance'])
        for field, replacement in [('status', 'failed'), ('pidfdBound', False), ('rawRemoved', False)]:
            broken = copy.deepcopy(value)
            broken['prechatReport'][field] = replacement
            self.assertFalse(report.evaluate_prechat(broken)['diagnosticPass'])
        broken = copy.deepcopy(value)
        broken['admission']['service']['memoryMax'] += 1
        self.assertFalse(report.evaluate_prechat(broken)['diagnosticPass'])
        broken = copy.deepcopy(value)
        broken['final']['service']['events']['oom_kill'] = 1
        self.assertFalse(report.evaluate_prechat(broken)['diagnosticPass'])



if __name__ == '__main__':
    SCRATCH = sys.argv.pop(1)
    unittest.main()
