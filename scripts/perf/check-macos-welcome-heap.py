#!/usr/bin/env python3
"""Check two memory graphs from one hour with the animated Welcome window open.

Capture each with `leaks --noContent --outputGraph=<file>.memgraph <pid>`.
"""

import re
import subprocess
import sys


def allocated_bytes(graph):
    report = subprocess.check_output(["/usr/bin/heap", "--noContent", graph], text=True)
    total = re.search(r"^All zones: \d+ nodes \((\d+) bytes\)$", report, re.MULTILINE)
    if total is None:
        raise ValueError(f"Missing allocated heap total in {graph}")
    return int(total[1])


if __name__ == "__main__":
    if len(sys.argv) != 3:
        sys.exit("Usage: check-macos-welcome-heap.py start.memgraph end.memgraph")
    start, end = map(allocated_bytes, sys.argv[1:])
    print(f"Allocated heap: {start / 2**20:.1f} → {end / 2**20:.1f} MiB")
    if end >= 2 * start:
        sys.exit("The idle Welcome process doubled its allocated heap.")
