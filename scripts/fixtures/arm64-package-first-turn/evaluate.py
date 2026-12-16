from maintenance_barrier import valid_release


def evaluate(receipt):
    controller = receipt.get('controllerResult') or {}
    admission = receipt.get('admission') or {}
    frames = receipt.get('frames') or []
    final = receipt.get('final') or {}
    gates = {}
    barrier = receipt.get('maintenanceBarrier') or {}
    submission = receipt.get('chatSubmission') or {}
    gates['maintenanceBarrier'] = valid_release(barrier)
    gates['chatAfterBarrier'] = gates['maintenanceBarrier'] and type(submission.get('attemptedMonoUs')) is int and submission['attemptedMonoUs'] >= barrier['releasedMonoMs'] * 1000
    gates['chatAttempted'] = submission.get('status') == 'verified' and submission.get('chatAttempted') is True
    gates['chatAccepted'] = submission.get('status') == 'verified' and submission.get('chatAccepted') is True
    gates['functional'] = controller.get('defaultMockFunctionalPass') is True
    gates['complete'] = controller.get('stage') == 'complete'
    gates['host'] = receipt.get('hostFailure') is None
    gates['container'] = receipt.get('dockerExit') == 0 and receipt.get('dockerOOMKilled') is False
    gates['samples'] = bool(frames)
    gates['final'] = all(isinstance(final.get(name), dict) for name in ('outer', 'service', 'controller'))
    for name, limit in [('outer', 1073741824), ('service', 805306368)]:
        group = admission.get(name, {})
        gates[name + 'Geometry'] = group.get('memoryMax') == limit and group.get('swapMax') == 0 and group.get('cpuMax') == '100000 100000'
        samples = [frame[name] for frame in frames] + ([final[name]] if name in final else [])
        gates[name + 'Swap'] = bool(samples) and all(row.get('swapCurrent') == 0 for row in samples)
        gates[name + 'Oom'] = bool(samples) and all(
            all(type(row.get(event, {}).get(key)) is int and row[event][key] == 0 for key in ('oom', 'oom_kill'))
            and ('oom_group_kill' not in row.get(event, {}) or
                 type(row[event]['oom_group_kill']) is int and row[event]['oom_group_kill'] == 0)
            for row in samples for event in ('events', 'eventsLocal'))
    outer_peak = max([frame['outer']['peak'] for frame in frames] + [final.get('outer', {}).get('peak', 0)])
    gates['outerPeak'] = outer_peak <= 928 * 1048576
    kernel = admission.get('kernel', {})
    affinity = kernel.get('samplerAffinity', [])
    gates['singleCpu'] = len(affinity) == 1 and kernel.get('serviceCpuset') == str(affinity[0])
    gates['oomGroup'] = kernel.get('serviceOomGroup') == 0
    gates['unmodifiedProduct'] = admission.get('observerPreloads') == 0 and admission.get('compiledPhaseProbes') is False and receipt.get('overlay') == [] and receipt.get('boundaryManifest', {}).get('instrumentedProductFiles') == 0
    timeline = dict(controller.get('timeline', []))
    start, end = timeline.get('soak'), timeline.get('complete')
    gates['soakDuration'] = start is not None and end is not None and end - start >= 60000000 and controller.get('soakReady') == 12
    soak = [frame for frame in frames if start is not None and end is not None and start <= frame['monoMs'] * 1000 <= end]
    identities = []
    for frame in soak:
        matches = [row for row in frame.get('pidIdentities', []) if row[1] == frame.get('listenerPid')]
        if len(matches) == 1:
            identities.append(tuple(matches[0]))
    references = []
    for frame in frames:
        if start is not None and frame['monoMs'] * 1000 < start and frame.get('stage') in ('ready', 'connect', 'chat', 'wait'):
            matches = [row for row in frame.get('pidIdentities', []) if row[1] == frame.get('listenerPid')]
            if len(matches) == 1:
                references.append(tuple(matches[0]))
    gates['sameGateway'] = bool(soak) and bool(references) and len(identities) == len(soak) and len(set(identities + references)) == 1
    sample_times = [frame['monoMs'] * 1000 for frame in soak]
    gates['soakCoverage'] = len(sample_times) >= 2 and sample_times[0] - start <= 1000000 and end - sample_times[-1] <= 1000000 and all(0 < later - earlier <= 1500000 for earlier, later in zip(sample_times, sample_times[1:]))
    gates['responsesRoute'] = controller.get('exactModelIngress') is True
    cpu_deltas = {}
    if frames and gates['final']:
        for name in ('outer', 'service', 'controller'):
            before = frames[0][name].get('cpuStat', {})
            after = final[name].get('cpuStat', {})
            cpu_deltas[name] = {key: after[key] - value for key, value in before.items() if key in after}
    return {'syntheticPass': all(gates.values()), 'issueAcceptance': False, 'gates': gates,
            'outerPeakBytes': outer_peak, 'soakSamples': len(soak), 'cpuStatDeltas': cpu_deltas,
            'lastStage': (receipt.get('harnessStop') or {}).get('observedStage', controller.get('failedStage', controller.get('stage')))}
