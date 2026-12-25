#!/usr/bin/env python3
"""Measure a running app's CPU and changes to its install directory on macOS."""

import argparse
from contextlib import closing
import os
from pathlib import Path
import select
import subprocess
import time


def cpu_seconds(pid):
    elapsed = subprocess.check_output(
        ["/bin/ps", "-p", str(pid), "-o", "time="], text=True
    ).strip()
    seconds = 0.0
    for component in elapsed.split(":"):
        seconds = seconds * 60 + float(component)
    return seconds


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("pid", type=int)
    parser.add_argument("bundle", type=Path, help="installed .app being monitored")
    parser.add_argument("seconds", type=int)
    args = parser.parse_args()
    if args.pid <= 0 or args.seconds <= 0:
        parser.error("PID and observation duration must be positive")
    if not args.bundle.is_dir():
        parser.error("the installed bundle must exist")

    with closing(select.kqueue()) as queue:
        directory = os.open(args.bundle.parent, os.O_RDONLY)
        try:
            watch = select.kevent(
                directory,
                filter=select.KQ_FILTER_VNODE,
                flags=select.KQ_EV_ADD | select.KQ_EV_CLEAR,
                fflags=select.KQ_NOTE_WRITE | select.KQ_NOTE_RENAME | select.KQ_NOTE_DELETE,
            )
            queue.control([watch], 0, 0)
            initial_cpu = cpu_seconds(args.pid)
            start = time.monotonic()
            deadline = start + args.seconds
            notifications = 0
            while (remaining := deadline - time.monotonic()) > 0:
                notifications += len(queue.control(None, 1, remaining))
            cpu = cpu_seconds(args.pid) - initial_cpu
            elapsed = time.monotonic() - start
        finally:
            os.close(directory)
    print(f"{cpu:.2f} CPU seconds in {elapsed:.2f} seconds ({100 * cpu / elapsed:.1f}% of one core)")
    print(f"Install-directory notifications: {notifications}")


if __name__ == "__main__":
    main()
