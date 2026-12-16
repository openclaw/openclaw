import copy
import json
import unittest

from maintenance_barrier import (MaintenanceBarrier, chat_submission, process_presence,
                                 valid_release, zero_oom)


GATEWAY = [100, 1, 1000]
CHILD = [101, 2, 1100, *GATEWAY, 10]


def clear_events():
    return {group: {kind: {'oom': 0, 'oom_kill': 0, 'oom_group_kill': 0}
                    for kind in ('events', 'eventsLocal')} for group in ('outer', 'service')}


class BarrierTest(unittest.TestCase):
    def advance(self, barrier, time, presence='absent', **values):
        args = dict(active=True, listener=GATEWAY, candidates=[CHILD],
                    probe=lambda identity: presence, snapshot=clear_events())
        args.update(values)
        return barrier.advance(time, **args)

    def test_unclassified_child_never_releases_chat(self):
        barrier = MaintenanceBarrier(GATEWAY)
        for time in (0, 250, 1000, 299000):
            self.assertEqual(self.advance(barrier, time, candidates=[]), 'waiting')
        self.assertIsNone(barrier.child)

    def test_departure_requires_two_fresh_samples_after_connect(self):
        barrier = MaintenanceBarrier(GATEWAY)
        self.assertEqual(self.advance(barrier, 0, active=False), 'waiting')
        self.assertEqual(barrier.absence, [])
        self.assertEqual(self.advance(barrier, 100), 'waiting')
        self.assertEqual(self.advance(barrier, 100), 'waiting')
        self.assertEqual(self.advance(barrier, 299), 'waiting')
        self.assertEqual(self.advance(barrier, 350), 'qualified')
        self.assertEqual(barrier.absence, [100, 350])
        barrier.mark_released(351, clear_events())
        self.assertTrue(valid_release(barrier.summary()))
        self.assertFalse(barrier.summary()['pluginConvergenceProved'])

    def test_present_sample_resets_departure_confirmation(self):
        barrier = MaintenanceBarrier(GATEWAY)
        self.advance(barrier, 0)
        self.advance(barrier, 250, presence='present')
        self.assertEqual(barrier.absence, [])
        self.assertEqual(self.advance(barrier, 500), 'waiting')
        self.assertEqual(self.advance(barrier, 750), 'qualified')

    def test_reused_or_unreadable_identity_never_counts_as_departure(self):
        for presence in ('reused', 'unreadable'):
            barrier = MaintenanceBarrier(GATEWAY)
            self.advance(barrier, 0)
            self.assertEqual(self.advance(barrier, 250, presence=presence), 'blocked')
            self.assertEqual(barrier.reason, 'child-' + presence)

    def test_multiple_direct_children_are_ambiguous(self):
        barrier = MaintenanceBarrier(GATEWAY)
        other = [101, 3, 1200, *GATEWAY, 20]
        self.assertEqual(self.advance(barrier, 0, candidates=[CHILD, other]), 'blocked')
        self.assertEqual(barrier.reason, 'multiple-children')

    def test_parent_and_listener_birth_must_match(self):
        barrier = MaintenanceBarrier(GATEWAY)
        wrong_parent = [101, 2, 1100, 100, 1, 999, 10]
        self.assertEqual(self.advance(barrier, 0, candidates=[wrong_parent]), 'blocked')
        barrier = MaintenanceBarrier(GATEWAY)
        self.assertEqual(self.advance(barrier, 0, listener=[100, 1, 999]), 'blocked')

    def test_oom_and_missing_counters_block_release(self):
        for kind in ('events', 'eventsLocal'):
            snapshot = clear_events()
            snapshot['service'][kind]['oom_kill'] = 1
            self.assertEqual(self.advance(MaintenanceBarrier(GATEWAY), 0, snapshot=snapshot), 'blocked')
        snapshot = clear_events()
        del snapshot['outer']['events']['oom']
        self.assertFalse(zero_oom(snapshot))

    def test_release_receipt_cannot_hide_short_gap_or_late_oom(self):
        barrier = MaintenanceBarrier(GATEWAY)
        self.advance(barrier, 0)
        self.advance(barrier, 250)
        barrier.mark_released(251, clear_events())
        value = barrier.summary()
        value['absenceMonoMs'] = [0, 0]
        self.assertFalse(valid_release(value))
        value = copy.deepcopy(barrier.summary())
        value['releaseEvents']['outer']['events']['oom'] = 1
        self.assertFalse(valid_release(value))

    def test_process_probe_only_treats_missing_path_as_absent(self):
        def missing(_):
            raise FileNotFoundError()
        def denied(_):
            raise PermissionError()
        self.assertEqual(process_presence(CHILD[:3], missing), 'absent')
        self.assertEqual(process_presence(CHILD[:3], denied), 'unreadable')
        self.assertEqual(process_presence(CHILD[:3], lambda _: 'bad'), 'unreadable')
        fields = ['0'] * 20
        fields[19] = '1100'
        self.assertEqual(process_presence(CHILD[:3], lambda _: '101 (node) ' + ' '.join(fields)), 'present')
        fields[19] = '1200'
        self.assertEqual(process_presence(CHILD[:3], lambda _: '101 (node) ' + ' '.join(fields)), 'reused')


class ChatMarkerTest(unittest.TestCase):
    def marker(self, **changes):
        value = dict(schema=1, pid=1, startTick=1000, attemptedMonoUs=100, acceptedMonoUs=None)
        value.update(changes)
        return json.dumps(value).encode()

    def test_absence_and_attempt_are_distinct_from_server_acceptance(self):
        self.assertFalse(chat_submission(None, GATEWAY)['chatAttempted'])
        value = chat_submission(self.marker(), GATEWAY)
        self.assertTrue(value['chatAttempted'])
        self.assertFalse(value['chatAccepted'])
        self.assertTrue(chat_submission(self.marker(acceptedMonoUs=200), GATEWAY)['chatAccepted'])

    def test_wrong_writer_birth_invalid_time_and_extra_fields_refuse(self):
        for changes in (dict(pid=2), dict(startTick=999), dict(acceptedMonoUs=50),
                        dict(attemptedMonoUs=None), dict(extra=True)):
            with self.assertRaises(AssertionError):
                chat_submission(self.marker(**changes), GATEWAY)


if __name__ == '__main__':
    unittest.main()
