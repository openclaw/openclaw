import os, signal, subprocess, sys, time
from pathlib import Path
log, done = map(Path, sys.argv[1:])
started = time.monotonic()
selected = None
selected_at = None
stopped = False
last_priority = None
seen = set()
armed = False

def rows():
    text = subprocess.check_output(['ps', '-axo', 'pid=,pri=,comm='], text=True)
    result = []
    for line in text.splitlines():
        fields = line.split(None, 2)
        if len(fields) == 3 and ('WebContent' in fields[2]) and ('Simulator' in fields[2] or 'CoreSimulator' in fields[2]):
            result.append((int(fields[0]), int(fields[1]), fields[2]))
    return result

try:
    while not done.exists() and time.monotonic() - started < 690:
        current = rows()
        content = log.read_text(errors='replace') if log.exists() else ''
        if not armed and 'DASHBOARD_COLD load' not in content:
            seen.update(pid for pid, _, _ in current)
        else:
            armed = True
        if armed and selected is None:
            fresh = [(pid, pri, cmd) for pid, pri, cmd in current if pid not in seen]
            if fresh:
                selected, _, command = fresh[0]
                selected_at = time.monotonic()
                print('COLD selected', selected, command, flush=True)
        for pid, priority, _ in current:
            if pid != selected:
                continue
            elapsed = time.monotonic() - selected_at
            if priority != last_priority:
                print('COLD priority', pid, priority, round(elapsed, 3), flush=True)
                last_priority = priority
            pause = elapsed < 41 or (elapsed < 145 and elapsed % 1 < 0.9) or (elapsed >= 145 and priority <= 4)
            if pause != stopped:
                os.kill(pid, signal.SIGSTOP if pause else signal.SIGCONT)
                stopped = pause
                print('COLD', 'STOP' if pause else 'CONT', pid, round(elapsed, 3), priority, flush=True)
        time.sleep(0.025)
finally:
    if selected:
        try:
            os.kill(selected, signal.SIGCONT)
        except ProcessLookupError:
            pass
    print('COLD cleanup resumed renderer', selected, flush=True)
