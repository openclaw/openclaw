import ast
import importlib.util
from pathlib import Path
import unittest

ROOT = Path(__file__).resolve().parent
source = ast.parse((ROOT / 'host.py').read_text())
functions = [node for node in source.body if isinstance(node, ast.FunctionDef)
             and node.name in ('classify_command', 'remember_command')]
namespace = {}
exec(compile(ast.Module(body=functions, type_ignores=[]), 'observer-functions', 'exec'), namespace)
classify = namespace['classify_command']
remember = namespace['remember_command']
spec = importlib.util.spec_from_file_location('kernel_evidence', ROOT / 'kernel-evidence.py')
kernel = importlib.util.module_from_spec(spec)
spec.loader.exec_module(kernel)
ENTRY = b'/opt/consumer/lib/node_modules/openclaw/openclaw.mjs'
def cmd(*args):
    return b'\0'.join(args) + b'\0'


class ObserverTest(unittest.TestCase):
    def test_exact_linux_plugin_child(self):
        self.assertEqual(classify(cmd(b'node', ENTRY, b'update', b'plugins', b'--json')), (21, 0))

    def test_other_commands_and_embedded_text_do_not_match(self):
        for args in [(b'node', ENTRY, b'update', b'plugins-on-boot'),
                     (b'node', ENTRY, b'update', b'check-release'),
                     (b'node', b'other.mjs', ENTRY, b'update', b'plugins'),
                     (b'node', ENTRY, b'update plugins')]:
            self.assertEqual(classify(cmd(*args)), (0, 0))

    def test_empty_truncated_or_unterminated_argv_is_unknown(self):
        for raw in (b'', b'node', b'a' * 16383 + b'\0'):
            self.assertEqual(classify(raw), (None, None))

    def test_sqlite_session_requires_adjacent_exact_tokens(self):
        flag = b'--openclaw-sqlite-readonly-child'
        self.assertEqual(classify(cmd(b'node', b'worker.js', flag, b'session')), (0, 1))
        for args in [(flag, b'sync'), (flag, b'x', b'session'), (flag + b'=session',)]:
            self.assertEqual(classify(cmd(b'node', *args)), (0, 0))

    def test_first_positive_observation_is_immutable_and_pid_reuse_is_separate(self):
        observed = {}
        argv = cmd(b'node', ENTRY, b'update', b'plugins')
        remember(observed, [100, 10, 20], b'', 1)
        self.assertEqual(observed, {})
        remember(observed, [100, 10, 20], argv, 2)
        remember(observed, [100, 10, 20], argv, 3)
        remember(observed, [100, 11, 30], argv, 4)
        self.assertEqual(list(observed.values()), [[100, 10, 20, 2, 21, 0],
                                                  [100, 11, 30, 4, 21, 0]])

    def test_kernel_scope_separates_trigger_and_victim_without_prefix_alias(self):
        owned = '/owned/task'
        self.assertEqual(kernel.classify_cgroup(owned + '/service/nested', owned), 'service')
        self.assertEqual(kernel.classify_cgroup(owned + '-other/service', owned), 'outside')
        self.assertEqual(kernel.classify_cgroup(None, owned), 'missing')
        rows = [
            {'_BOOT_ID': 'abc', '__MONOTONIC_TIMESTAMP': '1500000',
             'MESSAGE': 'oom-kill:constraint=CONSTRAINT_MEMCG,oom_memcg=/owned/task,task_memcg=/owned/task/service,task=node,pid=100'},
            {'_BOOT_ID': 'abc', '__MONOTONIC_TIMESTAMP': '1500100',
             'MESSAGE': 'Memory cgroup out of memory: Killed process 100 (node) anon-rss:12kB, file-rss:3kB, shmem-rss:4kB'},
        ]
        result = kernel.collect_rows(rows, {'bootId': 'abc', 'cgroup': owned}, {'frames': []})
        victim = result['kernelRecordedVictimRss'][0]
        self.assertEqual((victim['triggerCgroupClass'], victim['victimCgroupClass']), ('outer', 'service'))
        self.assertEqual(victim['anonRssKiB'], 12)
        self.assertIsNone(victim['lastObservedIdentity'])

    def test_foreign_boot_and_foreign_cgroup_are_not_attributed(self):
        row = {'_BOOT_ID': 'abc', '__MONOTONIC_TIMESTAMP': '1000',
               'MESSAGE': 'oom-kill:constraint=CONSTRAINT_MEMCG,oom_memcg=/other,task_memcg=/other,task=node,pid=100'}
        self.assertEqual(kernel.collect_rows([row], {'bootId': 'abc', 'cgroup': '/owned'}, {'frames': []})['matchedOomVictims'], [])
        with self.assertRaises(AssertionError):
            kernel.collect_rows([row], {'bootId': 'def', 'cgroup': '/owned'}, {'frames': []})

    def test_kernel_pid_needs_sampled_host_pid_and_time(self):
        receipt = {'frames': [{'monoMs': 1000, 'pidIdentities': [[100, 10, 20]],
                               'leaders': [[10, 20, 1, 2]], 'listenerPid': 11}],
                   'firstCommandObservations': [[100, 10, 20, 1000, 21, 0]]}
        self.assertIsNone(kernel.last_identity(receipt, 10, 1500000))
        self.assertIsNone(kernel.last_identity(receipt, 100, 999999))
        self.assertIsNone(kernel.last_identity(receipt, 100, 2000001))
        observed = kernel.last_identity(receipt, 100, 1500000)
        self.assertEqual(observed['startTick'], 20)
        self.assertFalse(observed['wasObservedListener'])
        self.assertIn('kernel did not emit startTick', observed['relation'])


if __name__ == '__main__':
    unittest.main()
