import copy
import unittest

from evaluate import evaluate


def complete_receipt():
    def group(limit):
        return {'peak': limit, 'swapCurrent': 0, 'events': {'oom': 0, 'oom_kill': 0},
                'eventsLocal': {'oom': 0, 'oom_kill': 0}, 'cpuStat': {'usage_usec': 10}}

    groups = {'outer': group(900 * 1048576), 'service': group(700 * 1048576),
              'controller': group(100 * 1048576)}
    frames = [dict(copy.deepcopy(groups), monoMs=t, stage='wait' if t < 1000 else 'soak',
                   listenerPid=21, pidIdentities=[[101, 21, 1000]])
              for t in [500, *range(1000, 61001, 250)]]
    admission = {name: {'memoryMax': limit, 'swapMax': 0, 'cpuMax': '100000 100000'}
                 for name, limit in [('outer', 1073741824), ('service', 805306368)]}
    admission.update(kernel={'samplerAffinity': [0], 'serviceCpuset': '0', 'serviceOomGroup': 0},
                     observerPreloads=0, compiledPhaseProbes=False)
    return {'controllerResult': {'defaultMockFunctionalPass': True, 'stage': 'complete',
                                 'timeline': [['soak', 1000000], ['complete', 61000000]],
                                 'soakReady': 12, 'exactModelIngress': True},
            'admission': admission, 'frames': frames, 'final': copy.deepcopy(groups),
            'hostFailure': None, 'dockerExit': 0, 'dockerOOMKilled': False,
            'overlay': [], 'boundaryManifest': {'instrumentedProductFiles': 0},
            'maintenanceBarrier': {'status': 'released', 'absenceMonoMs': [0, 250], 'startedMonoMs': 0, 'releasedMonoMs': 250, 'gateway': [101, 21, 1000], 'childObservation': [102, 22, 1100, 101, 21, 1000, 0], 'releaseEvents': copy.deepcopy(groups)},
            'chatSubmission': {'status': 'verified', 'chatAttempted': True, 'chatAccepted': True, 'attemptedMonoUs': 300000}}


class EvaluationTest(unittest.TestCase):
    def test_barrier_and_chat_acceptance_are_separate_gates(self):
        receipt = complete_receipt()
        receipt['chatSubmission']['chatAccepted'] = False
        self.assertFalse(evaluate(receipt)['gates']['chatAccepted'])
        receipt = complete_receipt()
        receipt['chatSubmission']['attemptedMonoUs'] = 100
        self.assertFalse(evaluate(receipt)['gates']['chatAfterBarrier'])
        receipt = complete_receipt()
        receipt['maintenanceBarrier']['status'] = 'waiting'
        self.assertFalse(evaluate(receipt)['gates']['maintenanceBarrier'])

    def test_complete_synthetic_result_is_not_issue_acceptance(self):
        result = evaluate(complete_receipt())
        self.assertTrue(result['syntheticPass'])
        self.assertFalse(result['issueAcceptance'])

    def test_reused_namespace_pid_does_not_hide_restarted_gateway(self):
        receipt = complete_receipt()
        receipt['frames'][1]['pidIdentities'] = [[102, 21, 2000]]
        self.assertFalse(evaluate(receipt)['gates']['sameGateway'])

    def test_missing_listener_sample_refuses_continuity(self):
        receipt = complete_receipt()
        receipt['frames'][1]['listenerPid'] = None
        self.assertFalse(evaluate(receipt)['syntheticPass'])

    def test_final_oom_cannot_hide_between_rss_samples(self):
        receipt = complete_receipt()
        receipt['final']['service']['events']['oom_kill'] = 1
        self.assertFalse(evaluate(receipt)['gates']['serviceOom'])

    def test_one_soak_frame_is_not_coverage(self):
        receipt = complete_receipt()
        receipt['frames'] = receipt['frames'][:2]
        self.assertFalse(evaluate(receipt)['gates']['soakCoverage'])

    def test_soak_gateway_must_match_ready_or_chat(self):
        receipt = complete_receipt()
        receipt['frames'][0]['pidIdentities'] = [[200, 21, 2000]]
        self.assertFalse(evaluate(receipt)['gates']['sameGateway'])

    def test_absent_oom_counter_is_unknown(self):
        receipt = complete_receipt()
        del receipt['final']['outer']['eventsLocal']['oom']
        self.assertFalse(evaluate(receipt)['gates']['outerOom'])

    def test_kernel_peak_and_swap_are_independent_failures(self):
        receipt = complete_receipt()
        receipt['final']['outer']['peak'] = 928 * 1048576 + 1
        receipt['frames'][1]['service']['swapCurrent'] = 4096
        result = evaluate(receipt)
        self.assertFalse(result['gates']['outerPeak'])
        self.assertFalse(result['gates']['serviceSwap'])

    def test_incomplete_soak_and_missing_final_snapshot_fail(self):
        receipt = complete_receipt()
        receipt['controllerResult']['timeline'][1][1] -= 1
        receipt['final'] = None
        result = evaluate(receipt)
        self.assertFalse(result['gates']['soakDuration'])
        self.assertFalse(result['gates']['final'])


if __name__ == '__main__':
    unittest.main()
