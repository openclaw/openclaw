import json


def zero_oom(snapshot):
    required = all(
        type(snapshot.get(group, {}).get(event, {}).get(key)) is int
        and snapshot[group][event][key] == 0
        for group in ('outer', 'service')
        for event in ('events', 'eventsLocal')
        for key in ('oom', 'oom_kill'))
    optional = all('oom_group_kill' not in snapshot.get(group, {}).get(event, {})
                   or snapshot[group][event]['oom_group_kill'] == 0
                   for group in ('outer', 'service') for event in ('events', 'eventsLocal'))
    return required and optional


def process_presence(identity, read_stat):
    try:
        raw = read_stat(identity[0])
    except FileNotFoundError:
        return 'absent'
    except OSError:
        return 'unreadable'
    try:
        birth = int(raw.rsplit(')', 1)[1].split()[19])
    except (ValueError, IndexError):
        return 'unreadable'
    return 'present' if birth == identity[2] else 'reused'


def chat_submission(raw, controller):
    if raw is None:
        return {'status': 'absent', 'chatAttempted': False, 'chatAccepted': False}
    assert len(raw) <= 2048
    value = json.loads(raw)
    assert set(value) == {'schema', 'pid', 'startTick', 'attemptedMonoUs', 'acceptedMonoUs'}
    assert all(type(value[key]) is int for key in ('schema', 'pid', 'startTick'))
    assert value['schema'] == 1
    assert [value['pid'], value['startTick']] == controller[1:]
    attempted, accepted = value['attemptedMonoUs'], value['acceptedMonoUs']
    assert type(attempted) is int and attempted > 0
    assert accepted is None or type(accepted) is int and accepted >= attempted
    return {'status': 'verified', 'controller': controller,
            'chatAttempted': True, 'chatAccepted': accepted is not None,
            'attemptedMonoUs': attempted, 'acceptedMonoUs': accepted}


def valid_release(value):
    try:
        child, gateway = value['childObservation'], value['gateway']
        absence = value['absenceMonoMs']
        return (value['status'] == 'released' and len(child) == 7 and len(gateway) == 3
                and child[3:6] == gateway and len(absence) == 2
                and absence[0] >= value['startedMonoMs'] and absence[1] - absence[0] >= 200
                and value['releasedMonoMs'] >= absence[1] and zero_oom(value['releaseEvents']))
    except (KeyError, TypeError, IndexError):
        return False


class MaintenanceBarrier:
    def __init__(self, gateway):
        self.gateway = list(gateway)
        self.child = None
        self.started = None
        self.absence = []
        self.released = None
        self.status = 'waiting'
        self.reason = None
        self.release_events = None

    def abort(self, reason):
        if self.status != 'released':
            self.status, self.reason = 'blocked', reason
        return self.status

    def advance(self, now, active, listener, candidates, probe, snapshot):
        if self.status != 'waiting':
            return self.status
        if not zero_oom(snapshot):
            return self.abort('oom-or-missing-counters')
        unique = {tuple(row[:3]): row for row in candidates}
        if len(unique) > 1:
            return self.abort('multiple-children')
        if unique:
            child = list(next(iter(unique.values())))
            if len(child) != 7 or child[3:6] != self.gateway:
                return self.abort('parent-identity')
            if self.child is not None and self.child != child:
                return self.abort('child-identity')
            self.child = child
        if not active:
            return self.status
        if self.started is None:
            self.started = now
        if listener != self.gateway:
            return self.abort('listener-identity')
        if self.child is None:
            return self.status
        presence = probe(self.child[:3])
        if presence == 'present':
            self.absence = []
        elif presence == 'absent':
            if not self.absence or now - self.absence[-1] >= 200:
                self.absence.append(now)
            if len(self.absence) == 2:
                self.status = 'qualified'
        else:
            return self.abort('child-' + presence)
        return self.status

    def mark_released(self, now, events):
        assert self.status == 'qualified' and zero_oom(events)
        self.status, self.released, self.release_events = 'released', now, events

    def summary(self):
        return {'schema': 1, 'status': self.status, 'reason': self.reason,
                'gateway': self.gateway, 'childObservation': self.child,
                'childColumns': ['hostPid', 'namespacePid', 'startTick',
                                 'parentHostPid', 'parentNamespacePid', 'parentStartTick', 'monoMs'],
                'startedMonoMs': self.started, 'absenceMonoMs': self.absence,
                'releasedMonoMs': self.released, 'releaseEvents': self.release_events,
                'pluginConvergenceProved': False}
