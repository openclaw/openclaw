#!/usr/bin/env python3
"""Print clipped scheduler intervals and overlapping stack samples for matched kills only."""
import json
import sys
from collections import defaultdict
from pathlib import Path


def rows(path):
    if path.is_file():
        with path.open() as f:
            for line in f:
                try: yield json.loads(line)
                except ValueError:
                    print(' Partial evidence: unreadable row in', path.name)
                    return


def show(folder):
    hits = 0
    for match in sorted(folder.glob('gpu-*-match.log')):
        prefix = match.name.removesuffix('-match.log')
        try: events = json.loads(match.read_text())['matched']
        except (ValueError, KeyError):
            print(prefix, 'has an unreadable match report')
            continue
        if not events: continue
        scheduler = list(rows(folder / (prefix+'-sched.log')))
        summary = next((r for r in reversed(scheduler) if r['event']=='summary'), {})
        if summary.get('coveredMatch'):
            events = [summary['coveredMatch']]
        for event in events:
            hits += 1
            pid = event['pid']; lo = round(event['js'] * 1e9); hi = round(event['kill'] * 1e9)
            print(f'{prefix} app={event["app"]} gpu={pid} JS→kill={(hi-lo)/1e9:.3f}s UTC epoch={event["js"]:.6f}..{event["kill"]:.6f}')
            intervals = defaultdict(list); omitted = 0; main = set()
            for r in rows(folder / (prefix+'-threads.log')):
                if r.get('pid') != pid or r['event'] != 'sample': continue
                start, end = r.get('startedAt'), r.get('endedAt')
                if start is None or end is None or max(start, event['js']) >= min(end, event['kill']): continue
                for t in r['threads']:
                    if t.get('main'): main.add(t['tid'])
                print(' stack chunk',r['seq'],'epoch',start,'..',end,'main TIDs',[t['tid'] for t in r['threads'] if t.get('main')],'gap',r.get('gap'))
            for r in scheduler:
                if r.get('pid')!=pid: continue
                if r['event']=='pid-summary': omitted+=r['omittedRows']
                if r['event']!='scheduler' or r.get('tid') is None or 'wallNs' not in r or 'durationNs' not in r: continue
                left=max(lo,r['wallNs']); right=min(hi,r['wallNs']+r['durationNs'])
                if right>left: intervals[r['tid']].append((left,right,r['state']))
            print(' export:',summary.get('status','missing'),summary.get('reason'),'omitted rows:',omitted)
            for tid, spans in sorted(intervals.items()):
                totals=defaultdict(int); overlap=False; last=lo
                for a,b,state in sorted(spans):
                    if a<last: overlap=True
                    last=max(last,b); totals[state]+=b-a
                print(' TID',tid,'main' if tid in main else '',{state:round(n/1e6,2) for state,n in totals.items()},'ms; window',round((hi-lo)/1e6,2),'ms; overlaps',overlap)
            if not intervals or not main or omitted or summary.get('status')!='ok':
                print(' Partial coverage: do not infer the missing state. Inspect the private System Trace in Instruments.')
    if not hits: print('No matched chat GPU kill in the available trials.')

if __name__=='__main__': show(Path(sys.argv[1]))
